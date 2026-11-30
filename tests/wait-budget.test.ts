import assert from "node:assert/strict";
import test from "node:test";
import { createWaitBudget, WaitBudgetExceededError } from "../src/wait-budget.js";
function clock() {
  let time = 0; let fire: (() => void) | undefined; let cancelled = 0;
  return { now: () => time, schedule(callback: () => void, _ms: number) { fire = callback; return () => { cancelled++; fire = undefined; }; }, advance(ms: number, dispatch = true) { time += ms; if (dispatch) fire?.(); }, get cancelled() { return cancelled; }, get scheduled() { return !!fire; } };
}
test("omitted budget preserves no-deadline behavior without a timer", async () => {
  const c = clock(); const b = createWaitBudget(undefined, undefined, c);
  assert.equal(b.signal, undefined); assert.equal(c.scheduled, false); assert.equal(await b.run(async () => "OK"), "OK"); b.dispose();
});
test("budget expiry rejects an operation that ignores its signal, with an explicit budget reason", async () => {
  const c = clock(); const b = createWaitBudget(100, undefined, c);
  const result = b.run(() => new Promise<never>(() => {})); await Promise.resolve(); c.advance(100);
  await assert.rejects(result, e => e instanceof WaitBudgetExceededError && e.timeoutMs === 100 && e.elapsedMs === 100);
  assert.equal(b.signal?.aborted, true); assert.equal(c.scheduled, false); b.dispose();
});
test("first model output releases only the waiting deadline, not parent cancellation", async () => {
  const c = clock(); const parent = new AbortController(); const b = createWaitBudget(100, parent.signal, c);
  let resolve!: (x: string) => void;
  const result = b.run(() => new Promise<string>(r => { resolve = r; })); await Promise.resolve();
  c.advance(50, false); b.release(); c.advance(10000); assert.equal(b.signal!.aborted, false); assert.equal(c.scheduled, false);
  const error = new Error("operator cancelled after output"); parent.abort(error); await assert.rejects(result, e => e === error); resolve("late"); b.dispose();
});
test("released deadline allows a long successful stream to finish", async () => {
  const c = clock(); const b = createWaitBudget(100, undefined, c);
  const result = b.run(async () => { c.advance(50, false); b.release(); c.advance(10000); return "complete"; });
  assert.equal(await result, "complete"); assert.equal(b.signal!.aborted, false); b.dispose();
});
test("a delayed timer still rejects further waiting, while output already received is kept", async () => {
  const c = clock(); const b = createWaitBudget(100, undefined, c); c.advance(101, false);
  assert.doesNotThrow(() => b.release(), "output that arrived before processing must not be turned into an error");
  assert.equal(b.signal!.aborted, false);
  c.advance(5000, false); assert.equal(c.scheduled, false); b.dispose();
  const overdue = createWaitBudget(100, undefined, c); c.advance(101, false);
  await assert.rejects(overdue.run(async () => "late"), WaitBudgetExceededError); overdue.dispose();
});
test("parent cancellation wins if it occurs before the budget", async () => {
  const c = clock(); const parent = new AbortController(); const b = createWaitBudget(100, parent.signal, c);
  const error = new Error("operator cancelled"); const result = b.run(() => new Promise<never>(() => {})); parent.abort(error); c.advance(100);
  await assert.rejects(result, e => e === error); assert.equal(b.signal!.reason, error); b.dispose();
});
test("pre-aborted parent never invokes operation and dispose always removes a pending timer", async () => {
  const c = clock(); const error = new Error("cancelled"); const b = createWaitBudget(100, AbortSignal.abort(error), c); let calls = 0;
  await assert.rejects(b.run(async () => { calls++; return "unexpected"; }), e => e === error); assert.equal(calls, 0); b.dispose(); assert.equal(c.scheduled, false);
});
test("timer and listener cleanup preserve a normal transport exception", async () => {
  const c = clock(); const b = createWaitBudget(100, undefined, c); const error = new Error("transport failed");
  await assert.rejects(b.run(async () => { throw error; }), e => e === error); b.dispose(); assert.equal(c.scheduled, false);
});
test("budget limits reject invalid runtime inputs", () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, 86400001, null, "100"]) assert.throws(() => createWaitBudget(value as any));
});
