import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Policy } from "./config.ts";
import { alwaysAllow, exposeTools, noSuchTool, policyOf, setPolicy } from "./tools.ts";

/** Settings with these policies by name, and none for a tool of a server yet. */
const named = (policies: Record<string, Policy> = {}) => ({ toolPolicies: {} as Record<string, Policy>, policies });
/** Each tool's name and policy, those that are off too. */
const runs = (list: typeof servers, settings: ReturnType<typeof named>) => {
  const { visible, hidden } = exposeTools(list, settings);
  return Object.fromEntries([...visible, ...hidden].map((t) => [t.name, t.policy]));
};

const servers = [
  { id: "a", name: "local", tools: [{ name: "read_file" }, { name: "run_command" }] },
  { id: "b", name: "other", tools: [{ name: "read_file" }, { name: "search" }] },
];

describe("exposeTools", () => {
  it("prefixes a name only when two servers share it", () => {
    const { visible } = exposeTools(servers, named());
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
    const { visible, hidden } = exposeTools(servers, named({ run_command: "ask", search: "off" }));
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

describe("how a tool runs", () => {
  const [local, other] = servers;
  const find = (list: typeof servers, settings: ReturnType<typeof named>, name: string) => {
    const { visible, hidden } = exposeTools(list, settings);
    const tool = [...visible, ...hidden].find((t) => t.name === name);
    assert.ok(tool, name);
    return tool;
  };

  for (const policy of ["ask", "off"] as const)
    it(`stays "${policy}" when a server with a tool of the same name comes or goes, and so its name changes`, () => {
      // set while both are there, then the other one is gone, and back
      const both = named();
      setPolicy(both, find(servers, both, "local__read_file"), policy);
      assert.deepEqual(runs(servers, both), { local__read_file: policy, run_command: "auto", other__read_file: "auto", search: "auto" });
      assert.equal(runs([local], both).read_file, policy);
      assert.equal(runs([other], both).read_file, "auto", "the other server's tool was never set");
      // set while it was alone, then another one comes
      const alone = named();
      setPolicy(alone, find([local], alone, "read_file"), policy);
      assert.equal(runs(servers, alone).local__read_file, policy);
    });

  it("counts what is stored by name alone (all that earlier versions kept) for whatever name the tool has now", () => {
    assert.equal(runs(servers, named({ read_file: "ask" })).local__read_file, "ask");
    assert.equal(runs([local], named({ local__read_file: "off" })).read_file, "off");
    // the full name is the tool's own; the short one may have been set for another server's tool
    assert.equal(runs(servers, named({ local__read_file: "auto", read_file: "ask" })).local__read_file, "auto");
    assert.equal(runs([local], named({ local__read_file: "ask", read_file: "auto" })).read_file, "ask");
    assert.equal(runs([local], named({ local__read_file: "auto", read_file: "off" })).read_file, "off");
  });

  it("is the last choice made for it, whatever was stored by name before", () => {
    const s = named({ local__read_file: "off", read_file: "ask" });
    setPolicy(s, find([local], s, "read_file"), "auto");
    assert.equal(runs([local], s).read_file, "auto");
    assert.equal(runs(servers, s).local__read_file, "auto");
  });

  it("is kept when its server is renamed, and when it is removed and added again", () => {
    const s = named();
    setPolicy(s, find(servers, s, "local__read_file"), "ask");
    assert.equal(runs([{ ...local, name: "mine" }, other], s).mine__read_file, "ask");
    assert.equal(runs([{ ...local, id: "new" }, other], s).local__read_file, "ask");
  });

  it("is Auto without a choice, also for a name every object inherits", () => {
    const odd = [{ id: "a", name: "local", tools: ["toString", "constructor", "__proto__"].map((name) => ({ name })) }];
    const s = named();
    for (const t of exposeTools(odd, s).visible) {
      assert.equal(policyOf(s, t), "auto", t.name);
      setPolicy(s, t, "ask");
      assert.equal(policyOf(s, t), "ask", t.name);
    }
    assert.equal(Object.getPrototypeOf(s.policies), Object.prototype);
  });

  it("is Auto after Always allow, but for a tool that was turned off meanwhile", () => {
    const s = named({ read_file: "ask", run_command: "off" });
    alwaysAllow(s, find([local], s, "read_file"));
    alwaysAllow(s, find([local], s, "run_command"));
    assert.deepEqual(runs([local], s), { read_file: "auto", run_command: "off" });
    // also when it was turned off under its other name
    const other = named({ local__run_command: "off" });
    alwaysAllow(other, find([local], other, "run_command"));
    assert.equal(runs([local], other).run_command, "off");
  });
});
