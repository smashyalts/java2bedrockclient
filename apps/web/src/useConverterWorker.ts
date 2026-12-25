import { useCallback, useEffect, useMemo, useRef } from "react";
import { wrap, type Remote } from "comlink";
import type { WorkerApi } from "./worker/convert.worker.js";

interface Handle {
  worker: Worker;
  api: Remote<WorkerApi>;
  /**
   * Rejects if the worker dies. A worker that never starts — its chunk missing,
   * a parse error, module workers blocked — leaves every comlink call pending
   * forever, so the screen sat on the first stage with nothing to explain it.
   * Racing the call against this turns that into an error the user can act on.
   */
  failed: Promise<never>;
}

export interface ConverterWorker {
  /** Runs one call on the background worker, starting it if needed. */
  run<T>(call: (api: Remote<WorkerApi>) => Promise<T>): Promise<T>;
  /** Stops the worker; a pending run rejects. */
  cancel(): void;
}

/** Owns the background converter: lazy start, crash detection, cancellation. */
export function useConverterWorker(): ConverterWorker {
  const handleRef = useRef<Handle | null>(null);
  /** Rejects the pending run when the user presses Cancel. */
  const cancelRef = useRef<((err: Error) => void) | null>(null);

  const terminate = useCallback((handle: Handle | null) => {
    handle?.worker.terminate();
    if (handleRef.current === handle) handleRef.current = null;
  }, []);

  const run = useCallback(
    async <T,>(call: (api: Remote<WorkerApi>) => Promise<T>): Promise<T> => {
      const handle = (handleRef.current ??= start());
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelRef.current = reject;
      });
      try {
        return await Promise.race([handle.failed, cancelled, call(handle.api)]);
      } catch (err) {
        // A dead worker must not be reused on "Try again": the failed promise
        // and the terminated/crashed handle would reject every later attempt
        // until a full page reload. Drop it so the next run spawns a fresh one.
        terminate(handle);
        throw err;
      }
    },
    [terminate],
  );

  const cancel = useCallback(() => {
    cancelRef.current?.(new Error("cancelled"));
    cancelRef.current = null;
    terminate(handleRef.current);
  }, [terminate]);

  // Terminate the worker on unmount to avoid leaking a thread.
  useEffect(() => () => terminate(handleRef.current), [terminate]);

  return useMemo(() => ({ run, cancel }), [run, cancel]);
}

function start(): Handle {
  const worker = new Worker(new URL("./worker/convert.worker.ts", import.meta.url), {
    type: "module",
  });
  const failed = new Promise<never>((_resolve, reject) => {
    worker.onerror = (event: ErrorEvent): void => {
      reject(
        new Error(
          `The background converter failed to start${event.message !== "" ? `: ${event.message}` : ""}. ` +
            `Reload the page and try again — if it keeps happening, your browser may be blocking module workers.`,
        ),
      );
    };
    worker.onmessageerror = (): void => {
      reject(new Error("The background converter sent a message this page could not read. Reload and try again."));
    };
  });
  // Only a running conversion awaits this; keep the browser from logging an
  // unhandled rejection while nothing is.
  failed.catch(() => {});
  return { worker, api: wrap<WorkerApi>(worker), failed };
}
