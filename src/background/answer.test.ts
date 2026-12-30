import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ANSWER_CAPABILITY, answerUrl, type AnswerEvent } from "../shared/answer.ts";
import { Answerer, type AnswerServer } from "./answer.ts";
import { McpError, type CallToolResult } from "./mcp-client.ts";

describe("answerUrl", () => {
  const caps = (path: unknown) => ({ experimental: { [ANSWER_CAPABILITY]: { path } } });

  it("takes the path a server names, on its own host only", () => {
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", caps("/answer")), "http://127.0.0.1:7341/answer");
    // the token would go to another host
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", caps("http://example.com/answer")), undefined);
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", caps("//example.com/answer")), undefined);
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", caps("http://127.0.0.1:7342/answer")), undefined);
  });

  it("is undefined for a server without it", () => {
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", undefined), undefined);
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", {}), undefined);
    assert.equal(answerUrl("http://127.0.0.1:7341/mcp", caps(7)), undefined);
  });
});

interface Call {
  tool: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  answer(o: object | Error): void;
}

/** An Answerer whose server is the test: `calls` in order, `events` what the page got. */
function played() {
  const calls: Call[] = [];
  const events: AnswerEvent[] = [];
  const server: AnswerServer = {
    call: (tool, args, _timeout, signal) =>
      new Promise<CallToolResult>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
        calls.push({ tool, args, signal, answer: (o) => (o instanceof Error ? reject(o) : resolve({ content: [{ type: "text", text: JSON.stringify(o) }] })) });
      }),
  };
  return { calls, events, a: new Answerer("ab12-7", "chat.example", server, { post: (e) => events.push(e) }) };
}

const soon = () => new Promise((r) => setTimeout(r, 5));

describe("Answerer", () => {
  it("hands over that a message is for a new chat, and keeps its place at the server while the page is loaded anew for it", async () => {
    const { calls, events, a } = played();
    a.take({ type: "state", state: "ready", title: "" });
    await soon();
    calls[0].answer({ message: { id: "1", from: "Claude Code", text: "hi", new_chat: true } });
    await soon();
    assert.deepEqual(events, [{ type: "message", message: { id: "1", from: "Claude Code", text: "hi", newChat: true, opened: false } }]);
    a.take({ type: "state", state: "opening", title: "", workingOn: "1" });
    await soon();
    a.close();
    await soon();
    assert.equal(calls.length, 2, "the server is not told that the page leaves");
    assert.equal(calls[1].signal?.aborted, false);
  });

  it("tells the server that the page leaves when no new chat came", async () => {
    const { calls, a } = played();
    a.take({ type: "state", state: "opening", title: "", workingOn: "1" });
    await soon();
    a.take({ type: "reply", id: "1", text: "no", isError: true });
    a.close();
    await soon();
    calls.find((c) => c.tool === "reply_to_message")?.answer({});
    await soon();
    assert.equal(calls.at(-1)?.args.leaving, true);
  });

  it("waits as the page says, and hands over what comes", async () => {
    const { calls, events, a } = played();
    a.take({ type: "state", state: "ready", title: "A chat" });
    await soon();
    assert.deepEqual(calls[0].args, { chat: "ab12-7", site: "chat.example", title: "A chat", state: "ready", new_chat: true, stops: true, wait_seconds: 20 });
    const message = { id: "1", from: "Claude Code", text: "hi" };
    calls[0].answer({ message });
    await soon();
    assert.deepEqual(events, [{ type: "message", message }]);
    a.take({ type: "state", state: "answering", title: "A chat", workingOn: "1" });
    await soon();
    assert.equal(calls[1].args.working_on, "1");
    calls[1].answer({ cancelled: "1" });
    await soon();
    assert.deepEqual(events[1], { type: "cancelled", id: "1" });
  });

  it("a new state takes the place of the wait before, and what still came for that one is not used", async () => {
    const { calls, events, a } = played();
    a.take({ type: "state", state: "ready", title: "" });
    await soon();
    a.take({ type: "state", state: "running", title: "" });
    await soon();
    assert.equal(calls[0].signal?.aborted, true);
    calls[1].answer({});
    await soon();
    assert.deepEqual(events, [{ type: "again" }]);
  });

  it("begins the next wait only when the answer is at the server", async () => {
    const { calls, a } = played();
    a.take({ type: "reply", id: "1", text: "42", isError: false });
    a.take({ type: "state", state: "ready", title: "" });
    await soon();
    assert.deepEqual(calls.map((c) => c.tool), ["reply_to_message"]);
    assert.deepEqual(calls[0].args, { chat: "ab12-7", id: "1", text: "42", is_error: false });
    calls[0].answer({});
    await soon();
    assert.deepEqual(calls.map((c) => c.tool), ["reply_to_message", "wait_for_message"]);
  });

  it("asks the page to wait again some time after a wait that failed", async () => {
    const { calls, events, a } = played();
    a.take({ type: "state", state: "ready", title: "" });
    await soon();
    const at = Date.now();
    calls[0].answer(new Error("no server"));
    while (!events.length) await soon();
    assert.deepEqual(events, [{ type: "again", error: "no server" }]);
    assert.ok(Date.now() - at >= 900);
  });

  it("hands over that a message is to be stopped, and says what the page is at with it", async () => {
    const { calls, events, a } = played();
    a.take({ type: "state", state: "running", title: "", workingOn: "1", waitsFor: "user" });
    await soon();
    assert.equal(calls[0].args.waits_for, "user");
    calls[0].answer({ stop: "1" });
    await soon();
    assert.deepEqual(events, [{ type: "stop", id: "1" }]);
    a.take({ type: "state", state: "answering", title: "", workingOn: "1", stopping: true });
    await soon();
    assert.equal(calls[1].args.stopping, true);
    a.take({ type: "reply", id: "1", text: "Half", isError: false, stopped: { inChat: true, note: "n" } });
    await soon();
    assert.deepEqual(calls[2].args, { chat: "ab12-7", id: "1", text: "Half", is_error: false, stopped: true, in_chat: true, note: "n" });
  });

  it("says whether the server has the answer, and one too long for it gives way to a word that says so", async () => {
    const { calls, events, a } = played();
    a.take({ type: "reply", id: "1", text: "x", isError: false });
    await soon();
    calls[0].answer(new Error("no server"));
    while (!events.length) await soon();
    assert.deepEqual(events.shift(), { type: "replied", id: "1", ok: false });
    a.take({ type: "reply", id: "1", text: "x", isError: false });
    await soon();
    calls[1].answer(new McpError("http", "HTTP 413", 413));
    await soon();
    assert.equal(calls[2].args.is_error, true);
    assert.match(String(calls[2].args.text), /too long to be handed over \(1 characters\)/);
    calls[2].answer({});
    await soon();
    assert.deepEqual(events, [{ type: "replied", id: "1", ok: true }]);
  });

  it("tells the server that the chat is gone, after the last answer; a chat the server never heard of needs no word", async () => {
    const { calls, a } = played();
    a.take({ type: "state", state: "answering", title: "", workingOn: "1" });
    await soon();
    a.take({ type: "reply", id: "1", text: "turned off", isError: true });
    a.close();
    await soon();
    assert.deepEqual(calls.map((c) => c.tool), ["wait_for_message", "reply_to_message"]);
    calls[1].answer({});
    await soon();
    assert.deepEqual(calls[2].args, { chat: "ab12-7", leaving: true });
    const other = played();
    other.a.close();
    await soon();
    assert.equal(other.calls.length, 0);
  });
});
