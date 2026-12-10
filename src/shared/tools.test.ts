import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Policy } from "./config.ts";
import { alwaysAllow, exposeTools, noSuchTool, own, policyOf } from "./tools.ts";

const servers = [
  { id: "a", name: "local", tools: [{ name: "read_file" }, { name: "run_command" }] },
  { id: "b", name: "other", tools: [{ name: "read_file" }, { name: "search" }] },
];

describe("exposeTools", () => {
  it("prefixes a name only when two servers share it", () => {
    const { visible } = exposeTools(servers, {});
    assert.deepEqual(
      visible.map((t) => [t.name, t.original, t.serverId]),
      [
        ["local__read_file", "read_file", "a"],
        ["run_command", "run_command", "a"],
        ["other__read_file", "read_file", "b"],
        ["search", "search", "b"],
      ],
    );
  });

  it("runs a tool by itself unless it is set to Ask, and hides off ones", () => {
    const { visible, hidden } = exposeTools(servers, { run_command: "ask", search: "off" });
    assert.deepEqual(
      visible.map((t) => [t.name, t.policy]),
      [
        ["local__read_file", "auto"],
        ["run_command", "ask"],
        ["other__read_file", "auto"],
      ],
    );
    assert.deepEqual(
      hidden.map((t) => t.name),
      ["search"],
    );
  });

  it("says which tools there are when one is missing", () => {
    assert.equal(noSuchTool("x", ["a", "b"]), 'There is no tool named "x". Available tools: a, b. Call one of these, with its name exactly as written here.');
    assert.equal(noSuchTool("x", []), 'There is no tool named "x", and no tool is available now: the MCP server may not be connected. Do not call again: tell the user.');
  });
});

describe("Always allow", () => {
  it("makes the tool Auto, and leaves one that was turned off meanwhile off", () => {
    const policies: Record<string, Policy> = { a: "ask", off: "off" };
    alwaysAllow(policies, "a");
    alwaysAllow(policies, "new");
    alwaysAllow(policies, "off");
    assert.deepEqual(policies, { a: "auto", new: "auto", off: "off" });
  });

  it("is how a tool runs: its own policy, else Auto (also for a name every object inherits)", () => {
    const policies: Record<string, Policy> = { a: "ask", b: "off" };
    assert.deepEqual(["a", "b", "c", "toString", "constructor"].map((n) => policyOf(policies, n)), ["ask", "off", "auto", "auto", "auto"]);
  });

  it("takes a tool named like what every object inherits, and never the prototype", () => {
    const policies: Record<string, Policy> = {};
    assert.equal(own(policies, "toString"), undefined);
    alwaysAllow(policies, "toString");
    alwaysAllow(policies, "__proto__");
    assert.equal(own(policies, "toString"), "auto");
    assert.deepEqual(Object.keys(policies), ["toString"]);
    assert.equal(Object.getPrototypeOf(policies), Object.prototype);
  });
});
