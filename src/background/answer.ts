// The service worker's side of a tab where programs may write (shared/answer.ts): one of these per port, that is per
// tab and server. It waits at the server for as long as the page asks it to, and passes the answers on.

import { PULSE_MS, type AnswerEvent, type AnswerRequest, type ProgramMessage } from "../shared/answer.ts";
import { problem } from "../shared/report.ts";
import { McpError, resultToText, type CallToolResult } from "./mcp-client.ts";

/** Chrome ends a service worker that had nothing to do for 30 seconds: each wait is over before that. */
const WAIT_SEC = 20;
/** After a wait that failed, the page is told to ask again after 1 s, 2 s, 4 s ... up to this. */
const MAX_RETRY_MS = 5000;
/** The page is told this long after an answer did not get to the server, and gives it again. */
const REPLY_RETRY_MS = 1500;

/** What is called on the server; the client behind it may be another one after the settings changed. */
export interface AnswerServer {
  call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<CallToolResult>;
}

export interface AnswerPort {
  post(e: AnswerEvent): void;
}

export class Answerer {
  private readonly chat: string;
  private readonly site: string;
  private readonly server: AnswerServer;
  private readonly port: AnswerPort;
  private waiting: AbortController | null = null;
  /** The answers on their way: a wait begins when they are there, so that the server never hears of the next one first. */
  private replies: Promise<void> = Promise.resolve();
  private pulse: ReturnType<typeof setInterval> | undefined;
  private failures = 0;
  private replyFailed = false;
  private closed = false;
  /** The server knows of this chat. */
  private known = false;
  /** The page opens a new chat for a message. */
  private opening = false;

  constructor(chat: string, site: string, server: AnswerServer, port: AnswerPort) {
    this.chat = chat;
    this.site = site;
    this.server = server;
    this.port = port;
  }

  take(msg: AnswerRequest): void {
    if (this.closed) return;
    if (msg.type === "state") {
      this.opening = msg.state === "opening";
      void this.wait(msg);
    } else if (msg.type === "reply") {
      this.opening = false;
      this.replies = this.replies.then(() => this.reply(msg));
    } else {
      clearInterval(this.pulse);
      this.pulse = msg.on ? setInterval(() => this.port.post({ type: "pulse" }), PULSE_MS) : undefined;
    }
  }

  /** The tab went away, or the user turned it off: the server is told, so that nobody waits for it. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pulse);
    // the way to a new chat may load the page anew: the server keeps the message for the page that comes, as long as
    // this wait lasts and a little more
    if (this.opening) return;
    this.waiting?.abort();
    if (!this.known) return;
    // the program hears of it by itself when this does not get there
    void this.replies.then(() => this.server.call("wait_for_message", { chat: this.chat, leaving: true }, 5000)).catch(() => undefined);
  }

  private async wait(msg: Extract<AnswerRequest, { type: "state" }>): Promise<void> {
    this.waiting?.abort();
    const ctrl = new AbortController();
    this.waiting = ctrl;
    let event: AnswerEvent;
    try {
      await this.replies;
      if (ctrl.signal.aborted) return;
      const args = { chat: this.chat, site: this.site, title: msg.title, state: msg.state, new_chat: true, stops: true, wait_seconds: WAIT_SEC, ...(msg.waitsFor ? { waits_for: msg.waitsFor } : {}), ...(msg.workingOn ? { working_on: msg.workingOn } : {}), ...(msg.stopping ? { stopping: true } : {}) };
      this.known = true;
      event = eventOf(await this.server.call("wait_for_message", args, (WAIT_SEC + 15) * 1000, ctrl.signal));
      this.failures = 0;
    } catch (e) {
      if (ctrl.signal.aborted) return;
      const error = e instanceof Error ? e.message : String(e);
      // a server that is not there is no news: the page says so, and this goes on until it is back
      if (!this.failures && !(e instanceof McpError && e.kind !== "rpc" && e.kind !== "protocol")) problem(`Could not wait for the messages of programs: ${error}`, e);
      event = { type: "again", error };
      await new Promise((r) => setTimeout(r, Math.min(MAX_RETRY_MS, 1000 * 2 ** this.failures++)));
    }
    // what came for a wait that another one took the place of: the server gives a message again that the page does not
    // say it has
    if (!ctrl.signal.aborted) this.port.post(event);
  }

  private async reply(msg: Extract<AnswerRequest, { type: "reply" }>): Promise<void> {
    const { id, text, isError, stopped } = msg;
    const args = { chat: this.chat, id, text, is_error: isError, ...(stopped ? { stopped: true, in_chat: stopped.inChat, ...(stopped.note ? { note: stopped.note } : {}) } : {}) };
    const give = async (a: Record<string, unknown>) => {
      const r = await this.server.call("reply_to_message", a, 15_000);
      if (r.isError) throw new Error(resultToText(r));
    };
    let ok = false;
    try {
      await give(args).catch((e: unknown) => {
        if (!(e instanceof McpError && e.status === 413)) throw e;
        return give({ chat: this.chat, id, is_error: true, text: `The answer is in the chat, but it is too long to be handed over (${text.length.toLocaleString("en-US")} characters): the user can read it there.` });
      });
      ok = true;
    } catch (e) {
      // the page has it still, and gives it again
      if (!this.replyFailed) problem("The answer of the chat did not get to the server yet; it is given again.", e);
      if (!this.closed) await new Promise((r) => setTimeout(r, REPLY_RETRY_MS));
    }
    this.replyFailed = !ok;
    if (!this.closed) this.port.post({ type: "replied", id, ok });
  }
}

function eventOf(r: CallToolResult): AnswerEvent {
  const text = resultToText(r);
  if (r.isError) throw new Error(text);
  const got = JSON.parse(text) as { message?: { id?: unknown; from?: unknown; text?: unknown; new_chat?: unknown; opened?: unknown }; stop?: unknown; cancelled?: unknown };
  const m = got.message;
  if (m && typeof m.id === "string" && typeof m.text === "string") {
    const message: ProgramMessage = { id: m.id, from: typeof m.from === "string" ? m.from : "", text: m.text };
    if (m.new_chat === true) Object.assign(message, { newChat: true, opened: m.opened === true });
    return { type: "message", message };
  }
  if (typeof got.stop === "string") return { type: "stop", id: got.stop };
  return typeof got.cancelled === "string" ? { type: "cancelled", id: got.cancelled } : { type: "again" };
}
