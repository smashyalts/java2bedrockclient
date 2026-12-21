/**
 * GeyserConverter HTTP API — self-hostable, no GUI.
 *
 *   POST /convert
 *     Content-Type: application/zip           → body is the Java pack zip
 *     Content-Type: multipart/form-data       → fields:
 *         pack    (file, required)  Java resource pack zip
 *         config  (file, optional, repeatable ≤ 16)  Oraxen/Nexo/ItemsAdder config zip
 *     Query params (both modes):
 *         packName, attachableMaterial, modernBaseItem, maxAnimationFrames,
 *         optimizePack (default true; "false" disables lossless minify/merge)
 *         maxCompression (default false; "true" runs the slow zopfli PNG pass)
 *         animate2dHeldItems (default false)
 *
 *   Response: application/zip containing
 *     <packName>.mcpack, geyser_mappings.json, geyser_blocks.json, report.json,
 *     geyser_displayentity_mappings.yml, geyserdisplayentity_config.yml,
 *     modelengine_input.zip (when present)
 *
 *   GET /healthz → 200 "ok"
 *
 * Conversions run in a worker thread (R-02): one job cannot block `/healthz`
 * or other requests, memory is capped per worker, a bounded queue rejects
 * excess load with 503, and a per-job timeout terminates runaway conversions
 * with 504.
 */
import http from "node:http";
import { URL } from "node:url";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import Busboy from "busboy";
import { zipSync } from "fflate";
import type { ConvertOptions } from "@geyser-converter/core";

const PORT = Number(process.env.PORT ?? 3000);
/** Interface to bind. Localhost by default: the API is unauthenticated. */
const HOST = process.env.HOST ?? "127.0.0.1";
/** Reject uploads larger than this (default 512 MB). */
const rawMaxUpload = Number(process.env.MAX_UPLOAD_BYTES ?? 512 * 1024 * 1024);
const MAX_UPLOAD = Number.isFinite(rawMaxUpload) && rawMaxUpload > 0 ? Math.floor(rawMaxUpload) : 512 * 1024 * 1024;
/** Maximum config zips attached to one multipart request. */
const MAX_CONFIG_ZIPS = 16;

/** Positive integer env var with a fallback (NaN/0/negative/absent → fallback). */
function intEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback;
}

/** Conversions that may run at once (default 1: predictable memory use). */
const CONCURRENCY = intEnv("CONVERT_CONCURRENCY", 1);
/** Jobs allowed to wait behind the running ones before 503. */
const QUEUE_MAX = intEnv("CONVERT_QUEUE_MAX", 8);
/** Wall-clock limit per conversion (default 3 min); the worker is killed after. */
const TIMEOUT_MS = intEnv("CONVERT_TIMEOUT_MS", 180_000);
/** V8 old-generation heap cap for each conversion worker (default 1536 MB). */
const WORKER_MEMORY_MB = intEnv("CONVERT_MEMORY_MB", 1536);
/**
 * Optional CORS origin. Unset by default: a random web page must not be able
 * to drive a loopback API (R-21). Set CORS_ORIGIN=https://example.com to allow
 * browser tools from that exact origin.
 */
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? "";

const USAGE = `GeyserConverter API
POST /convert with the Java pack zip (application/zip body, or multipart fields "pack" + optional "config").
Query params: packName, attachableMaterial, modernBaseItem, maxAnimationFrames, optimizePack, maxCompression, animate2dHeldItems.
Returns a zip: <packName>.mcpack + geyser_mappings.json + geyser_blocks.json + report.json (+ display-entity / modelengine files when applicable)
`;

interface WorkerResponse {
  ok: boolean;
  error?: string;
  mcpack?: Uint8Array;
  reportJson?: string;
  geyserMappings?: string | null;
  geyserBlockMappings?: string | null;
  displayEntityMappings?: string | null;
  displayEntityConfig?: string | null;
  modelEngineInput?: Uint8Array | null;
}

class QueueFullError extends Error {}
class ConversionTimeoutError extends Error {}

/** A conversion submitted to the pool. */
interface Job {
  packBytes: Uint8Array;
  configZips: Uint8Array[];
  options: Partial<ConvertOptions>;
  resolve: (value: WorkerResponse) => void;
  reject: (reason: Error) => void;
}

/** One long-lived conversion child process plus its current job. */
interface ChildSlot {
  child: ChildProcess | null;
  busy: boolean;
  job: Job | null;
  timer: NodeJS.Timeout | null;
}

/**
 * Bounded conversion queue backed by long-lived child processes (default 1):
 * one job cannot block `/healthz` or other requests, the queue rejects excess
 * load with 503, and each job is bounded by a timeout and a heap cap that kill
 * the child if exceeded. Idle children are reused so small packs don't pay
 * process-startup cost; a killed/crashed child is replaced for the next job.
 */
class ConvertPool {
  private readonly waiting: Job[] = [];
  private readonly slots: ChildSlot[] = [];

  submit(job: Omit<Job, "resolve" | "reject">): Promise<WorkerResponse> {
    if (this.waiting.length >= QUEUE_MAX) {
      return Promise.reject(new QueueFullError("conversion queue is full — try again later"));
    }
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.waiting.push({ ...job, resolve, reject });
      this.pump();
    });
  }

  /** Terminate every child process (server shutdown). */
  shutdown(): void {
    for (const slot of this.slots) {
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.child?.kill("SIGKILL");
    }
  }

  private pump(): void {
    while (this.waiting.length > 0) {
      const slot = this.idleSlot();
      if (slot === undefined) return;
      const job = this.waiting.shift()!;
      if (slot.child === null) {
        try {
          slot.child = this.spawn(slot);
        } catch (err) {
          job.reject(err instanceof Error ? err : new Error(String(err)));
          continue;
        }
      }
      this.dispatch(slot, job);
    }
  }

  /** A slot with a live idle child first, else an empty (never-used) slot, else none. */
  private idleSlot(): ChildSlot | undefined {
    for (const slot of this.slots) if (!slot.busy && slot.child !== null) return slot;
    for (const slot of this.slots) if (!slot.busy && slot.child === null) return slot;
    if (this.slots.length >= CONCURRENCY) return undefined;
    const slot: ChildSlot = { child: null, busy: false, job: null, timer: null };
    this.slots.push(slot);
    return slot;
  }

  private spawn(slot: ChildSlot): ChildProcess {
    // Handles & listeners are attached per dispatch; here only process wiring.
    // A child process is used instead of a worker_thread because the workspace
    // core package's TypeScript sources load through tsx cleanly in a child,
    // and killing it on timeout is guaranteed to release its memory.
    const child = fork(fileURLToPath(new URL("./convertWorker.ts", import.meta.url)), [], {
      execArgv: ["--import", "tsx", `--max-old-space-size=${WORKER_MEMORY_MB}`],
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.on("message", (msg: WorkerResponse) => this.onMessage(slot, msg));
    child.on("error", (err: Error) => this.onFailure(slot, err));
    child.on("exit", (code, signal) => {
      if (slot.child === child) slot.child = null;
      // Exit without a result = crash (most likely the heap cap was hit) or a
      // killed timeout — both settle the current job with a clear message.
      this.onFailure(
        slot,
        new Error(
          `conversion worker exited unexpectedly (${signal ?? `code ${code}`}) — the pack may exceed the ${WORKER_MEMORY_MB} MB memory limit or the ${TIMEOUT_MS} ms time limit`,
        ),
        false,
      );
    });
    return child;
  }

  private dispatch(slot: ChildSlot, job: Job): void {
    slot.busy = true;
    slot.job = job;
    slot.timer = setTimeout(() => {
      const timedOut = slot.job;
      slot.job = null;
      slot.timer = null;
      // Kill the child; its exit event clears the slot for the next queued job.
      slot.child?.kill("SIGKILL");
      if (timedOut !== null) {
        timedOut.reject(new ConversionTimeoutError(`conversion exceeded ${TIMEOUT_MS} ms and was terminated`));
      }
    }, TIMEOUT_MS);
    slot.child!.send({ packBytes: job.packBytes, configZips: job.configZips, options: job.options }, (err) => {
      if (err !== null && err !== undefined) {
        this.onFailure(slot, err instanceof Error ? err : new Error(String(err)));
        slot.child?.kill("SIGKILL");
      }
    });
  }

  private onMessage(slot: ChildSlot, msg: WorkerResponse): void {
    const job = slot.job;
    if (job === null) return; // stale message from a timed-out job
    slot.job = null;
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    slot.busy = false;
    if (msg.ok) job.resolve(msg);
    else job.reject(new Error(msg.error ?? "conversion failed"));
    this.pump();
  }

  private onFailure(slot: ChildSlot, err: Error, kill = true): void {
    if (kill) slot.child?.kill("SIGKILL");
    const job = slot.job;
    slot.job = null;
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    if (slot.child === null) slot.busy = false;
    if (job !== null) job.reject(err);
    if (slot.child === null) this.pump();
  }
}

const pool = new ConvertPool();

async function handleConvert(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const contentType = req.headers["content-type"] ?? "";

  let packBytes: Uint8Array | undefined;
  let configZips: Uint8Array[] = [];

  try {
    if (contentType.startsWith("multipart/form-data")) {
      ({ packBytes, configZips } = await readMultipart(req));
    } else {
      packBytes = await readBody(req);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.writeHead(message === "upload too large" ? 413 : 400, { "content-type": "text/plain" });
    res.end(message);
    return;
  }
  if (packBytes === undefined || packBytes.length === 0) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end('missing pack zip (raw body or multipart field "pack")');
    return;
  }

  const rawPackName = url.searchParams.get("packName") ?? "converted_pack";
  // Sanitize: strip control chars, path separators, quotes — prevents header
  // injection and path traversal in the zip entry / content-disposition.
  const packName = rawPackName.replace(/[\x00-\x1F\x7F\/\\":]/g, "").slice(0, 80) || "converted_pack";
  const options: Partial<ConvertOptions> = { packName };
  const material = url.searchParams.get("attachableMaterial");
  if (material) options.attachableMaterial = material;
  const baseItem = url.searchParams.get("modernBaseItem");
  if (baseItem) options.modernBaseItem = baseItem;
  const maxFrames = url.searchParams.get("maxAnimationFrames");
  if (maxFrames) {
    const n = Number(maxFrames);
    if (!Number.isFinite(n) || n < 0) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("maxAnimationFrames must be a non-negative number");
      return;
    }
    options.maxAnimationFrames = n;
  }
  // oxipngLevel is validated for forward compatibility but has no effect here:
  // it is a browser-build knob (apps/web threads it into its oxipng worker
  // pool), while this Node path recompresses with zopfli, which takes no level.
  // The range check stays so a caller gets told about a nonsensical value
  // rather than having it silently accepted.
  const oxipngLvl = url.searchParams.get("oxipngLevel");
  if (oxipngLvl !== null) {
    const n = Number(oxipngLvl);
    if (!Number.isFinite(n) || n < 1 || n > 6) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("oxipngLevel must be a number between 1 and 6");
      return;
    }
  }
  const optimize = url.searchParams.get("optimizePack");
  if (optimize !== null) options.optimizePack = optimize !== "false" && optimize !== "0";
  const maxComp = url.searchParams.get("maxCompression");
  if (maxComp !== null) options.maxCompression = maxComp === "true" || maxComp === "1";
  const animate2d = url.searchParams.get("animate2dHeldItems");
  if (animate2d !== null) options.animate2dHeldItems = animate2d === "true" || animate2d === "1";

  let result: WorkerResponse;
  try {
    result = await pool.submit({ packBytes, configZips, options });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof QueueFullError) {
      res.writeHead(503, { "content-type": "text/plain", "retry-after": "10" });
      res.end(message);
    } else if (err instanceof ConversionTimeoutError) {
      res.writeHead(504, { "content-type": "text/plain" });
      res.end(message);
    } else {
      console.error(err);
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`conversion failed: ${message}`);
    }
    return;
  }

  const encoder = new TextEncoder();
  const bundle: Record<string, Uint8Array> = {
    [`${packName}.mcpack`]: result.mcpack!,
    "report.json": encoder.encode(result.reportJson ?? "{}"),
  };
  if (result.geyserMappings) bundle["geyser_mappings.json"] = encoder.encode(result.geyserMappings);
  if (result.geyserBlockMappings) bundle["geyser_blocks.json"] = encoder.encode(result.geyserBlockMappings);
  if (result.displayEntityMappings) bundle["geyser_displayentity_mappings.yml"] = encoder.encode(result.displayEntityMappings);
  if (result.displayEntityConfig) bundle["geyserdisplayentity_config.yml"] = encoder.encode(result.displayEntityConfig);
  if (result.modelEngineInput) bundle["modelengine_input.zip"] = result.modelEngineInput;

  const out = zipSync(bundle, { level: 6 });
  // Header values must be Latin-1: Node throws ERR_INVALID_CHAR on a snowman or
  // emoji in packName *after* the whole conversion has run. The zip/manifest
  // name keeps the original; only the download header falls back to ASCII.
  const headerName = packName.replace(/[^\x20-\x7E]/g, "_");
  res.writeHead(200, {
    "content-type": "application/zip",
    "content-disposition": `attachment; filename="${headerName}_bedrock.zip"`,
    "content-length": out.length,
  });
  res.end(Buffer.from(out));
}

function readBody(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_UPLOAD) {
        reject(new Error("upload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

function readMultipart(
  req: http.IncomingMessage,
): Promise<{ packBytes?: Uint8Array; configZips: Uint8Array[] }> {
  return new Promise((resolve, reject) => {
    const bb = Busboy({
      headers: req.headers,
      limits: {
        fileSize: MAX_UPLOAD,
        // Bounds against multipart-flood uploads (R-01): a pack, ≤16 config
        // zips, a handful of small text fields, and ≤32 parts overall.
        files: MAX_CONFIG_ZIPS + 1,
        fields: 8,
        fieldSize: 64 * 1024,
        parts: MAX_CONFIG_ZIPS + 10,
      },
    });
    const out: { packBytes?: Uint8Array; configZips: Uint8Array[] } = { configZips: [] };
    let settled = false;
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
      req.unpipe(bb);
      req.resume();
    };
    bb.on("file", (field, stream) => {
      const chunks: Buffer[] = [];
      // Busboy's fileSize limit TRUNCATES rather than failing: without this the
      // handler silently converts the first MAX_UPLOAD bytes of an oversized
      // zip, producing a pack missing assets (or an opaque "not a zip" error).
      // The raw-body path already rejects, so reject here too.
      stream.on("limit", () => {
        fail("upload too large");
      });
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        if (settled) return;
        const bytes = new Uint8Array(Buffer.concat(chunks));
        if (field === "pack") out.packBytes = bytes;
        // Repeatable: -F config=@nexo.zip -F config=@hmcc.zip
        else if (field === "config") {
          if (out.configZips.length >= MAX_CONFIG_ZIPS) {
            fail(`too many config zip parts (max ${MAX_CONFIG_ZIPS})`);
            return;
          }
          out.configZips.push(bytes);
        }
      });
    });
    bb.on("filesLimit", () => fail(`too many file parts (max ${MAX_CONFIG_ZIPS + 1})`));
    bb.on("fieldsLimit", () => fail("too many form fields"));
    bb.on("partsLimit", () => fail("too many multipart parts"));
    bb.on("finish", () => {
      if (!settled) resolve(out);
    });
    bb.on("error", (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.pipe(bb);
  });
}

const server = http.createServer((req, res) => {
  // CORS is opt-in (R-21): wildcard access let any web page drive a loopback
  // API. Set CORS_ORIGIN to the exact origin that needs browser access.
  if (CORS_ORIGIN !== "" && req.headers.origin === CORS_ORIGIN) {
    res.setHeader("access-control-allow-origin", CORS_ORIGIN);
    res.setHeader("access-control-allow-methods", "POST, GET, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === "GET" && (req.url === "/" || req.url === "/healthz")) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.url === "/healthz" ? "ok" : USAGE);
    return;
  }
  if (req.method === "POST" && req.url?.startsWith("/convert")) {
    handleConvert(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(`conversion failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end(USAGE);
});

server.listen(PORT, HOST, () => {
  console.log(`GeyserConverter API listening on http://${HOST}:${PORT}`);
});

// Reap conversion children on shutdown so none outlive the server.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    pool.shutdown();
    process.exit(0);
  });
}
server.on("close", () => pool.shutdown());
