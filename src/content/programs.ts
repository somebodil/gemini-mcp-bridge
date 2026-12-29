// Programs on the computer that write in this chat (shared/answer.ts): a message of theirs goes into the chat as the
// user's would, once the user is not writing and the AI is not answering, and the reply goes back when it is
// finished. Only in a tab where the user said so, on the status button's panel. How a message is sent and a reply
// is found is the bridge's (bridge.ts): this has what waits, what is under way, and what the user sees of it.

import { ANSWER_PORT, type AnswerEvent, type AnswerRequest, type ChatState, type ProgramMessage } from "../shared/answer.ts";
import { t } from "../shared/i18n.ts";
import { problem } from "../shared/report.ts";
import type { NewChat } from "./new-chat.ts";
import { dbg } from "./page.ts";
import type { FlowView } from "./ui.ts";

/** Nothing of an exchange shows on the page for this long (no reply awaited, no call running): no answer will come. */
const LOST_MS = 10_000;

/** What the bridge tells of the chat, and does for a message. */
export interface ChatHost {
  /** The ids of the servers that take answers; null while none is connected. */
  servers(): string[] | null;
  /** The extension works in this chat (not turned off, not learning the page). */
  active(): boolean;
  /** A message can go in now, or a new chat be opened for it: the user is not writing, no reply is awaited or written, no call runs. */
  free(newChat: boolean): boolean;
  /** A call of the chat's AI runs. */
  running(): boolean;
  /** Stopped after replies with nothing but calls that could not be read: nothing goes into this conversation till the user goes on. */
  stuck(): boolean;
  /** An exchange goes on: a reply is awaited, a call runs or waits for Run, results wait for the user. */
  busy(): boolean;
  /** Opens a new chat, as long as it is `wanted`; `opened`: the page was loaded anew on the way there. */
  newChat(opened: boolean, wanted: () => boolean): Promise<NewChat>;
  /** The chat on the page has no message yet. */
  empty(): boolean;
  /**
   * Puts the message in and sends it. "held": the user began to write meanwhile; nothing went in. `first`: only as the
   * first message of the chat, "notEmpty" where it has others.
   */
  send(text: string, first: boolean): Promise<"sent" | "held" | "failed" | "notEmpty">;
  /** Has the user show the page's New chat button; undefined where the page is known (gemini.google.com). */
  showNewChat?: () => void;
  /** Messages in a row at most, till the user does something in the chat. */
  most(): number;
  render(): void;
  /** Runs what waits for time to pass: the page's own timers are slowed down now. */
  pulse(): void;
}

/** What a program can do about a chat that is stopped (ChatHost.stuck). */
export const STUCK_TOLD = `Tell the user: they can press "${t("stuckContinue")}" in the tab, or write in the chat themselves. A question with "new_chat" can be asked at once.`;

type Stage = "held" | "opening" | "sending" | "sent";

/** What a program and the user are told when no new chat was opened. Nothing was sent then. */
const NO_NEW_CHAT = {
  noButton: {
    seen: "programsNoNewChat",
    told: () => `the extension does not know the New chat button of this page yet. Tell the user to show it once, in that tab: "${t("programsShowNewChat")}" in the extension's box on the page, then a click on the page's New chat button.`,
  },
  hidden: {
    seen: "programsNewChatHidden",
    told: () => "the page's New chat button cannot be pressed now; the side bar it is in may be folded. Tell the user to open the side bar in that tab.",
  },
  failed: {
    seen: "programsNewChatFailed",
    told: () => "the extension tried to open a new chat, but the page did not show an empty one. Tell the user to look at that tab.",
  },
} as const;

/** One server that takes answers: its port, and the message of a program it gave. */
class Line {
  readonly server: string;
  message: ProgramMessage | null = null;
  stage: Stage = "held";
  /** The new chat for the message was opened on this page. */
  opened = false;
  private readonly port: chrome.runtime.Port;
  private told = "";

  constructor(server: string, on: (e: AnswerEvent) => void, gone: () => void) {
    this.server = server;
    this.port = chrome.runtime.connect({ name: ANSWER_PORT + server });
    this.port.onMessage.addListener(on);
    this.port.onDisconnect.addListener(gone);
  }

  post(m: AnswerRequest): void {
    try {
      this.port.postMessage(m);
    } catch {
      // the port is gone: its end is told by onDisconnect
    }
  }

  /** Waits with this state; `anew`: also when the last wait had the same. */
  wait(state: ChatState, anew = false): void {
    const workingOn = this.message?.id;
    const key = `${state} ${workingOn ?? ""}`;
    if (!anew && key === this.told) return;
    this.told = key;
    this.post({ type: "state", state, title: document.title, ...(workingOn ? { workingOn } : {}) });
  }

  reply(text: string, isError: boolean): void {
    if (this.message) this.post({ type: "reply", id: this.message.id, text, isError });
    this.clear();
  }

  /** No message is under way here any more. */
  clear(): void {
    this.message = null;
    this.stage = "held";
    this.opened = false;
  }

  close(): void {
    try {
      this.port.disconnect();
    } catch {
      // gone already
    }
  }
}

export class Programs {
  private readonly host: ChatHost;
  /** The user lets programs write in this tab. */
  private on = false;
  private readonly lines = new Map<string, Line>();
  /** The line whose message goes next or is under way. */
  private now: Line | null = null;
  /** Messages since the user last did something in the chat. */
  private inRow = 0;
  /** The program that was told to stop, when there were too many in a row. */
  private paused: string | null = null;
  /** The program for which no new chat was opened last, and why: till another message comes, or the user did something. */
  private noNewChat: { from: string; why: keyof typeof NO_NEW_CHAT } | null = null;
  private aliveAt = 0;
  /** The line that wakes the page now. */
  private pulsing: Line | null = null;

  constructor(host: ChatHost) {
    this.host = host;
  }

  get open(): boolean {
    return this.on;
  }

  /** Messages may come in now. */
  private get listening(): boolean {
    return this.on && this.host.active();
  }

  let(on: boolean): void {
    this.on = on;
    this.inRow = 0;
    this.paused = null;
    this.noNewChat = null;
    if (!on) this.close("The user no longer lets programs write in this chat.");
    this.step();
    this.host.render();
  }

  /** The user sent a message, or said to go on: programs may write as many again. */
  userDid(): void {
    this.inRow = 0;
    this.paused = null;
    this.noNewChat = null;
  }

  /** The user showed the New chat button. */
  newChatShown(): void {
    this.noNewChat = null;
  }

  /** At each tick, and when something changed: opens and closes the lines, tells the servers, sends what can go. */
  step(): void {
    if (!this.listening) {
      if (this.lines.size) this.close("The extension was turned off in this chat.");
      return;
    }
    const servers = this.host.servers();
    // a server that does not answer for a while keeps its line: the worker tries it again and again
    if (servers) {
      for (const id of servers) if (!this.lines.has(id)) this.connect(id);
      for (const [id, line] of this.lines) if (!servers.includes(id)) this.drop(line, "The server was taken out of the extension's settings.");
    }
    if (!this.now) this.now = [...this.lines.values()].find((l) => l.message) ?? null;
    const now = this.now;
    if (now?.stage === "held" && this.host.stuck() && !this.opensFirst(now)) {
      this.now = null;
      now.reply(`Not sent: the chat is stopped, since its AI wrote only calls that could not be read, several times in a row. ${STUCK_TOLD}`, true);
      return this.step();
    }
    if (now?.stage === "held" && this.host.free(this.opensFirst(now))) void this.go(now);
    else if (now?.stage === "sent") this.watch(now);
    this.tell();
  }

  private tell(): void {
    for (const l of this.lines.values()) l.wait(this.stateOf(l));
    // the message is worked on while nobody looks: the page's timers alone would take minutes for it
    const pulsing = document.hidden ? this.now : null;
    if (pulsing === this.pulsing) return;
    this.pulsing?.post({ type: "pulse", on: false });
    pulsing?.post({ type: "pulse", on: true });
    this.pulsing = pulsing;
  }

  private connect(server: string): Line {
    const line: Line = new Line(
      server,
      (e) => {
        if (this.lines.get(server) === line) this.take(line, e);
      },
      () => {
        // the service worker stopped: a new one takes over, with the same message under way
        if (this.lines.get(server) !== line) return;
        this.lines.delete(server);
        if (!chrome.runtime?.id) return;
        if (this.pulsing === line) this.pulsing = null;
        const next = this.connect(server);
        next.message = line.message;
        next.stage = line.stage;
        next.opened = line.opened;
        if (this.now === line) this.now = next;
        this.step();
      },
    );
    this.lines.set(server, line);
    return line;
  }

  private take(line: Line, e: AnswerEvent): void {
    switch (e.type) {
      case "pulse":
        this.host.pulse();
        return;
      case "again":
        line.wait(this.stateOf(line), true);
        return;
      case "cancelled":
        if (line.message?.id === e.id) {
          dbg("a program no longer waits", line.stage);
          // in the chat already: its AI answers there, and nobody is told
          line.clear();
          if (this.now === line) this.now = null;
        }
        line.wait(this.stateOf(line), true);
        break;
      case "message":
        if (line.message?.id !== e.message.id) this.accept(line, e.message);
        line.wait(this.stateOf(line), true);
        break;
    }
    this.step();
    this.host.render();
  }

  private stateOf(line: Line): ChatState {
    if (this.host.running()) return "running";
    if (!line.message) return "ready";
    return line.stage === "held" || line.stage === "opening" ? line.stage : "answering";
  }

  /** The message of `line` is for a new chat that is not open yet, or in which the user wrote meanwhile. */
  private opensFirst(line: Line): boolean {
    return !!line.message?.newChat && !(line.opened && this.host.empty());
  }

  private accept(line: Line, message: ProgramMessage): void {
    line.clear();
    line.message = message;
    this.noNewChat = null;
    dbg("a program asks", message.from, message.text.length);
    if (this.inRow < this.host.most()) return;
    this.paused = message.from;
    line.reply(
      `Not sent: programs wrote ${this.inRow} messages in this chat with nothing from the user between, which is the most the user allows. Tell the user; they can press "${t("programsGoOn")}" in the tab, or write in the chat themselves.`,
      true,
    );
  }

  /** Opens the new chat for the message of `line`; false where it does not go on from there. */
  private async openFor(line: Line, m: ProgramMessage): Promise<boolean> {
    line.stage = "opening";
    // before anything is pressed: a page loaded anew on the way gets the message again only where the server knows why
    this.tell();
    this.host.render();
    const how = await this.host.newChat(m.opened === true, () => this.now?.message?.id === m.id).catch((e: unknown) => {
      problem("No new chat could be opened for a message of a program.", e);
      return "failed" as const;
    });
    // nobody waits any more, or it was turned off; a new port may have taken over the message (connect)
    const now = this.now;
    if (!now || now.message?.id !== m.id) return false;
    m.opened = false;
    if (how === "open") {
      now.opened = true;
      return true;
    }
    if (how === "held") now.stage = "held";
    else this.noChat(m.from, how);
    return false;
  }

  private noChat(from: string, why: keyof typeof NO_NEW_CHAT): void {
    problem(`No new chat was opened for ${from} (${why}): its message was not sent.`);
    this.over({ error: `Not sent: ${NO_NEW_CHAT[why].told()} Ask again without "new_chat" only if the message may go into the conversation there is.` });
    this.noNewChat = { from, why };
  }

  /** Sends the message of `line`, in a new chat where it is to be the first of one. */
  private async go(waiting: Line): Promise<void> {
    const m = waiting.message;
    if (!m) return;
    if (this.opensFirst(waiting) && !(await this.openFor(waiting, m))) {
      this.step();
      this.host.render();
      return;
    }
    const line = this.now;
    if (!line) return;
    line.stage = "sending";
    this.aliveAt = Date.now();
    const how = await this.host.send(`[${m.from}] ${m.text}`, m.newChat === true).catch((e: unknown) => {
      problem("A message of a program could not be sent.", e);
      return "failed" as const;
    });
    if (how === "sent") {
      this.inRow++;
      this.aliveAt = Date.now();
    }
    // a new port may have taken over the message meanwhile (connect)
    const now = this.now;
    if (!now || now.message?.id !== m.id) return this.step();
    if (how === "sent") now.stage = "sent";
    else if (how === "held") now.stage = "held";
    else if (how === "notEmpty") this.noChat(m.from, "failed");
    else this.over({ error: "The message could not be put into the chat or sent there: the page did not take it." });
    this.step();
    this.host.render();
  }

  private watch(line: Line): void {
    if (this.host.busy()) this.aliveAt = Date.now();
    else if (Date.now() - this.aliveAt > LOST_MS && line === this.now) this.over({ error: "The message is in the chat, but no finished answer to it was found there." });
  }

  /** The exchange a program began is over: with the reply's text, or with why there is none. */
  over(r: { text: string } | { error: string }): void {
    const line = this.now;
    if (!line || line.stage === "held") return;
    line.reply("text" in r ? r.text : r.error, "error" in r);
    this.now = null;
    this.step();
  }

  /** The user went to another conversation: a message that waits goes there, one that was sent got no answer. */
  left(): void {
    this.over({ error: "The user opened another conversation in that tab before the answer was finished." });
  }

  private drop(line: Line, why: string): void {
    this.lines.delete(line.server);
    if (this.now === line) this.now = null;
    if (this.pulsing === line) this.pulsing = null;
    line.reply(why, true);
    line.close();
  }

  close(why: string): void {
    for (const l of [...this.lines.values()]) this.drop(l, why);
  }

  /** The program whose message is under way or waits. */
  get asking(): string | null {
    return this.now?.message?.from ?? null;
  }

  /** What the status line says of it: null when there is nothing beside the exchange itself. */
  view(): FlowView | null {
    if (this.paused !== null)
      return {
        text: t("programsPaused", { name: this.paused, n: this.inRow }),
        tone: "warn",
        actions: [
          {
            label: t("programsGoOn"),
            run: () => {
              this.userDid();
              this.host.render();
            },
          },
        ],
      };
    if (this.noNewChat) {
      const { showNewChat } = this.host;
      const { from, why } = this.noNewChat;
      const close = {
        label: t("learnClose"),
        run: () => {
          this.noNewChat = null;
          this.host.render();
        },
      };
      return { text: t(NO_NEW_CHAT[why].seen, { name: from }), tone: "warn", actions: [...(showNewChat ? [{ label: t("programsShowNewChat"), run: showNewChat }] : []), close] };
    }
    if (this.now?.stage === "opening") return { text: t("programsOpening", { name: this.asking ?? "" }), tone: "busy" };
    if (this.now?.stage === "held") return { text: t("programsHeld", { name: this.asking ?? "" }), tone: "busy" };
    return this.now ? { text: t("programsAsks", { name: this.asking ?? "" }), tone: "busy" } : null;
  }
}
