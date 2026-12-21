/**
 * Conversion child process. Runs `convertPack` in its own OS process so a slow
 * or hostile pack can neither block the API's event loop nor exhaust the API
 * process heap (R-02): the parent enforces a bounded queue, a per-job timeout
 * and a V8 heap cap (`--max-old-space-size`), and can always kill the child.
 *
 * Spawned with `fork(..., { execArgv: ["--import", "tsx", ...], serialization:
 * "advanced" })` — a child process (unlike a worker_thread) loads the workspace
 * TypeScript sources through tsx cleanly, and "advanced" serialization carries
 * Uint8Array payloads without JSON/base64 overhead. The child stays alive and
 * handles conversions one at a time; the parent kills it on timeout or crash
 * and spawns a fresh one for the next job.
 */
import { convertPack, parseOraxenConfigZips, type ConvertOptions } from "@geyser-converter/core";

interface WorkerRequest {
  packBytes: Uint8Array;
  configZips: Uint8Array[];
  options: Partial<ConvertOptions>;
}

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

process.on("message", async (req: WorkerRequest) => {
  let response: WorkerResponse;
  try {
    const options: Partial<ConvertOptions> = { ...req.options };
    if (req.configZips.length > 0) {
      const hints = parseOraxenConfigZips(req.configZips);
      options.baseItemHints = hints.baseItems;
      options.displayNameHints = hints.displayNames;
      options.equippableHints = hints.equippables;
      options.cmdItemKeys = hints.cmdKeys;
      options.colorHints = hints.colors;
      options.backpackItems = hints.backpacks;
      options.furnitureItems = hints.furniture;
      options.furnitureTransforms = hints.furnitureTransforms;
      // Forward the config zips too: the pipeline scans them for .bbmodel
      // blueprints, which the browser worker already does.
      options.pluginConfigZips = req.configZips;
      options.configZipProvided = true;
    }
    const result = await convertPack(req.packBytes, options);
    response = {
      ok: true,
      mcpack: result.mcpack,
      reportJson: JSON.stringify(result.report, null, 2),
      geyserMappings: result.geyserMappings ?? null,
      geyserBlockMappings: result.geyserBlockMappings ?? null,
      displayEntityMappings: result.displayEntityMappings ?? null,
      displayEntityConfig: result.displayEntityConfig ?? null,
      modelEngineInput: result.modelEngineInput ?? null,
    };
  } catch (err) {
    response = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  process.send?.(response);
});

// Parent went away (or closed IPC): nothing left to do.
process.on("disconnect", () => process.exit(0));
