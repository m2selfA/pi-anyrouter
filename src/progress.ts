import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export type ProgressPhase = "preparing" | "headers" | "body" | "retry" | "streaming" | "settled";
export type ProgressRoute = { kind: "direct" | "environment" | "proxy"; index: number; count: number };
export type ProgressSnapshot = {
  id: string;
  provider: string;
  model: string;
  startedAt: number;
  phase: ProgressPhase;
  attempt: number;
  maxAttempts: number;
  route?: ProgressRoute;
  retryAt?: number;
};
export type ProgressObserver = (snapshot: Readonly<ProgressSnapshot>) => void;
type StatusUI = Pick<ExtensionUIContext, "setStatus">;
type Binding = { ui: StatusUI; session: string; provider?: string; model?: string };
export const PROGRESS_STATUS_KEY = "anyrouter-progress";

export function formatProgress(snapshot: Readonly<ProgressSnapshot>, now: number): string {
  const route = snapshot.route;
  const path = route ? (route.kind === "proxy" ? `proxy ${route.index}/${route.count}` : route.kind === "environment" ? "env proxy" : "direct") : undefined;
  const phase = {
    preparing: "preparing",
    headers: "waiting headers",
    body: "waiting response",
    retry: "retry backoff",
    streaming: "receiving",
    settled: "finished",
  }[snapshot.phase];
  const retry =
    snapshot.phase === "retry" && snapshot.retryAt !== undefined ? `next in ${Math.max(0, Math.ceil((snapshot.retryAt - now) / 1000))}s` : undefined;
  return [
    `${snapshot.provider}/${snapshot.model}`,
    phase,
    path,
    `attempt ${snapshot.attempt}/${snapshot.maxAttempts}`,
    `${Math.max(0, Math.floor((now - snapshot.startedAt) / 1000))}s`,
    retry,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Status only: never changes model content or another extension's working message. */
export function createProgressReporter(options: { now?: () => number; schedule?: (tick: () => void) => () => void } = {}) {
  const now = options.now ?? (() => performance.now());
  const schedule =
    options.schedule ??
    ((tick: () => void) => {
      const timer = setInterval(tick, 1000);
      timer.unref();
      return () => clearInterval(timer);
    });
  let binding: Binding | undefined;
  let generation = 0;
  let sequence = 0;
  let ownsStatus = false;
  let cancelTick: (() => void) | undefined;
  const active = new Map<string, { snapshot: Readonly<ProgressSnapshot>; order: number }>();
  const write = (text: string | undefined) => {
    try {
      binding?.ui.setStatus(PROGRESS_STATUS_KEY, text);
      ownsStatus = text !== undefined;
    } catch {
      /* UI failures must not fail requests. */
    }
  };
  const render = () => {
    const selected = [...active.values()].sort((a, b) => b.order - a.order)[0];
    if (selected && binding) write(formatProgress(selected.snapshot, now()));
    else if (ownsStatus) write(undefined);
    if (active.size === 0) {
      cancelTick?.();
      cancelTick = undefined;
    }
  };
  const bind = (next: Binding | undefined) => {
    if (binding?.ui === next?.ui && binding?.session === next?.session && binding?.provider === next?.provider && binding?.model === next?.model) return;
    if (ownsStatus) write(undefined);
    cancelTick?.();
    cancelTick = undefined;
    active.clear();
    generation++;
    binding = next;
    ownsStatus = false;
  };
  return {
    bind,
    dispose: () => bind(undefined),
    capture(provider: string, model: string): ProgressObserver {
      const captured = generation;
      return (snapshot) => {
        if (!binding || captured !== generation || snapshot.provider !== provider || snapshot.model !== model) return;
        if ((binding.provider && binding.provider !== provider) || (binding.model && binding.model !== model)) return;
        if (snapshot.phase === "settled" || snapshot.phase === "streaming") active.delete(snapshot.id);
        else active.set(snapshot.id, { snapshot, order: active.get(snapshot.id)?.order ?? ++sequence });
        if (active.size > 0 && !cancelTick) cancelTick = schedule(render);
        render();
      };
    },
  };
}
