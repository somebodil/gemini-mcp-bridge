// Programs on the computer that write in this chat (shared/answer.ts): a message of theirs goes into the chat as the
// user's would, once the user is not writing and the AI is not answering, and the reply goes back when it is
// finished. Only in a tab where the user said so, on the status button's panel. How a message is sent and a reply
// is found is the bridge's (bridge.ts): this has what waits, what is under way, and what the user sees of it. What
// became of a message stays here until the server has it: a server that is started again meanwhile gets it all the same.

import { ANSWER_PORT, type AnswerEvent, type AnswerRequest, type ChatState, type Outcome, type ProgramMessage, type WaitsFor } from "../shared/answer.ts";
import { t } from "../shared/i18n.ts";
import { problem } from "../shared/report.ts";
import type { NewChat } from "./new-chat.ts";
import { dbg } from "./page.ts";
import type { FlowView } from "./ui.ts";

/** Nothing of an exchange shows on the page for this long (no reply awaited, no call running): no answer will come. */
const LOST_MS = 10_000;

/** What the bridge tells of the chat, and does for a message. */
interface ChatHost {
  /** The ids of the servers that take answers; null while none is connected. */
  servers(): string[] | null;
  /** The extension works in this chat (not turned off, not learning the page). */
  active(): boolean;
  /** A message can go in now, or a new chat be opened for it: the user is not writing, no reply is awaited or written, no call runs. */
  free(newChat: boolean): boolean;
  /** A call of the chat's AI runs. */
  running(): boolean;
  /** The page is about to be loaded anew: what comes now is for the page that comes in its place. */
  leaves(): boolean;
  /** Whom the chat waits for now: the user, who writes or has to press something, or the AI, which answers. */
  waitsFor(): WaitsFor | undefined;
  /** Stopped after replies with nothing but calls that could not be read: nothing goes into this conversation till the user goes on. */
  stuck(): boolean;
  /** An exchange goes on: a reply is awaited, a call runs or waits for Run, results wait for the user. */
  busy(): boolean;
  /**
   * The message was taken, and the page shows no reply to it and does not write one; "dropped": nor does it show the
   * message; "back": it put it back into the input box; "hangs": it goes on writing, and nothing comes; "lost": it shows the
   * conversation no more, and is loaded anew once the message is over. Only where it is known how the page looks.
   */
  noAnswer(): "none" | "dropped" | "back" | "hangs" | "lost" | null;
  /** The reply is not awaited any more. */
  giveUp(): void;
  /** Opens a new chat, as long as it is `wanted`; `opened`: the page was loaded anew on the way there. */
  newChat(opened: boolean, wanted: () => boolean): Promise<NewChat>;
  /** The chat on the page has no message yet. */
  empty(): boolean;
  /**
   * Puts the message in and sends it, as long as it is `wanted`. "held": the user began to write meanwhile, or it is not
   * wanted any more; nothing went in. `first`: only as the first message of the chat, "notEmpty" where it has others.
   */
  send(text: string, first: boolean, wanted: () => boolean): Promise<ProgramSend>;
  /** Ends the exchange of the message that was sent: the AI's writing, its calls, and that their results go back. */
  stop(): Promise<Stopped>;
  /** Has the user show the page's New chat button; undefined where the page is known (gemini.google.com). */
  showNewChat?: () => void;
  /** Messages in a row at most, till the user does something in the chat. */
  most(): number;
  render(): void;
  /** Runs what waits for time to pass: the page's own timers are slowed down now. */
  pulse(): void;
}

/**
 * How a send went; an object where the page's input box cut the message (the characters it takes, and those there were,
 * with what went in front), or where the page asks the user something and does not go on (`anew`: it is loaded anew).
 */
export type ProgramSend = "sent" | "held" | "failed" | "notEmpty" | { takes: number; of: number } | { asks: string; anew: boolean };

/** How an exchange was ended: the reply as far as it was written, or all of it (`whole`) where it was finished just then. */
export interface Stopped {
  text: string | null;
  whole?: boolean;
  /** What the program has to know of it. */
  note?: string;
}

/** What a program can do about a chat that is stopped (ChatHost.stuck). */
export const STUCK_TOLD = `Tell the user: they can press "${t("stuckContinue")}" in the tab, or write in the chat themselves. A question with "new_chat" can be asked at once.`;

/** "over": it is known what became of it, and the server is yet to say that it has that. */
type Stage = "held" | "opening" | "sending" | "sent" | "over";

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
  /** The program asked to stop the message. */
  stopping = false;
  /** What became of it, in the stage "over". */
  private outcome: Outcome | null = null;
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
  wait(state: ChatState, waitsFor?: WaitsFor, anew = false): void {
    const workingOn = this.message?.id;
    const key = [state, workingOn, waitsFor, this.stopping].join(" ");
    if (!anew && key === this.told) return;
    this.told = key;
    this.post({ type: "state", state, title: document.title, ...(workingOn ? { workingOn } : {}), ...(waitsFor ? { waitsFor } : {}), ...(workingOn && this.stopping ? { stopping: true } : {}) });
  }

  /** What became of the message: kept, and given again until the server has it. */
  reply(o: Outcome): void {
    if (!this.message) return;
    this.outcome = o;
    this.stage = "over";
    this.give();
  }

  give(): void {
    if (this.message && this.outcome) this.post({ type: "reply", id: this.message.id, ...this.outcome });
  }

  /** Goes on with what `line`, whose port is gone, had. */
  takeOver(line: Line): void {
    this.message = line.message;
    this.stage = line.stage;
    this.opened = line.opened;
    this.stopping = line.stopping;
    this.outcome = line.outcome;
    this.give();
  }

  /** No message is under way here any more. */
  clear(): void {
    this.message = null;
    this.stage = "held";
    this.opened = false;
    this.stopping = false;
    this.outcome = null;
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
    if (!this.now) this.now = [...this.lines.values()].find((l) => l.message && l.stage !== "over") ?? null;
    const now = this.now;
    if (now?.stage === "held" && this.host.stuck() && !this.opensFirst(now)) {
      this.now = null;
      now.reply({ text: `Not sent: the chat is stopped, since its AI wrote only calls that could not be read, several times in a row. ${STUCK_TOLD}`, isError: true });
      return this.step();
    }
    if (now?.stage === "held" && this.host.free(this.opensFirst(now))) void this.go(now);
    else if (now?.stage === "sent" && !now.stopping) this.watch(now);
    this.tell();
  }

  private tell(): void {
    for (const l of this.lines.values()) this.wait(l);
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
        next.takeOver(line);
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
        this.wait(line, true);
        return;
      case "cancelled":
        if (line.message?.id === e.id) {
          dbg("a program no longer waits", line.stage);
          // in the chat already: its AI answers there, and nobody is told
          line.clear();
          if (this.now === line) this.now = null;
        }
        this.wait(line, true);
        break;
      case "message":
        if (line.message?.id !== e.message.id) this.accept(line, e.message);
        this.wait(line, true);
        break;
      case "stop":
        if (line.message?.id === e.id) this.halt(line);
        this.wait(line, true);
        break;
      case "replied":
        if (line.message?.id !== e.id || line.stage !== "over") return;
        if (!e.ok) return line.give();
        line.clear();
        this.wait(line, true);
        break;
    }
    this.step();
    this.host.render();
  }

  private wait(line: Line, anew = false): void {
    const state = this.stateOf(line);
    // whom the chat waits for is said of the message only
    const mine = line.message !== null && state !== "opening" && line.stage !== "over" && line.stage !== "opening" && line.stage !== "sending";
    // it goes in at the next step, and waits for nobody
    const goes = line.stage === "held" && this.host.free(this.opensFirst(line));
    // one that waits behind another server's message waits for the AI's answer to that
    line.wait(state, !mine ? undefined : this.now && this.now !== line ? "ai" : goes ? undefined : this.host.waitsFor(), anew);
  }

  private stateOf(line: Line): ChatState {
    // the server then keeps a message that is not in the chat for the page that comes
    if (this.host.leaves() && (!line.message || line.stage === "held")) return "opening";
    if (this.host.running()) return "running";
    if (!line.message) return "ready";
    return line.stage === "held" || line.stage === "opening" ? line.stage : "answering";
  }

  /** The program asked to stop the message of `line`: the way to the chat ends by itself (go), and what is in the chat is stopped there. */
  private halt(line: Line): void {
    if (line.stopping || line.stage === "over") return;
    dbg("a program stops its message", line.stage);
    line.stopping = true;
    if (line.stage === "held") this.notSent(line);
    else if (line.stage === "sent") void this.end(line);
  }

  /** The message of `line` was stopped before it went in. */
  private notSent(line: Line): void {
    line.reply({ text: "", isError: false, stopped: { inChat: false } });
    if (this.now === line) this.now = null;
  }

  /** Ends the exchange of the message of `line`, which is in the chat. */
  private async end(line: Line): Promise<void> {
    const id = line.message?.id;
    const r = await this.host.stop().catch((e: unknown): Stopped => {
      problem("The message of a program could not be stopped.", e);
      return { text: null, note: "The extension failed while it stopped it: its AI may go on writing there." };
    });
    // a new port may have taken over the message meanwhile (connect); it may be over already
    const now = this.now;
    if (now && now.message?.id === id && now.stage === "sent")
      this.over(r.whole && r.text !== null ? { text: r.text } : { text: r.text ?? "", stopped: { inChat: true, ...(r.note ? { note: r.note } : {}) } });
    this.step();
    this.host.render();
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
    line.reply({
      text: `Not sent: programs wrote ${this.inRow} messages in this chat with nothing from the user between, which is the most the user allows. Tell the user; they can press "${t("programsGoOn")}" in the tab, or write in the chat themselves.`,
      isError: true,
    });
  }

  /** The message `id` is still to go into the chat. */
  private wanted(id: string): boolean {
    return this.now?.message?.id === id && !this.now.stopping;
  }

  /** Opens the new chat for the message of `line`; false where it does not go on from there. */
  private async openFor(line: Line, m: ProgramMessage): Promise<boolean> {
    line.stage = "opening";
    // before anything is pressed: a page loaded anew on the way gets the message again only where the server knows why
    this.tell();
    this.host.render();
    const how = await this.host.newChat(m.opened === true, () => this.wanted(m.id)).catch((e: unknown) => {
      problem("No new chat could be opened for a message of a program.", e);
      return "failed" as const;
    });
    // nobody waits any more, or it was turned off; a new port may have taken over the message (connect)
    const now = this.now;
    if (!now || now.message?.id !== m.id) return false;
    m.opened = false;
    if (now.stopping) {
      this.notSent(now);
      return false;
    }
    if (how === "open") {
      now.opened = true;
      return true;
    }
    if (how === "held") now.stage = "held";
    else if (how === "offline") {
      problem(`No new chat was opened for ${m.from}: the page's site cannot be reached.`);
      this.over({ error: "Not sent: no new chat could be opened, since the page's site cannot be reached. The network may be down. Send it again in a while." });
    }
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
    const how = await this.host.send(`[${m.from}] ${m.text}`, m.newChat === true, () => this.wanted(m.id)).catch((e: unknown) => {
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
    if (how === "sent") {
      now.stage = "sent";
      if (now.stopping) return this.end(now);
    } else if (now.stopping) this.notSent(now);
    else if (how === "held") now.stage = "held";
    else if (how === "notEmpty") this.noChat(m.from, "failed");
    else if (typeof how === "object" && "asks" in how)
      this.over({ error: `Not sent: the page asks the user something, and takes no message till they have answered: "${how.asks.slice(0, 300)}". ${how.anew ? "The question was answered and did not go away, so the page is loaded anew now. Signed out, its conversation is gone with that. Send the message again in some seconds, with all that AI needs to know." : "Tell the user to answer it in that tab, and send the message again then."}` });
    else if (typeof how === "object")
      this.over({
        error: `Not sent: the message is too long for the chat's input box, which takes about ${how.takes.toLocaleString("en-US")} characters at once; with what the extension puts in front of it, it has ${how.of.toLocaleString("en-US")}. Nothing went into the chat. Make it shorter, send it in parts, or have that AI read a file with its tools.`,
      });
    else this.over({ error: "The message could not be put into the chat or sent there: the page did not take it. The network may be down. Nothing was sent; send it again in a while." });
    this.step();
    this.host.render();
  }

  private watch(line: Line): void {
    const none = this.host.noAnswer();
    if (none === "lost") {
      this.host.giveUp();
      this.over({ error: "The page lost the conversation, as Gemini does when the network breaks off right after a message, and is loaded anew. Signed out, its conversation is gone with that. Send the message again, with all that AI needs to know." });
    } else if (none === "hangs") {
      problem("Gemini's page goes on writing and shows nothing new: it is stopped.");
      void this.host.stop().then(({ note }) => {
        if (line === this.now) this.over({ error: `The page stood still in the middle of the answer, as Gemini does when the network broke off or the computer slept, and was stopped.${note ? ` ${note}` : ""} Send the message again.` });
      });
    } else if (none) {
      problem(`Gemini ${none === "back" ? "gave a message of a program back" : "gave no answer to a message of a program"}: it is not writing, and the page shows no reply.`);
      this.host.giveUp();
      if (none === "back") return this.over({ error: "The page did not send the message: it put it back into its input box, as Gemini does when the network fails. The box is empty again. Send it again, in a moment." });
      this.over({ error: `${none === "dropped" ? "The page took the message and dropped it: it shows neither the message nor an answer. This conversation takes no more messages" : "The message is in the chat, but its AI gave no answer: the page is not writing, and shows no reply. Send it again; where that gets no answer either, this conversation takes no more messages"} (so it is with Gemini, signed out, after an answer was stopped while it was being written). Send it with "new_chat": true then, and with all that AI needs to know.` });
    } else if (this.host.busy()) this.aliveAt = Date.now();
    else if (Date.now() - this.aliveAt > LOST_MS && line === this.now) this.over({ error: "The message is in the chat, but no finished answer to it was found there." });
  }

  /** The exchange a program began is over: with the reply's text, or with why there is none. */
  over(r: Pick<Outcome, "text" | "stopped"> | { error: string }): void {
    const line = this.now;
    if (!line || line.stage === "held") return;
    line.reply("text" in r ? { ...r, isError: false } : { text: r.error, isError: true });
    this.now = null;
    this.step();
  }

  /** The page's AI gave its answer up, and the page says so: what was written before that is no whole answer. */
  gaveUp(said: string, text: string): void {
    const why = `The page says: "${said.slice(0, 200)}" So it is with Gemini where the network was gone for a while.`;
    if (text.trim()) this.over({ text, stopped: { inChat: true, note: `Its AI broke off in the middle of the answer. ${why} Send the message again for a whole one.` } });
    else this.over({ error: `The message is in the chat, but its AI gave no answer. ${why} Send the message again.` });
  }

  /** The user went to another conversation: a message that waits goes there, one that was sent got no answer. */
  left(): void {
    this.over({ error: "The user opened another conversation in that tab before the answer was finished." });
  }

  private drop(line: Line, why: string): void {
    this.lines.delete(line.server);
    if (this.now === line) this.now = null;
    if (this.pulsing === line) this.pulsing = null;
    if (line.stage !== "over") line.reply({ text: why, isError: true });
    line.close();
  }

  close(why: string): void {
    for (const l of [...this.lines.values()]) this.drop(l, why);
  }

  /** A program's message is in the chat, and its answer is waited for. */
  get answering(): boolean {
    return this.now?.stage === "sent";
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
