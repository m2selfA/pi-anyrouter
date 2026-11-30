import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ProgressObserver, ProgressSnapshot } from "./progress.js";

type Scope = { snapshot: ProgressSnapshot; observer?: ProgressObserver; outputStarted: boolean };
const requests = new AsyncLocalStorage<Scope>();
function notify(scope: Scope) {
  try {
    scope.observer?.({ ...scope.snapshot, route: scope.snapshot.route && { ...scope.snapshot.route } });
  } catch {
    /* Observability must not alter transport. */
  }
}
export async function withRequestProgress<T>(
  details: { provider: string; model: string; maxAttempts: number; observer?: ProgressObserver },
  operation: () => Promise<T>,
): Promise<T> {
  const scope: Scope = {
    snapshot: {
      id: randomUUID(),
      provider: details.provider,
      model: details.model,
      startedAt: performance.now(),
      phase: "preparing",
      attempt: 1,
      maxAttempts: details.maxAttempts,
    },
    observer: details.observer,
    outputStarted: false,
  };
  return requests.run(scope, async () => {
    notify(scope);
    try {
      return await operation();
    } finally {
      scope.snapshot = { ...scope.snapshot, phase: "settled" };
      notify(scope);
    }
  });
}
export function updateRequestProgress(update: Partial<Pick<ProgressSnapshot, "phase" | "attempt" | "maxAttempts" | "route" | "retryAt">>) {
  const scope = requests.getStore();
  if (!scope || scope.outputStarted || scope.snapshot.phase === "settled") return;
  scope.snapshot = { ...scope.snapshot, ...update };
  notify(scope);
}
/** Current 1-based retry attempt of the request in flight, or 1 outside a tracked request. */
export function currentRequestAttempt() {
  return requests.getStore()?.snapshot.attempt ?? 1;
}

/** Return true only on the first useful model output of this request. */
export function observeResponseOutput(event: { type: string; delta?: unknown }) {
  const scope = requests.getStore();
  if (!scope || scope.outputStarted || scope.snapshot.phase === "settled") return false;
  if (
    event.type !== "toolcall_start" &&
    !(["text_delta", "thinking_delta", "toolcall_delta"].includes(event.type) && typeof event.delta === "string" && event.delta.length > 0)
  )
    return false;
  scope.outputStarted = true;
  scope.snapshot = { ...scope.snapshot, phase: "streaming", retryAt: undefined };
  notify(scope);
  return true;
}
