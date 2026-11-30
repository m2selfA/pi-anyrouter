import assert from "node:assert/strict";
import test from "node:test";
import { createProgressReporter, PROGRESS_STATUS_KEY, type ProgressSnapshot } from "../src/progress.js";
import { observeResponseOutput, updateRequestProgress, withRequestProgress } from "../src/request-progress.js";

const state = (id: string, patch: Partial<ProgressSnapshot> = {}): ProgressSnapshot => ({ id, provider: "anyrouter", model: "gemini-fixture", startedAt: 0, phase: "headers", attempt: 1, maxAttempts: 3, route: { kind: "proxy", index: 1, count: 2 }, ...patch });
function fixture() {
  let now = 0;
  const frames: (string | undefined)[] = [];
  const ticks = new Set<() => void>();
  const ui = { setStatus(key: string, text: string | undefined) { assert.equal(key, PROGRESS_STATUS_KEY); frames.push(text); } };
  const reporter = createProgressReporter({ now: () => now, schedule(tick) { ticks.add(tick); return () => ticks.delete(tick); } });
  reporter.bind({ ui, session: "one", provider: "anyrouter", model: "gemini-fixture" });
  return { reporter, ui, frames, ticks, advance(ms: number) { now += ms; for (const tick of [...ticks]) tick(); } };
}
test("footer shows elapsed waiting, route and retry delay without model output", () => {
  const f = fixture(); const emit = f.reporter.capture("anyrouter", "gemini-fixture");
  emit(state("one")); f.advance(2100);
  assert.match(f.frames.at(-1)!, /waiting headers.*proxy 1\/2.*attempt 1\/3.*2s/);
  emit(state("one", { phase: "retry", attempt: 2, retryAt: 5100 })); f.advance(1000);
  assert.match(f.frames.at(-1)!, /retry backoff.*attempt 2\/3.*next in 2s/);
  emit(state("one", { phase: "settled" })); assert.equal(f.frames.at(-1), undefined); assert.equal(f.ticks.size, 0);
});
test("first useful output clears waiting and timer; empty deltas do not", async () => {
  const f = fixture(); const emit = f.reporter.capture("anyrouter", "gemini-fixture");
  await withRequestProgress({ provider: "anyrouter", model: "gemini-fixture", maxAttempts: 1, observer: emit }, async () => {
    observeResponseOutput({ type: "text_start" }); observeResponseOutput({ type: "text_delta", delta: "" });
    assert.equal(f.ticks.size, 1);
    observeResponseOutput({ type: "thinking_delta", delta: "working" });
    assert.equal(f.frames.at(-1), undefined); assert.equal(f.ticks.size, 0);
    updateRequestProgress({ phase: "body" }); assert.equal(f.frames.at(-1), undefined);
  });
});
test("tool-call start counts as model output", async () => {
  const frames: string[] = [];
  await withRequestProgress({ provider: "anyrouter", model: "gemini-fixture", maxAttempts: 1, observer: s => frames.push(s.phase) }, async () => observeResponseOutput({ type: "toolcall_start" }));
  assert.deepEqual(frames, ["preparing", "streaming", "settled"]);
});
test("session switch clears status and rejects late events from the old request", () => {
  const f = fixture(); const old = f.reporter.capture("anyrouter", "gemini-fixture"); old(state("old"));
  f.reporter.bind({ ui: f.ui, session: "two", provider: "anyrouter", model: "gemini-fixture" });
  assert.equal(f.frames.at(-1), undefined); assert.equal(f.ticks.size, 0);
  const count = f.frames.length; old(state("old", { phase: "retry" })); assert.equal(f.frames.length, count);
  f.reporter.capture("anyrouter", "gemini-fixture")(state("new")); assert.match(f.frames.at(-1)!, /waiting headers/);
  f.reporter.dispose(); assert.equal(f.ticks.size, 0); assert.equal(f.frames.at(-1), undefined);
});
test("changing models fences the previous model and leaves other providers alone", () => {
  const f = fixture(); const old = f.reporter.capture("anyrouter", "gemini-fixture"); old(state("old"));
  f.reporter.bind({ ui: f.ui, session: "one", provider: "elsewhere", model: "other" });
  const count = f.frames.length; old(state("old")); f.reporter.capture("anyrouter", "gemini-fixture")(state("new")); assert.equal(f.frames.length, count); assert.equal(f.ticks.size, 0);
});
test("concurrent request completion restores the older active request", () => {
  const f = fixture(); const emit = f.reporter.capture("anyrouter", "gemini-fixture");
  emit(state("older")); emit(state("newer", { attempt: 2 }));
  emit(state("older", { attempt: 3 })); assert.match(f.frames.at(-1)!, /attempt 2\/3/);
  emit(state("newer", { phase: "settled" })); assert.match(f.frames.at(-1)!, /attempt 3\/3/);
  emit(state("older", { phase: "settled" })); assert.equal(f.frames.at(-1), undefined); assert.equal(f.ticks.size, 0);
});
test("headless use never allocates a UI timer and broken UI never fails transport", async () => {
  const f = fixture(); f.reporter.dispose(); f.reporter.capture("anyrouter", "gemini-fixture")(state("headless")); assert.equal(f.ticks.size, 0);
  const reporter = createProgressReporter({ schedule: () => () => {} }); reporter.bind({ ui: { setStatus() { throw Error("UI failed"); } }, session: "one" });
  assert.equal(await withRequestProgress({ provider: "anyrouter", model: "gemini-fixture", maxAttempts: 1, observer: reporter.capture("anyrouter", "gemini-fixture") }, async () => "OK"), "OK"); reporter.dispose();
});
test("exception and cancellation-like errors settle status and propagate unchanged", async () => {
  const f = fixture(); const error = new Error("operator cancelled");
  await assert.rejects(withRequestProgress({ provider: "anyrouter", model: "gemini-fixture", maxAttempts: 1, observer: f.reporter.capture("anyrouter", "gemini-fixture") }, async () => { throw error; }), e => e === error);
  assert.equal(f.frames.at(-1), undefined); assert.equal(f.ticks.size, 0);
});
test("async-local snapshots remain isolated and a broken observer is non-fatal", async () => {
  const rows = new Map<string, string[]>();
  await Promise.all([1, 2].map(n => withRequestProgress({ provider: "anyrouter", model: `model-${n}`, maxAttempts: 3, observer(s) { const values = rows.get(s.model) ?? []; values.push(`${s.phase}:${s.attempt}`); rows.set(s.model, values); } }, async () => {
    await Promise.resolve(); updateRequestProgress({ phase: "headers", attempt: n }); await Promise.resolve();
  })));
  assert.deepEqual(rows.get("model-1"), ["preparing:1", "headers:1", "settled:1"]); assert.deepEqual(rows.get("model-2"), ["preparing:1", "headers:2", "settled:2"]);
  assert.equal(await withRequestProgress({ provider: "anyrouter", model: "no-ui", maxAttempts: 1, observer() { throw Error("observer failed"); } }, async () => 42), 42);
});
