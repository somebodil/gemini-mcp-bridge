import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Outcome, ParsedCall } from "../shared/protocol.ts";
import { MAX_UNREADABLE_REPLIES, runSteps, Unreadable, unreadable, type Runner, type Step } from "./calls.ts";

class Row {
  state = "";
  set(state: "skipped"): void {
    this.state = state;
  }
}

const call = (tool: string, n = 0): { call: ParsedCall; row: Row } => ({ call: { tool, arguments: { n } }, row: new Row() });
const bad: Step<Row> = { problem: unreadable({ snippet: "{oops", error: "JSON.parse cannot read the call" }) };

/** A runner that writes down when each call started and ended, and how many ran at once. */
function runner(readers: string[] = [], signal = new AbortController().signal) {
  const log: string[] = [];
  let running = 0;
  let most = 0;
  const numbers: [number, number][] = [];
  const r: Runner<Row> = {
    signal,
    sideBySide: (tool) => readers.includes(tool),
    async run(c, _row, i, n): Promise<Outcome> {
      numbers.push([i, n]);
      log.push(`start ${c.tool}`);
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 5));
      running--;
      log.push(`end ${c.tool}`);
      return { tool: c.tool, ok: true, text: `ran ${c.tool} ${String(c.arguments.n)}` };
    },
  };
  return { r, log, numbers, most: () => most };
}

describe("runSteps", () => {
  it("runs the calls one after the other, in reply order", async () => {
    const { r, log, numbers, most } = runner();
    const out = await runSteps([call("a"), call("b"), call("c")], r);
    assert.deepEqual(log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
    assert.deepEqual(out.map((o) => o.tool), ["a", "b", "c"]);
    assert.deepEqual(numbers, [[1, 3], [2, 3], [3, 3]]);
    assert.equal(most(), 1);
  });

  it("runs calls in a row that only read side by side, their results in order", async () => {
    const { r, log, numbers, most } = runner(["read"]);
    const out = await runSteps([call("read", 1), call("read", 2), call("write"), call("read", 3)], r);
    // the write waits for both reads, and the last read for the write
    assert.deepEqual(log, ["start read", "start read", "end read", "end read", "start write", "end write", "start read", "end read"]);
    assert.equal(most(), 2);
    assert.deepEqual(out.map((o) => o.text), ["ran read 1", "ran read 2", "ran write 0", "ran read 3"]);
    assert.deepEqual(numbers.map(([i]) => i), [1, 2, 3, 4]);
  });

  it("puts a block that could not be read in its place, and does not run across it side by side", async () => {
    const { r, most } = runner(["read"]);
    const out = await runSteps([call("read", 1), bad, call("read", 2)], r);
    assert.deepEqual(out.map((o) => `${o.tool} ${o.ok}`), ["read true", "mcp_call false", "read true"]);
    assert.match(out[1].text, /JSON\.parse cannot read the call\nYou wrote: \{oops\nWrite the call again as/);
    assert.equal(most(), 1);
  });

  it("runs at most the limit, also side by side; the rest get an error back and show as passed over", async () => {
    const { r, numbers, most } = runner(["read"]);
    const steps = [call("read", 1), call("read", 2), call("read", 3), call("write", 4), call("read", 5)];
    const out = await runSteps(steps, r, 2);
    assert.equal(most(), 2);
    assert.deepEqual(numbers, [[1, 2], [2, 2]]);
    assert.deepEqual(out.map((o) => o.ok), [true, true, false, false, false]);
    assert.equal(out[2].text, "Not run: at most 2 calls per reply. Call it again in the next reply.");
    assert.deepEqual(steps.map((s) => s.row.state), ["", "", "skipped", "skipped", "skipped"]);
  });

  it("passes over the calls whose turn comes after the user left, without a result for them", async () => {
    const ctrl = new AbortController();
    const { r, log } = runner([], ctrl.signal);
    const run = r.run.bind(r);
    r.run = async (c, row, i, n) => {
      const o = await run(c, row, i, n);
      if (c.tool === "a") ctrl.abort();
      return o;
    };
    const steps = [call("a"), call("b"), call("c")];
    const out = await runSteps(steps, r);
    assert.deepEqual(log, ["start a", "end a"]);
    assert.deepEqual(out.map((o) => o.tool), ["a"]);
    assert.deepEqual(steps.map((s) => s.row.state), ["", "skipped", "skipped"]);
  });

  it("asks whether a tool runs side by side when its turn comes: one allowed meanwhile counts", async () => {
    const readers: string[] = [];
    const { r, most } = runner(readers);
    const run = r.run.bind(r);
    r.run = async (c, row, i, n) => {
      const o = await run(c, row, i, n);
      // the user pressed "Always allow" on the first one
      readers.push("read");
      return o;
    };
    await runSteps([call("read", 1), call("read", 2), call("read", 3)], r);
    assert.equal(most(), 2);
  });
});

describe("Unreadable", () => {
  it("says to stop at the third reply in a row with nothing but unreadable calls, and what was wrong, each once", () => {
    assert.equal(MAX_UNREADABLE_REPLIES, 3);
    const u = new Unreadable();
    u.reply(["text"], 0);
    // several in one reply are one try
    u.reply(["control", "control"], 0);
    assert.equal(u.stop, null);
    u.reply(["text"], 0);
    assert.deepEqual(u.stop, ["text", "control"]);
    u.reset();
    assert.equal(u.stop, null);
  });

  it("begins anew at a call that could be read, also beside one that could not, and at an answer without a call", () => {
    for (const [wrong, readable] of [[[], 1], [["cut"], 1], [[], 0]] as const) {
      const u = new Unreadable();
      u.reply(["cut"], 0);
      u.reply(["cut"], 0);
      u.reply([...wrong], readable);
      u.reply(["cut"], 0);
      u.reply(["cut"], 0);
      assert.equal(u.stop, null);
      u.reply(["cut"], 0);
      assert.deepEqual(u.stop, ["cut"]);
    }
  });
});
