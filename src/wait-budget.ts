export class WaitBudgetExceededError extends Error {
  readonly code = "ANYROUTER_WAIT_TIMEOUT";
  constructor(
    readonly timeoutMs: number,
    readonly elapsedMs: number,
  ) {
    super(`Total wait budget exhausted after ${Math.round(elapsedMs)}ms (limit ${timeoutMs}ms, before first model output).`);
    this.name = "WaitBudgetExceededError";
  }
}

export function resolveTotalWaitTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 86400000)
    throw new Error("totalWaitTimeoutMs must be an integer from 1 to 86400000 milliseconds.");
  return value as number;
}

/** A deadline for waiting, released at useful model output; parent cancellation stays attached. */
export function createWaitBudget(
  timeoutMs: number | undefined,
  parent?: AbortSignal,
  clock: { now?: () => number; schedule?: (callback: () => void, milliseconds: number) => () => void } = {},
) {
  timeoutMs = resolveTotalWaitTimeoutMs(timeoutMs);
  const now = clock.now ?? (() => performance.now());
  const schedule =
    clock.schedule ??
    ((callback, milliseconds) => {
      const timer = setTimeout(callback, milliseconds);
      timer.unref();
      return () => clearTimeout(timer);
    });
  const controller = timeoutMs === undefined ? undefined : new AbortController();
  const signal = controller ? (parent ? AbortSignal.any([parent, controller.signal]) : controller.signal) : parent;
  const startedAt = now();
  let waiting = timeoutMs !== undefined;
  let cancelTimer: (() => void) | undefined;
  const expire = () => {
    if (!waiting || !controller || timeoutMs === undefined) return;
    waiting = false;
    cancelTimer?.();
    cancelTimer = undefined;
    if (!parent?.aborted) controller.abort(new WaitBudgetExceededError(timeoutMs, Math.max(timeoutMs, now() - startedAt)));
  };
  if (timeoutMs !== undefined) cancelTimer = schedule(expire, timeoutMs);
  const check = () => {
    if (waiting && timeoutMs !== undefined && now() - startedAt >= timeoutMs) expire();
    signal?.throwIfAborted();
  };
  /** Output arrived, so waiting is over. Never turns a received answer into a budget error. */
  const release = () => {
    waiting = false;
    cancelTimer?.();
    cancelTimer = undefined;
  };
  return {
    signal,
    check,
    release,
    dispose() {
      waiting = false;
      cancelTimer?.();
      cancelTimer = undefined;
    },
    async run<T>(operation: () => Promise<T>): Promise<T> {
      check();
      if (!signal) return operation();
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve()
          .then(() => {
            check();
            return operation();
          })
          .then(
            (value) => {
              if (settled) return;
              try {
                check();
              } catch (error) {
                settled = true;
                cleanup();
                reject(error);
                return;
              }
              settled = true;
              cleanup();
              resolve(value);
            },
            (error) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(error);
            },
          );
      });
    },
  };
}
