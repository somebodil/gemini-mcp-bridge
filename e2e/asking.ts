// The endpoint for answers of a server (src/shared/answer.ts), played for the tests: a test asks as a program does
// through local-mcp-bridge-server, and sees what the extension says of the chat. One message at a time, no time limits.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

type Told = { chat: string; state?: string; title?: string; site?: string; working_on?: string; new_chat?: boolean; stops?: boolean; waits_for?: string; stopping?: boolean; wait_seconds?: number; leaving?: boolean };
type Replied = { id: string; text: string; is_error?: boolean; stopped?: boolean; in_chat?: boolean; note?: string };
type Reply = { text: string; isError: boolean; stopped?: boolean; inChat?: boolean; note?: string };
type Waited = { message?: { id: string; from: string; text: string; new_chat?: boolean; opened?: boolean }; cancelled?: string; stop?: string };

/** The server takes a page for closed that is not back this long after its wait ended, or broke off. */
const BACK_MS = 10_000;
const BROKEN_MS = 2000;

export class Asking {
  /** The states the extension told, one after the other, each with the message it was at (two alike in a row once). */
  readonly states: string[] = [];
  /** The last wait that came. */
  last: Told | null = null;
  /** Waits so far. */
  waits = 0;
  /** How often the server would have taken the page for closed, while it was not. */
  lost = 0;
  private back: ReturnType<typeof setTimeout> | undefined;
  private open: ((w: Waited) => void) | null = null;
  private next: Waited["message"] | null = null;
  /** The message handed over last. */
  private given: Waited["message"] | null = null;
  /** The page said that it has it. */
  private taken = false;
  private readonly answers = new Map<string, (r: Reply) => void>();
  private count = 0;
  private stopped = "";

  /** A program's message, handed over at the next wait; resolves with the chat's answer. `newChat`: as the first of a new chat. */
  ask(text: string, from = "Claude Code", newChat = false): Promise<Reply> {
    const id = `m${++this.count}`;
    this.next = { id, from, text, ...(newChat ? { new_chat: true } : {}) };
    this.hand();
    return new Promise((r) => this.answers.set(id, r));
  }

  /** Stops the message asked last; said again, as the server does, until the page is at it. */
  stop(): void {
    this.stopped = `m${this.count}`;
    this.open?.({ stop: this.stopped });
  }

  /** Answers that are not taken, as from a server that is gone: so many. */
  refuse = 0;

  /** Nobody waits any more for the message asked last. */
  cancel(): void {
    const id = `m${this.count}`;
    this.answers.delete(id);
    if (this.next?.id === id) this.next = null;
    else this.open?.({ cancelled: id });
  }

  private hand(): void {
    if (!this.open || !this.next || this.last?.working_on) return;
    this.given = this.next;
    this.taken = false;
    this.next = null;
    this.open({ message: this.given });
  }

  private wait(t: Told, signal: AbortSignal): Promise<Waited> {
    this.waits++;
    clearTimeout(this.back);
    // the page was loaded anew while it opened a new chat: the new page gets the message again, once
    if (this.last?.state === "opening" && this.last.working_on === this.given?.id && !t.working_on && this.given && this.answers.has(this.given.id) && !this.given.opened) this.next = { ...this.given, opened: true };
    if (t.working_on && t.working_on === this.given?.id) this.taken = true;
    // the answer to its last wait was lost on the way (its worker ended): it gets the message again
    else if (!t.working_on && !t.leaving && !this.taken && !this.next && this.given && this.answers.has(this.given.id)) this.next = this.given;
    this.last = t;
    const told = t.leaving ? "left" : `${t.state}${t.working_on ? ` ${t.working_on}` : ""}${t.waits_for ? ` for ${t.waits_for}` : ""}${t.stopping ? " stopping" : ""}`;
    if (this.states.at(-1) !== told) this.states.push(told);
    this.open?.({});
    if (t.leaving) return Promise.resolve({});
    if (t.working_on && !this.answers.has(t.working_on)) return Promise.resolve({ cancelled: t.working_on });
    if (t.working_on && t.working_on === this.stopped && !t.stopping) return Promise.resolve({ stop: this.stopped });
    return new Promise((resolve) => {
      const done = (w: Waited, broken = false) => {
        if (this.open === done) {
          this.open = null;
          this.back = setTimeout(() => this.lost++, broken ? BROKEN_MS : BACK_MS).unref();
        }
        clearTimeout(timer);
        resolve(w);
      };
      const timer = setTimeout(() => done({}), (t.wait_seconds ?? 20) * 1000);
      signal.addEventListener("abort", () => done({}, true));
      this.open = done;
      this.hand();
    });
  }

  /** What became of the message: true once it is taken. */
  private reply(a: Replied): boolean {
    if (this.refuse) {
      this.refuse--;
      return false;
    }
    this.answers.get(a.id)?.({ text: a.text, isError: a.is_error === true, ...(a.stopped ? { stopped: true, inChat: a.in_chat, ...(a.note ? { note: a.note } : {}) } : {}) });
    this.answers.delete(a.id);
    return true;
  }

  /** The MCP server behind one request. */
  server(of: (chat: string) => Asking = () => this): Server {
    const s = new Server({ name: "test-server", version: "1.0.0" }, { capabilities: { tools: {} } });
    s.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
      const args = (req.params.arguments ?? {}) as unknown as Told & Replied;
      const chat = of(args.chat);
      if (req.params.name === "wait_for_message") return { content: [{ type: "text", text: JSON.stringify(await chat.wait(args, extra.signal)) }] };
      if (!chat.reply(args)) throw new Error("not now");
      return { content: [{ type: "text", text: "Passed on." }] };
    });
    return s;
  }
}

/** The same for several chats at once, each with its own `Asking`, by the id the extension gives it. */
export class AskingMany {
  readonly chats = new Map<string, Asking>();

  server(): Server {
    return new Asking().server((id) => {
      const chat = this.chats.get(id) ?? new Asking();
      this.chats.set(id, chat);
      return chat;
    });
  }
}
