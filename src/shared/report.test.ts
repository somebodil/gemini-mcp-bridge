import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detailText, problem } from "./report.ts";

describe("a problem in the console", () => {
  it("writes its details into its text, not as objects that show as [object Object]", (t) => {
    const errors = t.mock.method(console, "error", () => undefined);
    const cause = new TypeError("Failed to fetch");
    const e = Object.assign(new Error("The connection closed", { cause }), { kind: "lost" });
    problem("run_command failed (42655 ms): The connection closed", { arguments: { command: "sleep 60" }, server: "http://127.0.0.1:7341/mcp", error: e });
    const [line, ...rest] = errors.mock.calls[0].arguments as string[];
    assert.equal(rest.length, 0);
    const want = '[MCP Bridge] run_command failed (42655 ms): The connection closed\n{"arguments":{"command":"sleep 60"},"server":"http://127.0.0.1:7341/mcp","error":"Error: The connection closed {\\\"kind\\\":\\\"lost\\\"}\\n  cause: TypeError: Failed to fetch';
    assert.ok(line.startsWith(want), line);
    assert.ok(!line.includes("[object Object]"), line);
  });

  it("keeps the start and the end of a long string, and says how much is cut", () => {
    const text = detailText({ old_string: `${"a".repeat(3000)}${"b".repeat(3000)}` });
    assert.match(text, /^\{"old_string":"a{2000}…\(2,000 characters cut\)…b{2000}"\}$/);
    assert.equal(detailText("plain"), "plain");
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    assert.equal(detailText(loop), "(a value that refers to itself)");
  });
});
