import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Turns, type WaitTurn } from "./turns.ts";

const LONG = 3000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const soon = () => sleep(2);
const never = new AbortController().signal;

/** What came of a promise by now. */
async function now<T>(p: Promise<T>): Promise<T | undefined> {
  let got: T | undefined;
  void p.then((v) => (got = v), () => undefined);
  await soon();
  return got;
}

/** Tabs that wait again and again, as the pages do; `held`: the waits there are at once, `gap`: the longest a tab was without one. */
function waiting(turns: Turns, ids: string[]) {
  const at = { held: 0, most: 0, gap: 0, broken: 0, stop: false };
  const page = async (id: string) => {
    let last = Date.now();
    while (!at.stop) {
      const turn = await turns.wait(id, LONG);
      at.gap = Math.max(at.gap, Date.now() - last);
      at.most = Math.max(at.most, ++at.held);
      await new Promise<void>((r) => {
        const timer = setTimeout(r, turn.ms);
        turn.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          at.broken++;
          r();
        });
      });
      at.held--;
      last = Date.now();
      turn.done();
    }
  };
  for (const id of ids) void page(id);
  return at;
}
const names = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

describe("Turns", () => {
  it("lets five calls run at once, and the others in their order", async () => {
    const turns = new Turns();
    const five = await Promise.all(names(5).map(() => turns.call(never)));
    const ctrl = new AbortController();
    const gone = turns.call(ctrl.signal);
    const sixth = turns.call(never);
    const seventh = turns.call(never);
    ctrl.abort();
    await assert.rejects(gone, /Cancelled/);
    assert.equal(await now(sixth), undefined);
    five[0]();
    five[0]();
    assert.ok(await now(sixth));
    assert.equal(await now(seventh), undefined);
    five[1]();
    assert.ok(await now(seventh));
  });

  it("lets up to three tabs wait for as long as they want", async () => {
    const turns = new Turns(50);
    const got = await Promise.all(names(3).map((id) => turns.wait(id, LONG)));
    await sleep(200);
    assert.deepEqual(got.map((t) => [t.ms, t.signal.aborted]), Array(3).fill([LONG, false]));
  });

  it("has more tabs take turns, each again soon", async () => {
    for (const n of [4, 8, 40]) {
      const at = waiting(new Turns(300), names(n));
      await sleep(1000);
      at.stop = true;
      assert.equal(at.most, 3);
      assert.ok(at.gap < 700, `${n} tabs: ${at.gap} ms without a wait`);
    }
  });

  it("gives calls the places of waits, down to one, and back", async () => {
    const turns = new Turns(100);
    const at = waiting(turns, names(3));
    await soon();
    const calls = await Promise.all(names(2).map(() => turns.call(never)));
    await soon();
    assert.deepEqual([at.held, at.broken], [3, 0]);
    calls.push(...(await Promise.all(names(3).map(() => turns.call(never)))));
    await soon();
    assert.equal(at.held, 1);
    at.gap = 0;
    await sleep(500);
    assert.equal(at.held, 1);
    assert.ok(at.gap < 300, `${at.gap} ms without a wait`);
    for (const done of calls) done();
    await sleep(300);
    assert.equal(at.held, 3);
    at.stop = true;
  });

  it("ends even the only wait again and again while calls have all other connections", async () => {
    const turns = new Turns(50);
    const at = waiting(turns, ["a"]);
    await soon();
    await Promise.all(names(5).map(() => turns.call(never)));
    await sleep(400);
    at.stop = true;
    assert.ok(at.broken >= 1);
  });

  it("keeps the place of a wait that its page broke off for the page's next one", async () => {
    const turns = new Turns(LONG);
    const ctrl = new AbortController();
    const own = await turns.wait("a", LONG, ctrl.signal);
    for (const id of ["b", "c"]) await turns.wait(id, LONG);
    const d = turns.wait("d", LONG);
    ctrl.abort();
    own.done();
    assert.equal(await now(d), undefined);
    assert.ok(await now(turns.wait("a", LONG)));
    assert.equal(await now(d), undefined);
    turns.leave("a");
    assert.ok(await now(d));
  });

  it("gives the kept place away when the page does not come", async () => {
    const turns = new Turns(LONG);
    const ctrl = new AbortController();
    const own = await turns.wait("a", LONG, ctrl.signal);
    for (const id of ["b", "c"]) await turns.wait(id, LONG);
    const d = turns.wait("d", LONG);
    ctrl.abort();
    own.done();
    await sleep(1100);
    assert.ok(await now(d));
  });

  it("puts a new wait of a tab in the place of its old one", async () => {
    const turns = new Turns();
    const old = await turns.wait("a", LONG);
    const next = await now(turns.wait("a", LONG));
    assert.ok(next);
    assert.equal(old.signal.aborted, true);
    old.done();
    assert.equal(next.signal.aborted, false);
  });

  it("forgets a wait that was given up before its turn", async () => {
    const turns = new Turns(LONG);
    const held: WaitTurn[] = [];
    for (const id of names(3)) held.push(await turns.wait(id, LONG));
    const ctrl = new AbortController();
    const gone = turns.wait("d", LONG, ctrl.signal);
    ctrl.abort();
    await assert.rejects(gone, /Cancelled/);
    held[0].done();
    assert.ok(await now(turns.wait("e", LONG)));
    await assert.rejects(turns.wait("f", LONG, ctrl.signal), /Cancelled/);
  });
});
