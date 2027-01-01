// The bridge on a chat page, whatever the site (the Page says how to find things on it). It
//  1. puts the tool instructions in front of the first message the user sends in a conversation,
//  2. waits until the reply to that message is finished, reads the tool calls in it and runs them (asking
//     first unless the tool may run by itself),
//  3. sends the results back as the next message, and goes on until the reply has no call.
// Where the user lets programs on the computer write (programs.ts), their messages go the same way, and the last reply
// goes back to them.

import { DEFAULT_SETTINGS, type BridgeState, type CallReply, type ExposedTool, type Request, type ToolId } from "../shared/config.ts";
import { t } from "../shared/i18n.ts";
import {
  buildInstructions,
  buildToolsUpdate,
  formatResults,
  GO_ON,
  isAiError,
  looksLikeCall,
  RESULT_CHARS,
  schemaErrors,
  toolsHash,
  type Outcome,
  type ParsedCall,
} from "../shared/protocol.ts";
import { failed, problem, problemOnce } from "../shared/report.ts";
import { noSuchTool } from "../shared/tools.ts";
import { MAX_UNREADABLE_REPLIES, runSteps, Unreadable, unreadable, type Step } from "./calls.ts";
import { layoutChange, letters, loadLayout, saveLayout, type Layout, type Role } from "./layout.ts";
import { checkLayout, Learner, outlineItems, withPicked, type RoleResult } from "./learn.ts";
import { Overlay } from "./overlay.ts";
import type { NewChat } from "./new-chat.ts";
import { Picker } from "./picker.ts";
import { callOverPort, notRun } from "./port.ts";
import { dbg, deepTarget, editableOf, fromOurs, inputAreaRects, pageStructure, plainEnter, short, siteReached, sleep, wakeSleeps, type Finished, type Page } from "./page.ts";
import { Programs, STUCK_TOLD, type ProgramSend, type Stopped } from "./programs.ts";
import { measure, perfRunning, startPerf, stopPerf, timed } from "./perf.ts";
import { installPageStyle, pageIsDark, Pill, removePageStyle, setTheme, type FlowView, type LearnBox, type Notice, type Row } from "./ui.ts";

/** What went in front of the user's message. */
type Along = "instructions" | "update" | "results";

/** Where the exchange that went out last stands, for the status line. */
type Flow =
  | { stage: "sent"; at: number; with: Along[]; wroteAt: number }
  | { stage: "asking" | "running"; at: number; tool: string; i: number; n: number }
  | { stage: "sending" | "done" | "stopped"; at: number };

/** After the address changed, the conversation is looked at again this long: a page may draw the other one later. */
const NAV_RECHECK_MS = 4000;
/** Where the switch of the conversation `chat` (a chatKey) is kept while it is off. */
const offKey = (chat: string) => `gmb-off:${chat}`;
/**
 * No reply seen this long after sending, the page not writing: the status line says so and what can be done.
 * Long, since an answer may take minutes to start (a model that thinks first) on a page that shows no sign of it.
 */
const STUCK_MS = 3 * 60_000;
/** The same this long after the page stopped writing. */
const STUCK_AFTER_WRITING_MS = 30_000;
/** The same where the page does not even show the message any more. */
const DROPPED_MS = 8_000;
/** What was sent and is in the input box this long after was given back by the page. */
const GIVEN_BACK_MS = 1000;
/**
 * A conversation that is this long since its instructions gets them again: Gemini reads only the last part of a long
 * one (signed out, it no longer knew its tools after some 30,000 to 130,000 characters), and then says that it has none.
 */
const REMEMBERS_CHARS = 25_000;
/** Not where the message would be longer than this with them: Gemini's input box, signed out, cuts at 32,000. */
const BOX_CHARS = 30_000;
/** "Done" and "Stopped" stay this long in the status line. */
const FLOW_SHOWN_MS = 6000;
const TICK_MS = 400;
const STATE_MAX_AGE_MS = 30_000;
/** A held send waits at most this long for a fresh tool list, then goes with the one it has. */
const FRESH_WAIT_MS = 1500;
/** The user pressed a key or the mouse on the page this short ago: they are about to write, and no program's message goes in. */
const USER_AT_WORK_MS = 3000;
/** The page's editor has seen that its box was emptied after this long. */
const EMPTIED_MS = 250;
/** Where programs may write and no server that takes answers is known, the servers are asked again this often. */
const SERVERS_AGAIN_MS = 30_000;

/** A message of a program is stopped: the page's stop button is pressed again this often while the page writes on ... */
const STOP_AGAIN_MS = 1500;
/** ... it is stopped once the page did not write for this long (a page may show only a while after the send that it writes) ... */
const STOPPED_MS = 700;
const NOT_BEGUN_MS = 3000;
/** ... and given up after this. */
const STOP_TRY_MS = 15_000;
/** A page that hangs is loaded anew this long after: the program has been told by then. */
const RELOAD_AFTER_MS = 2000;
/** So long the network is waited for before it. */
const RELOAD_WAIT_MS = 60_000;

/** What the user does on a page before they write. */
const USER_EVENTS = ["keydown", "pointerdown", "paste", "drop"] as const;

/** Starts the bridge on the page; returns the function that stops it. */
export function startBridge(page: Page): () => void {
  let state: BridgeState | null = null;
  let stateAt = 0;
  let stopped = false;
  let notice: Notice | null = null;
  let userStopped = false;
  /** A program's message is being stopped: what still comes of its exchange goes nowhere, but for the `text` of a reply finished just then. */
  let halting: { text: string | null } | null = null;
  /** The user sent a message of their own since the program's last one: the conversation goes on with theirs. */
  let userJoined = false;
  /** The results put into the input box for the user to send. */
  let boxed = "";
  /** What was sent last for a program (without spaces) and when: the page may put it into the box again. */
  let ours: { print: string; at: number } | null = null;
  /** The last message that went out was all the extension's (a program's, results). */
  let lastOurs = false;
  /** The AI was told to go on after an error of its own (GO_ON), since the user's or a program's last message. */
  let wentOn = false;
  /** True while a send of the user is held back to add text in front of it. */
  let holding = false;
  /** A new chat is being opened for a program's message: that the address changes and the messages go is the extension's own doing. */
  let opening = false;
  /** The page is about to be loaded anew (loadAnew): nothing goes into it any more. */
  let leaves = false;
  /** The extension's send of the user's message did not go: the next one is left to the page as it is. */
  let passNext = false;
  /** The address changed and the conversation looked the same: looked at again until `until`. */
  let navCheck: { from: string; until: number } | null = null;
  /** The calls being handled; aborted when the user leaves the chat or turns it off. */
  let run: AbortController | null = null;
  /** Results that wait because the user is writing; they go in front of the user's next message. */
  let pendingResults: string | null = null;
  /** Replies in a row with nothing but calls that could not be read. */
  const unread = new Unreadable();
  let lastAddress = page.address();
  /** Hash of the instructions this tab last sent. */
  let lastGiven: string | undefined;
  /** What the extension learned about this site (pages other than gemini.google.com). */
  let layout: Layout | null = null;
  /** While the user teaches the page: the extension only watches. */
  let learner: Learner | null = null;
  /** What it learned, shown until the user closes it (with why the last pick did not work, if it did not). */
  let results: { roles: RoleResult[]; saved: boolean; message?: string } | null = null;
  /** While the user picks a part on the page by hand. */
  let picker: Picker | null = null;
  let picking: { role: Role; current: string } | null = null;
  const overlay = new Overlay();
  let flow: Flow | null = null;
  let lastFlowText = "";
  /** When the status line's "Copy page structure" last copied (it says so for a moment), and whether it could. */
  let copiedAt = 0;
  let copiedOk = false;
  /** The exchange whose stall the console was told of. */
  let stuckSaid: Flow | null = null;
  /** When the user last did something on the page, and when a tick last ran. */
  let userAt = 0;
  let tickedAt = 0;
  /** The error of each server the console was told of last. */
  const serverErrors = new Map<string, string>();

  const pill = new Pill({
    generic: page.kind === "generic",
    onToggleChat: (on) => {
      setChatOn(on);
      if (!on) {
        // off means off: a run in progress stops, waiting results are dropped
        run?.abort();
        pendingResults = null;
        notice = null;
        flow = null;
        unread.reset();
      }
      render();
    },
    onRefresh: () => void refreshState(true),
    onSettings: () => void send({ type: "openOptions" }),
    onTurnOff: () => void send({ type: "turnOff" }),
    onCopyStructure: () => copy(pageStructure()),
    onLearnStart: () => startLearning(),
    onLearnStop: () => stopLearning(),
    onLearnCancel: () => {
      learner?.cancel();
      learner = null;
      render();
    },
    onShowLearned: () => showLearned(),
    onCloseResults: () => {
      results = null;
      overlay.hide();
      render();
    },
    onPick: (role) => startPicking(role),
    onPickCancel: () => stopPicking(),
    onPrograms: (on) => void letPrograms(on),
  });

  /** The servers known to take answers: one that is stopped for a while still counts. */
  const answering = new Set<string>();
  const programs = new Programs({
    servers: () => state?.servers.filter((s) => s.status !== "off" && (s.answers || answering.has(s.id))).map((s) => s.id) ?? null,
    // the switch is that of a conversation, and on the way to a new one it says nothing
    active: () => (opening ? !stopped && !!state?.enabled : active() && canOpen()),
    free: (newChat) =>
      // results that wait for the user's next message belong to this conversation; the errors of calls that could not
      // be read are no loss
      !(newChat && pendingResults !== null && !stuck()) &&
      !leaves && !learner && !picker && !holding && !run && page.progress() === null && !page.writing() && notice?.kind !== "inBox" && page.inputArea().length > 0 && !userWrites(),
    running: () => run !== null,
    leaves: () => leaves,
    waitsFor: () => {
      if (run) return flow?.stage === "asking" ? "user" : undefined;
      if (pendingResults !== null || notice?.kind === "inBox") return "user";
      // what the program's own message waits for is its answer
      if (programs.answering) return undefined;
      if (page.progress() !== null || page.writing()) return "ai";
      // else the page is not ready for a moment (its input box is drawn anew after a new chat)
      return userWrites() || learner || picker ? "user" : undefined;
    },
    stuck,
    busy: () => run !== null || holding || page.progress() !== null || page.writing() || pendingResults !== null || notice?.kind === "inBox",
    noAnswer: () => (page.kind === "gemini" && !run && !holding ? noAnswer() : null),
    giveUp: () => {
      page.unexpect();
      if (givenBack()) page.clear();
    },
    newChat: (opened, wanted) => openNewChat(opened, wanted),
    empty: () => page.empty(),
    send: (text, first, wanted) => sendForProgram(text, first, wanted),
    stop: () => stopForProgram(),
    showNewChat: page.kind === "generic" ? () => startPicking("newChat") : undefined,
    most: () => state?.behavior.maxProgramMessages ?? DEFAULT_SETTINGS.maxProgramMessages,
    render: () => render(),
    pulse: () => {
      wakeSleeps();
      if (Date.now() - tickedAt >= TICK_MS) tick();
    },
  });

  /** Stopped after replies with nothing but calls that could not be read, till the user goes on. */
  function stuck(): boolean {
    return notice?.kind === "stuck";
  }

  /** The notice of results that wait goes with them. */
  function resultsWent(): void {
    pendingResults = null;
    if (notice?.kind === "results" || stuck()) notice = null;
  }

  /** The user has something in the input box, or did something on the page a moment ago: they may be about to write. */
  function userWrites(): boolean {
    return page.editorText() !== "" || Date.now() - userAt <= USER_AT_WORK_MS;
  }

  /**
   * The page put into the box again what was sent for a program, as Gemini does where the
   * network failed, also when a second try went through: it is not the user's writing.
   */
  function givenBack(): boolean {
    return ours !== null && !holding && Date.now() - userAt > USER_AT_WORK_MS && Date.now() - ours.at > GIVEN_BACK_MS && !page.writing() && letters(page.editorText()) === ours.print;
  }

  /** The reply is known to be one on this page: gemini.google.com, or a page that was learned. */
  function canOpen(): boolean {
    return page.kind !== "generic" || !!layout?.reply;
  }

  async function letPrograms(on: boolean): Promise<void> {
    if (on && !canOpen()) return;
    const ok = await send<boolean>({ type: "programs", on });
    programs.let(on && ok === true);
  }

  // -------------------------------------------------------------------------------------------------------
  // The extension's own life: after an update or a reload of the extension, this script is cut off and stops

  function alive(): boolean {
    if (stopped) return false;
    if (chrome.runtime?.id) return true;
    problem("The extension was reloaded or updated: the bridge stopped in this tab. Reload the page to start it again.");
    stop();
    return false;
  }

  async function send<T>(msg: Request): Promise<T | undefined> {
    if (!alive()) return undefined;
    try {
      return await chrome.runtime.sendMessage<Request, T>(msg);
    } catch (e) {
      if (alive()) problem(`The extension's service worker did not answer (${msg.type}).`, e);
      return undefined;
    }
  }

  async function refreshState(force = false): Promise<void> {
    const s = await send<BridgeState & { error?: string }>({ type: "getState", refresh: force });
    if (s?.error) problem("The extension could not list the tools of the MCP servers.", s.error);
    else if (s) {
      state = s;
      stateAt = Date.now();
      for (const x of s.servers) if (x.answers) answering.add(x.id);
      dbg(force ? "state listed anew" : "state", s.tools.length);
      syncPerf();
      tellServerErrors(s);
    }
    render();
  }

  /** A server that cannot be reached, or lists no tools: in the console when its error is new. */
  function tellServerErrors(s: BridgeState): void {
    for (const server of s.servers) {
      const error = server.status === "error" ? (server.error ?? "error") : "";
      if (error && serverErrors.get(server.id) !== error) problem(`MCP server "${server.name}" (${server.url}): ${error}`);
      serverErrors.set(server.id, error);
    }
  }

  /** The performance log runs while the settings say so. */
  function syncPerf(): void {
    const want = !!state?.perfLog && !stopped;
    if (want && !perfRunning()) startPerf(sendPerf, `extension ${chrome.runtime.getManifest().version}, ${page.kind === "generic" ? "generic mode" : "gemini.google.com"}`);
    else if (!want && perfRunning()) stopPerf();
  }

  /** Not through send(): the last lines go out after stop(), and an extension that is gone just loses them. */
  function sendPerf(lines: string[]): void {
    try {
      void chrome.runtime.sendMessage<Request>({ type: "perf", lines }).catch((e: unknown) => problemOnce("Lines of the performance log were lost: the service worker did not take them.", e));
    } catch {
      // the extension was reloaded (alive() says so)
    }
  }

  /** A tool list no older than half a minute, waiting at most `maxWait` for it (a hung server must not hold the page). */
  async function freshState(maxWait = Infinity): Promise<void> {
    if (Date.now() - stateAt <= STATE_MAX_AGE_MS) return;
    await Promise.race([refreshState(), new Promise((r) => setTimeout(r, maxWait))]);
  }

  /** One call to the service worker (port.ts); not from a script the extension left behind. */
  function callTool(tool: string, args: Record<string, unknown>, approved: ToolId | undefined, signal: AbortSignal): Promise<CallReply> {
    if (!signal.aborted && !alive()) return Promise.resolve(notRun("The browser extension was reloaded, so the call did not run. Tell the user to reload this page; then call again."));
    return callOverPort(tool, args, approved, signal);
  }

  async function copy(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // the page does not allow the clipboard: the old way
      const area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;left:-9999px;top:0";
      document.documentElement.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      if (!ok) problem("Could not copy to the clipboard.", e);
      return ok;
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Per-conversation memory

  function chatOn(): boolean {
    return sessionStorage.getItem(offKey(page.chatKey())) !== "1";
  }

  function setChatOn(on: boolean): void {
    if (on) sessionStorage.removeItem(offKey(page.chatKey()));
    else sessionStorage.setItem(offKey(page.chatKey()), "1");
  }

  function active(): boolean {
    return !stopped && !!state?.enabled && chatOn();
  }

  const GIVEN_KEY = "given";

  /** The conversations that have the instructions: the hash of the tools they were given, and when. */
  async function loadGiven(): Promise<Record<string, [string, number]>> {
    return ((await chrome.storage.local.get(GIVEN_KEY))[GIVEN_KEY] ?? {}) as Record<string, [string, number]>;
  }

  async function givenHash(): Promise<string | null> {
    const key = page.givenKey();
    const onPage = page.instructionsOnPage();
    // the end of the last message sent still shown: the same conversation, its first turns dropped (a virtual list)
    const goesOn = !onPage && page.addressShared && page.sameConversation(lastAddress);
    if (key) {
      const all = await loadGiven();
      if (all[key] && (onPage || goesOn || !page.addressShared)) return all[key][0];
    }
    if (goesOn && lastGiven) return lastGiven;
    if (!onPage) return null;
    // a new chat whose address was not known when its first message went out: those were the last instructions
    // this tab sent
    if (page.addressShared && lastGiven) return lastGiven;
    // instructions given elsewhere (another computer, before a reinstall): the hash is unknown
    return "?";
  }

  async function saveGiven(key: string, hash: string): Promise<void> {
    const all = await loadGiven();
    all[key] = [hash, Date.now()];
    const entries = Object.entries(all)
      .sort((a, b) => b[1][1] - a[1][1])
      .slice(0, 500);
    await chrome.storage.local.set({ [GIVEN_KEY]: Object.fromEntries(entries) });
  }

  // -------------------------------------------------------------------------------------------------------
  // 1. Text in front of the user's message: the instructions, and results that waited

  function onUserSend(e: Event): void {
    // a script of the page can dispatch events too (and the extension's own send is a script click): only the
    // user's own count
    if (!e.isTrusted || !alive()) return;
    // the test message of the learning goes as the user sent it
    if (learner) return;
    if (holding) {
      // pressed again while the first send is held: one send is enough
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    dbg("user send", e.type, { active: active(), tools: state?.tools.length });
    if (!active()) return;
    userStopped = lastOurs = wentOn = false;
    // the results put into the box go on with what was asked before
    if (notice?.kind === "inBox") notice = null;
    else userJoined = true;
    unread.reset();
    programs.userDid();
    if (passNext || (!pendingResults && (!state || state.tools.length === 0))) {
      // after a send of the extension's that did not go, the text is in the box as it was to go: the page sends it
      passNext = false;
      page.expect(page.editorText());
      return;
    }
    // what goes in front is decided asynchronously, so the send is held back and repeated
    e.preventDefault();
    e.stopImmediatePropagation();
    holding = true;
    void (async () => {
      let given: string | undefined;
      let along: Along[] = [];
      try {
        const front = await textInFront(page.editorText());
        given = front.given;
        along = front.along;
        if (front.parts.length) {
          if (!(await putInFront(front))) {
            given = undefined;
            along = [];
          }
          render();
        }
        page.expect(page.editorText(), given);
      } catch (err) {
        // the user's message goes out in any case, as they wrote it
        problem("Could not put the instructions or the results in front of the message; it goes out as the user wrote it.", err);
      }
      // still holding until the message is out: an Enter meanwhile would add the text a second time
      try {
        if (await page.submit()) {
          lastGiven = given ?? lastGiven;
          flow = { stage: "sent", at: Date.now(), with: along, wroteAt: 0 };
        } else if (alive()) {
          page.unexpect();
          // not again: what went in front is in the box already, and the user's next send goes as the page does it
          passNext = true;
          notice = { kind: "sendFailed", text: t("userSendFailed") };
          problem("The message did not go out: the page's send button or key did not take it. It is still in the input box.");
        }
      } finally {
        holding = false;
        render();
      }
    })();
  }

  /** What goes in front of the user's message, and why: the instructions or what changed in them, results that waited. */
  interface Front {
    parts: string[];
    along: Along[];
    /** The hash of the tools the instructions (or their update) tell of. */
    given?: string;
    results: string | null;
  }

  /** What goes in front of `text`, the message that is to go out. */
  async function textInFront(text: string): Promise<Front> {
    await freshState(FRESH_WAIT_MS);
    const front: Front = { parts: [], along: [], results: null };
    const cur = state;
    if (cur && cur.enabled && cur.tools.length) {
      // what the servers say about themselves goes along: the computer, and with local-mcp-bridge-server the AI's
      // own folder and its instruction files as they are now
      const notes = cur.notes;
      const hash = toolsHash(cur.tools, notes);
      const had = await givenHash();
      const all = buildInstructions(cur.tools, notes, cur.behavior.maxResultChars);
      const forgotten = had !== null && (page.sinceInstructions?.() ?? 0) + text.length > REMEMBERS_CHARS && all.length + text.length + (pendingResults?.length ?? 0) < BOX_CHARS;
      if (had === null || forgotten) {
        front.parts.push(all);
        front.along.push("instructions");
        front.given = hash;
      } else if (had !== hash) {
        front.parts.push(buildToolsUpdate(cur.tools, notes));
        front.along.push("update");
        front.given = hash;
      }
    }
    // the results that wait now (they may have come while the lines above waited)
    front.results = pendingResults;
    if (front.results) {
      front.along.push("results");
      front.parts.push(front.results);
    }
    return front;
  }

  /** Puts `front` at the start of the input box; false, with a notice, when the page's editor did not take it. */
  async function putInFront(front: Front): Promise<boolean> {
    await page.insertAtStart(`${front.parts.join("\n\n")}\n\n`);
    // an editor may turn the text down (or take it a moment later): then nothing went along, and results wait on
    const inBox = () => letters(page.editorText()).includes(letters(front.parts[0]).slice(0, 40));
    if (!inBox()) await sleep(200);
    if (!inBox()) {
      problem(`The ${front.along.join(" and ")} did not go into the input box: the page's editor did not take the text. The message goes out as the user wrote it.`);
      notice = { kind: "sendFailed", text: t("notInBox") };
      return false;
    }
    if (front.results) resultsWent();
    return true;
  }

  function onKeyDown(e: KeyboardEvent): void {
    // while picking, keys belong to the picker
    if (picker) return;
    if (!plainEnter(e) || !e.isTrusted || fromOurs(e)) return;
    // Enter picks from a list the box opened (a mention, a command): that is not a send
    const ed = editableOf(deepTarget(e));
    if (ed && (ed.getAttribute("aria-expanded") === "true" || ed.getAttribute("aria-activedescendant"))) return;
    if (page.isSendKey(e)) onUserSend(e);
  }

  function onClick(e: MouseEvent): void {
    if (!e.isTrusted || picker || fromOurs(e)) return;
    if (page.isStopClick(e)) {
      page.noteStop();
      userStopped = true;
      if (flow) flow = { stage: "stopped", at: Date.now() };
      programs.over({ error: "The user stopped the answer." });
      return;
    }
    if (page.isSendClick(e)) onUserSend(e);
  }

  // -------------------------------------------------------------------------------------------------------
  // 2. Watching the replies

  function tick(): void {
    if (!alive()) return;
    tickedAt = Date.now();
    // on the way to a new chat, openNewChat() looks after it
    if (opening) navCheck = null;
    else if (page.address() !== lastAddress) onNavigate(lastAddress);
    else if (navCheck) {
      if (Date.now() > navCheck.until) navCheck = null;
      else if (!page.sameConversation(navCheck.from)) {
        dbg("another conversation after all");
        navCheck = null;
        leaveConversation();
      }
    }
    measure("tick.theme", () => setTheme(pageIsDark()));
    const finished = measure("tick.page", () => page.tick(active() && !learner && !opening, run !== null));
    if (flow?.stage === "sent" && page.progress()?.writing) flow.wroteAt = Date.now();
    // while its answer is awaited, noAnswer() tells of it
    if (page.progress() === null && givenBack()) page.clear();
    if (programs.open && !programs.answering && !leaves && !opening && !holding && page.viewLost?.() && !userWrites()) {
      problem("Gemini's page could not load its conversation: it is loaded anew.");
      loadAnew();
    }
    if (programs.open && !answering.size && Date.now() - stateAt > SERVERS_AGAIN_MS) void refreshState();
    // after a reply was taken, what it leads to is known only below
    if (!finished) programs.step();
    if (flowText() !== lastFlowText) render();
    if (!finished) return;
    // the answer came: the instructions reached this conversation
    const key = page.givenKey();
    if (finished.given && key) void saveGiven(key, finished.given).catch(failed("Could not keep that this conversation has the instructions."));
    void handleReply(finished).catch(failed("Handling the reply failed."));
  }

  function onNavigate(from: string): void {
    lastAddress = page.address();
    const was = page.chatKey(from);
    if (page.sameConversation(from)) {
      // a new chat got its address: its switch goes along
      if (sessionStorage.getItem(offKey(was)) === "1") sessionStorage.setItem(offKey(page.chatKey()), "1");
      sessionStorage.removeItem(offKey(was));
      // a page may change the address first and draw the other conversation a moment later
      if (page.addressShared) navCheck = { from, until: Date.now() + NAV_RECHECK_MS };
    } else if (sendingOurs() && page.addressTakenBack?.(from)) {
      // Gemini, where a message fails for want of a network: the conversation stays on the page, and the send goes on
      sessionStorage.removeItem(offKey(page.chatKey()));
    } else leaveConversation();
    render();
  }

  /** A program's message is on its way out, or went out and has no answer yet, and the user does nothing on the page. */
  function sendingOurs(): boolean {
    return programs.asking !== null && (holding || (flow?.stage === "sent" && !page.progress()?.replySeen)) && Date.now() - userAt > USER_AT_WORK_MS;
  }

  /** Another conversation: nothing of this one goes there. */
  function leaveConversation(): void {
    forgetConversation();
    programs.left();
    render();
  }

  function forgetConversation(): void {
    run?.abort();
    notice = null;
    pendingResults = null;
    passNext = false;
    flow = null;
    unread.reset();
    page.otherConversation();
    sessionStorage.removeItem(offKey("new"));
  }

  // -------------------------------------------------------------------------------------------------------
  // 3. Running the calls and sending the results

  async function handleReply(f: Finished): Promise<void> {
    if (halting) {
      halting.text = f.text();
      return;
    }
    if (!active() || userStopped) {
      if (flow?.stage !== "stopped") flow = null;
      programs.over({ error: "The user stopped the answer." });
      render();
      return;
    }
    const items = f.items();
    dbg(
      "calls",
      items.map((it) => it.calls.map((c) => c.tool)),
      items.map((it) => it.problems),
    );
    unread.reply(
      items.flatMap((it) => it.problems.map((p) => p.wrong)),
      items.reduce((n, it) => n + it.calls.length, 0),
    );
    if (!items.length) {
      const text = programs.asking !== null || (lastOurs && !wentOn) ? f.text() : null;
      // some 6 of 100 questions that need a tool end so, and nobody may be there to write "try again"
      if (lastOurs && !wentOn && !f.failure && state?.behavior.autoSend && text && isAiError(text) && !page.editorText()) {
        wentOn = true;
        problem(`The AI answered only with an error of its own ("${text}"): it was told to go on.`);
        await sendNow(GO_ON, "", []);
        return;
      }
      flow = { stage: "done", at: Date.now() };
      if (programs.asking !== null) {
        if (f.failure) programs.gaveUp(f.failure, text ?? "");
        else programs.over(text === null ? { error: "The answer is in the chat, but the extension could not tell which part of the page it is: the user can read it there, and learn the page again." } : { text });
      }
      render();
      return;
    }
    const ctrl = new AbortController();
    run = ctrl;
    // told before a call runs: a program the call starts must not ask this chat, which waits for it
    programs.step();
    try {
      await freshState();
      // the calls of every block in reply order, the blocks that could not be read in their places
      const steps: Step<Row>[] = [];
      for (const it of items) {
        const rows = it.card.setCalls(it.calls, it.problems, "waiting");
        for (const p of it.problems) {
          // in the DevTools console of the page, whether or not gmb-debug is on
          // with all of what was read for it, for a report: the AI is sent only the part around where it went wrong
          const all = p.source !== undefined && p.source.trim() !== p.snippet ? [`All of it (${p.source.length.toLocaleString("en-US")} characters):\n${p.source}`] : [];
          problem(`A call in the reply could not be read: ${p.error}\nThe reply wrote:\n${p.snippet}`, ...all);
          steps.push({ problem: unreadable(p) });
        }
        it.calls.forEach((call, k) => steps.push({ call, row: rows[k] }));
      }
      const outcomes = await runSteps(steps, { signal: ctrl.signal, sideBySide, run: (call, row, i, n) => runCall(call, row, ctrl.signal, i, n) });
      // the user went to another chat or turned the tools off: the results do not go anywhere
      if (ctrl.signal.aborted) return;
      if (!f.present()) {
        problem("The reply is no longer on the page (the page drew the conversation anew, or it was deleted): its results were not sent.");
        return;
      }
      const message = formatResults(outcomes, state?.behavior.maxResultChars ?? RESULT_CHARS);
      const wrong = unread.stop;
      if (wrong) stopUnreadable(message, wrong.map((w) => t(`wrong_${w}`)).join(", "));
      else await deliver(message);
    } finally {
      if (run === ctrl) run = null;
    }
  }

  /** A tool that only reads (its server says so) and runs without asking. */
  function sideBySide(name: string): boolean {
    const tool = state?.tools.find((x) => x.name === name);
    return tool?.policy === "auto" && tool.annotations?.readOnlyHint === true;
  }

  function setFlow(f: Flow | null): void {
    flow = f;
    render();
  }

  async function runCall(call: ParsedCall, row: Row, signal: AbortSignal, i: number, n: number): Promise<Outcome> {
    let tool: ExposedTool | undefined = state?.tools.find((x) => x.name === call.tool);
    if (!tool) {
      // the page's list may be old (the server came up later): ask the service worker for the current one
      await refreshState(true);
      tool = state?.tools.find((x) => x.name === call.tool);
    }
    if (!tool) {
      const text = noSuchTool(call.tool, state?.tools.map((x) => x.name) ?? []);
      problem(`${call.tool}: ${text}`, { arguments: call.arguments });
      row.set("error", { output: text });
      return { tool: call.tool, ok: false, text };
    }
    let known = tool;
    // the arguments against what the tool says it takes: a call that does not fit is not sent, as one JSON.parse cannot read
    const unfit = schemaErrors(known, call.arguments);
    if (unfit) {
      const text = `Not run: the arguments do not fit what ${call.tool} takes.\n${unfit}`;
      problem(`${call.tool}: ${text}`, { arguments: call.arguments });
      row.set("error", { output: text });
      return { tool: call.tool, ok: false, text };
    }
    let approved: ToolId | undefined;
    const ask = async (): Promise<Outcome | null> => {
      setFlow({ stage: "asking", at: Date.now(), tool: call.tool, i, n });
      const decision = await row.ask(signal);
      if (decision === "deny") {
        row.set("denied");
        return { tool: call.tool, ok: false, text: signal.aborted ? "Not run: the user left the conversation or turned the tools off." : "The user declined this call. Do not call it again unless they ask: go on without it, or ask them what they want instead." };
      }
      const { serverId, original, name, fullName } = known;
      approved = { serverId, original, name, fullName };
      if (decision === "always") {
        known.policy = "auto";
        void send<boolean>({ type: "alwaysAllow", tool: approved }).then((ok) => {
          if (ok === false) problem(`Could not keep "Always allow" for ${name}: the settings were not saved.`);
        });
      }
      return null;
    };
    if (known.policy !== "auto") {
      const refused = await ask();
      if (refused) return refused;
    }
    row.set("running");
    setFlow({ stage: "running", at: Date.now(), tool: call.tool, i, n });
    let r = await callTool(call.tool, call.arguments, approved, signal);
    if (r.needsApproval) {
      // the tool was set to "ask" after the page's list was fetched, or is another server's by now
      await refreshState();
      known = state?.tools.find((x) => x.name === call.tool) ?? known;
      const refused = await ask();
      if (refused) return refused;
      row.set("running");
      r = await callTool(call.tool, call.arguments, approved, signal);
    }
    // the error as the MCP server or the extension gave it, with what was sent (a cancelled call is no error)
    if (!r.ok && !signal.aborted) problem(`${call.tool} failed (${r.durationMs} ms): ${r.text}`, { arguments: call.arguments });
    row.set(r.ok ? "done" : "error", { output: r.text, durationMs: r.durationMs });
    return { tool: call.tool, ok: r.ok, text: r.text };
  }

  /**
   * The AI writes calls that cannot be read again and again: `message`, the last errors, is not sent. It goes when the
   * user says to go on, or in front of what they write next.
   */
  function stopUnreadable(message: string, what: string): void {
    const n = MAX_UNREADABLE_REPLIES;
    problem(`Stopped: ${n} replies in a row held only calls that could not be read (${what}). The last error was not sent; "${t("stuckContinue")}" in the extension's box sends it.`);
    flow = null;
    pendingResults = message;
    notice = {
      kind: "stuck",
      text: t("stuck", { n, what }),
      action: {
        label: t("stuckContinue"),
        run: () => {
          const waiting = pendingResults;
          if (!waiting) return;
          pendingResults = null;
          unread.reset();
          programs.userDid();
          void sendNow(waiting, page.editorText());
        },
      },
    };
    programs.over({
      error: `No answer: ${n} replies in a row held only calls of tools that could not be read (${what}), so the extension stopped sending the errors back. ${STUCK_TOLD}`,
    });
    render();
  }

  async function deliver(message: string): Promise<void> {
    const draft = page.editorText();
    flow = null;
    if (state && !state.behavior.autoSend) {
      await page.replaceText(draft ? `${message}\n\n${draft}` : message);
      boxed = message;
      notice = { kind: "inBox", text: t("resultsInBox") };
      render();
      return;
    }
    if (draft) {
      // the user is writing: the results go in front of their message when they send it, or now on a click
      pendingResults = message;
      notice = {
        kind: "results",
        text: t("resultsWaiting"),
        action: {
          label: t("sendResults"),
          run: () => {
            const waiting = pendingResults;
            if (!waiting) return;
            pendingResults = null;
            void sendNow(waiting, page.editorText());
          },
        },
      };
      render();
      return;
    }
    await sendNow(message, "");
  }

  async function sendNow(message: string, draft: string, along: Along[] = ["results"]): Promise<void> {
    notice = null;
    setFlow({ stage: "sending", at: Date.now() });
    const text = draft ? `${message}\n\n${draft}` : message;
    // an Enter of the user's meanwhile would send a second time
    holding = true;
    let ok = false;
    try {
      await page.replaceText(text);
      page.expect(text);
      // a stop while the text went in
      ok = !halting && (await page.submit(programs.asking !== null));
    } finally {
      holding = false;
    }
    if (!alive()) return;
    dbg("results sent", ok);
    if (ok) {
      if (programs.asking !== null && !draft) ours = { print: letters(text), at: Date.now() };
      lastOurs = !draft;
      flow = { stage: "sent", at: Date.now(), with: along, wroteAt: 0 };
    } else if (halting) {
      // stopped before they went out: the box is the user's again
      flow = null;
      page.unexpect();
      if (draft) await page.replaceText(draft);
      else page.clear();
    } else {
      flow = null;
      page.unexpect();
      if (!along.length) {
        // GO_ON: what the AI said stays the answer
        page.clear();
        programs.over({ error: "That AI answered only with an error message of its own, and the page did not take a message that tells it to go on. The network may be down. Send your message again in a while." });
      } else if (programs.asking !== null && !draft) {
        // nobody may be there to send them, and what is in the box holds back every later message
        page.clear();
        problem("The results did not go out: the page's send button or key did not take them.");
        programs.over({ error: "The result of a tool that AI called could not be sent to it: the page did not take it. The network may be down. The tool has run, and that AI does not know what came of it. Send your message again in a while." });
      } else {
        notice = { kind: "sendFailed", text: t("sendFailed") };
        problem("The results did not go out: the page's send button or key did not take them. They are in the input box.");
      }
    }
    render();
  }

  /** Opens a new chat for a program's message: another conversation, but the program's message is still to go there. */
  async function openNewChat(opened: boolean, wanted: () => boolean): Promise<NewChat> {
    // an Enter of the user's meanwhile would send into the chat that is about to go
    holding = opening = true;
    let how: NewChat = "failed";
    try {
      how = await page.newChat(opened, () => !stopped && wanted() && !userWrites());
      dbg("new chat", how);
      return how;
    } finally {
      holding = opening = false;
      if (how === "open" || page.address() !== lastAddress) {
        forgetConversation();
        lastAddress = page.address();
      }
      // an address may be that of a chat before (a page's home): the switch was that one's
      if (how === "open") setChatOn(true);
    }
  }

  /** The page does not come out of what it is in by itself. Later, so that the program is told first. */
  function loadAnew(): void {
    leaves = true;
    const until = Date.now() + RELOAD_WAIT_MS;
    setTimeout(
      () =>
        void siteReached(() => alive() && Date.now() < until).then((there) => {
          if (there) location.reload();
          else leaves = false;
        }),
      RELOAD_AFTER_MS,
    );
  }

  /**
   * Sends a program's message as the user's would go, with the instructions in front where the conversation has none.
   * `first`: only into an empty conversation.
   */
  async function sendForProgram(text: string, first: boolean, wanted: () => boolean): Promise<ProgramSend> {
    holding = true;
    try {
      const front = await textInFront(text);
      if (!active()) return "failed";
      // the user began to write while the tools were listed
      if (page.writing() || userWrites() || !wanted()) return "held";
      if (first && !page.empty()) return "notEmpty";
      const whole = [...front.parts, text].join("\n\n");
      await page.replaceText(whole);
      const end = letters(text).slice(-40);
      const inBox = () => letters(page.editorText()).endsWith(end);
      if (!inBox()) await sleep(200);
      if (!inBox()) {
        // a page may cut what is longer than its box takes (Gemini, signed out: 32,000 characters)
        const took = page.editorText();
        const cut = took.length > 1000 && letters(whole).startsWith(letters(took).slice(0, -20));
        problem(`The message of a program did not go into the input box: the page's editor ${cut ? `took ${took.length} of its ${whole.length} characters` : "did not take the text"}.`);
        page.clear();
        return cut ? { takes: took.length, of: whole.length } : "failed";
      }
      if (!wanted()) {
        page.clear();
        return "held";
      }
      userStopped = userJoined = false;
      unread.reset();
      page.expect(page.editorText(), front.given);
      const print = letters(page.editorText());
      let went = await page.submit(true, wanted);
      if (!went && alive() && wanted() && !page.asksUser?.() && letters(page.editorText()) === print && Date.now() - userAt > USER_AT_WORK_MS) {
        // now and then Gemini's button does nothing, though the text is in the box: put in anew, once
        dbg("not taken: put in anew");
        page.clear();
        await sleep(EMPTIED_MS); // the page's editor follows a moment later
        if (alive() && wanted()) {
          await page.replaceText(whole);
          went = await page.submit(true, wanted);
        }
      }
      if (!went) {
        if (!alive()) return "failed";
        const asks = page.asksUser?.();
        const anew = !!asks && wanted() && !!page.askedStays?.() && Date.now() - userAt > USER_AT_WORK_MS;
        page.unexpect();
        page.clear();
        problem(`The message of a program did not go out: the page's send button or key did not take it.${asks ? ` The page asks the user something: "${asks}"` : ""}`);
        if (anew) loadAnew();
        return asks ? { asks, anew } : "failed";
      }
      lastGiven = front.given ?? lastGiven;
      if (front.results) resultsWent();
      ours = { print, at: Date.now() };
      lastOurs = true;
      wentOn = false;
      flow = { stage: "sent", at: Date.now(), with: front.along, wroteAt: 0 };
      return "sent";
    } finally {
      holding = false;
    }
  }

  /**
   * Ends the exchange of a program's message: its call that runs, the results on their way back, and what the AI
   * writes, with the page's stop button. Where the user has sent a message since, only the call: the rest is theirs.
   */
  async function stopForProgram(): Promise<Stopped> {
    if (userJoined) {
      const ran = run !== null;
      run?.abort();
      return { text: null, note: `The user has written in the chat since, so its AI goes on with them there${ran ? "; the tool it ran was stopped" : ""}.` };
    }
    const mine: { text: string | null } = { text: null };
    halting = mine;
    userStopped = true;
    // a reply without a call that is only looked at for a moment longer, before it counts as finished
    let whole = page.progress()?.how === "known" && !page.writing() && !run && !holding && page.replySoFar() !== null;
    let note = run && flow?.stage !== "asking" ? "The tool its AI had called was stopped too." : undefined;
    try {
      run?.abort();
      page.noteStop();
      pendingResults = null;
      if (notice?.kind === "inBox") {
        if (letters(page.editorText()) === letters(boxed)) page.clear();
        else note = "The result of a tool is still in the input box, with what the user wrote there: it was not sent.";
      }
      if (notice?.kind === "inBox" || notice?.kind === "results") notice = null;
      setFlow({ stage: "stopped", at: Date.now() });
      const start = Date.now();
      let wrote = false;
      let pressed = false;
      let pressedAt = 0;
      let quietAt = start;
      while (!stopped && Date.now() - start < STOP_TRY_MS) {
        const now = Date.now();
        if (page.writing()) {
          wrote = true;
          whole = false;
          quietAt = now;
          if (now - pressedAt >= STOP_AGAIN_MS) {
            pressed = page.pressStop() || pressed;
            pressedAt = now;
          }
        } else if (holding || run) quietAt = now;
        else if (now - quietAt >= (wrote || page.progress() === null || page.replySoFar() !== null ? STOPPED_MS : NOT_BEGUN_MS)) break;
        await sleep(100);
      }
      const text = mine.text ?? page.replySoFar();
      if (!page.writing()) page.unexpect();
      // its reply is still taken when it ends, and then goes nowhere
      else if (page.kind === "gemini" && !userWrites()) {
        note = "The page went on writing after its stop button was pressed, so it was loaded anew. Signed out, its conversation is gone with that.";
        problem("Gemini's page did not stop writing: it is loaded anew.");
        loadAnew();
      } else note = `The extension could not stop the page's writing (${pressed ? "its stop button did nothing" : "no stop button was found"}): its AI may go on there. Tell the user; nothing it calls is run.`;
      return { text, whole: whole && text !== null && !looksLikeCall(text), ...(note ? { note } : {}) };
    } finally {
      halting = null;
      flow = { stage: "stopped", at: Date.now() };
      render();
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // The status line: where the last exchange stands, and what programs wait for

  function flowView(): FlowView | null {
    const theirs = active() ? programs.view() : null;
    const line = exchangeView();
    if (!line || !theirs) return line ?? theirs;
    return { ...line, notes: [...(line.notes ?? []), theirs.text], actions: [...(line.actions ?? []), ...(theirs.actions ?? [])] };
  }

  /**
   * The page took the message and does not write, and no reply to it is there for longer than one takes to begin;
   * "dropped": nor is the message; "back": it is in the input box again; "hangs": the page goes on writing, and nothing comes.
   */
  function noAnswer(): "none" | "dropped" | "back" | "hangs" | "lost" | null {
    const p = page.progress();
    if (flow?.stage === "sent" && !halting && page.viewLost?.()) return "lost";
    if (flow?.stage === "sent" && !halting && page.hangs?.()) return "hangs";
    if (flow?.stage !== "sent" || !p || p.writing || p.replySeen) return null;
    if (p.dropped && givenBack()) return "back";
    const now = Date.now();
    const quiet = flow.wroteAt > 0 ? now - flow.wroteAt : 0;
    if (p.dropped && quiet > DROPPED_MS) return "dropped";
    return now - flow.at > STUCK_MS || quiet > STUCK_AFTER_WRITING_MS ? "none" : null;
  }

  function exchangeView(): FlowView | null {
    const f = flow;
    if (!f || !active() || learner) return null;
    const now = Date.now();
    switch (f.stage) {
      case "sent": {
        const p = page.progress();
        // the page no longer waits (the answer took too long to start)
        if (!p && now - f.at > 2500) return null;
        const notes: string[] = [];
        const what = f.with.map((w) => t(w === "instructions" ? "withInstructions" : w === "update" ? "withUpdate" : "withResults"));
        if (what.length) notes.push(t("flowSentWith", { s: what.join(", ") }));
        if (p?.how === "guessed") notes.push(layout ? t("flowLearnedMissing") : t("flowGuessing"));
        if (p?.how === "guessed" && layout) problemOnce("The learned layout does not find the reply on this page: the bridge guesses where it is. Learn the page again.");
        if (!p) return { text: t("flowSent"), tone: "busy", notes };
        if (p.writing) return { text: t("flowWriting"), tone: "busy", notes };
        if (p.replySeen && p.calls) return { text: t("flowReplyCalls", { n: p.calls }), tone: "busy", notes };
        if (p.replySeen) return { text: t("flowReplyEnd"), tone: "busy", notes };
        if (!noAnswer()) return { text: t("flowWaiting"), tone: "busy", notes };
        if (stuckSaid !== f) {
          stuckSaid = f;
          const what = f.wroteAt > 0 ? `${Math.round((now - f.wroteAt) / 1000)} s after the page stopped writing` : `${STUCK_MS / 1000} s after sending`;
          problem(`No finished reply seen ${what} (found by: ${p.how}). The status menu has "Copy page structure" for a report.`);
        }
        const actions: FlowView["actions"] = [];
        if (page.kind === "generic") actions.push({ label: layout ? t("learnAgain") : t("learnStart"), run: () => startLearning() });
        const copiedNow = now - copiedAt < 2500;
        actions.push({
          label: copiedNow ? (copiedOk ? `✓ ${t("copied")}` : t("copyFailed")) : t("copyStructure"),
          run: () =>
            void copy(pageStructure()).then((ok) => {
              copiedAt = Date.now();
              copiedOk = ok;
              render();
            }),
        });
        return { text: t("flowStuck"), tone: "warn", notes: [page.kind === "generic" ? t("flowStuckHint") : t("flowStuckHintKnown")], actions };
      }
      case "asking":
        return { text: t("flowAsking", { tool: f.tool }), tone: "warn" };
      case "running":
        return { text: t("flowRunning", { tool: f.tool, i: f.i, n: f.n }), tone: "busy" };
      case "sending":
        return { text: t("flowSending"), tone: "busy" };
      case "done":
        return now - f.at < FLOW_SHOWN_MS ? { text: t("flowDone"), tone: "ok" } : null;
      case "stopped":
        return now - f.at < FLOW_SHOWN_MS ? { text: t("flowStopped"), tone: "ok" } : null;
    }
  }

  function flowText(v = flowView()): string {
    return v ? `${v.tone}|${v.text}|${v.notes?.join("|") ?? ""}|${v.actions?.map((a) => a.label).join("|") ?? ""}` : "";
  }

  // -------------------------------------------------------------------------------------------------------
  // Learning the page (generic mode)

  function startLearning(): void {
    if (page.kind !== "generic" || stopped) return;
    stopPicking();
    results = null;
    overlay.hide();
    learner?.cancel();
    learner = new Learner(render);
    pill.close();
    dbg("learning", learner.nonce);
    render();
  }

  function stopLearning(): void {
    if (!learner) return;
    const r = learner.stop();
    learner = null;
    results = { roles: r.roles, saved: !!r.layout };
    dbg("learned", r.layout, r.roles.map((x) => `${x.role}:${x.found}`));
    const missing = r.roles.filter((x) => x.found === "missing");
    if (missing.length) problem(`Learning did not find: ${missing.map((x) => `${x.role}${x.note ? ` (${x.note})` : ""}`).join(", ")}.`);
    const learned = r.layout;
    if (learned) {
      setLayout(learned);
      overlay.show(() => outlineItems(learned));
      void saveLayout(learned).catch(failed("Could not keep the learned layout of this site."));
    }
    render();
  }

  function showLearned(): void {
    const l = layout;
    if (!l) return;
    learner?.cancel();
    learner = null;
    results = { roles: checkLayout(l), saved: true };
    overlay.show(() => outlineItems(l));
    render();
  }

  function startPicking(role: Role): void {
    if (page.kind !== "generic" || stopped) return;
    picker?.close();
    picking = { role, current: "" };
    picker = new Picker(
      role,
      (el) => {
        // most moves of the pointer stay on the same element: nothing new to draw
        const current = short(el);
        if (!picking || picking.current === current) return;
        picking.current = current;
        render();
      },
      (el) => {
        picker = null;
        picking = null;
        if (el) applyPick(role, el);
        render();
      },
    );
    render();
  }

  function stopPicking(): void {
    picker?.close();
    picker = null;
    picking = null;
    render();
  }

  /** The part the user picked goes into the layout of the site, and the list and outlines show it. */
  function applyPick(role: Role, el: Element): void {
    const r = withPicked(layout, role, el);
    if ("error" in r) {
      problem(`The picked element cannot be the ${role}: ${r.error}`, el);
      results = { roles: results?.roles ?? (layout ? checkLayout(layout) : []), saved: !!layout, message: r.error };
      return;
    }
    const l = r.layout;
    setLayout(l);
    void saveLayout(l).catch(failed("Could not keep the layout of this site with the picked element."));
    results = { roles: checkLayout(l), saved: true };
    overlay.show(() => outlineItems(l));
    if (role === "newChat") programs.newChatShown();
    dbg("picked", role, l);
  }

  function learnBox(): LearnBox | null {
    if (learner) return { kind: "learning", view: learner.view() };
    if (picking) return { kind: "picking", role: picking.role, current: picking.current };
    if (!results) return null;
    return {
      kind: "results",
      saved: results.saved,
      message: results.message,
      roles: results.roles.map((r) => ({ role: r.role, found: r.found, detail: short(r.el), note: r.note })),
    };
  }

  // -------------------------------------------------------------------------------------------------------

  function render(): void {
    if (!stopped) measure("render", draw);
  }

  function draw(): void {
    const flowNow = flowView();
    lastFlowText = flowText(flowNow);
    pill.render({
      state,
      chatOn: chatOn(),
      notice,
      site: page.kind === "generic" ? { learned: layout?.at ?? null } : null,
      learn: learnBox(),
      flow: flowNow,
      programs: { on: programs.open, can: !canOpen() ? "learn" : state?.servers.some((s) => s.answers || answering.has(s.id)) ? "yes" : "server" },
      avoid: () => inputAreaRects(learner?.inputArea() ?? page.inputArea()),
    });
  }

  function setLayout(l: Layout | null): void {
    layout = l;
    page.useLayout?.(l);
  }

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== "local") return;
    // the service worker reconnects changed servers by itself: no need to list every server again
    if (changes.settings) void refreshState(false);
    // learned in another tab of the site, or forgotten on the options page
    const l = page.kind === "generic" ? layoutChange(changes) : undefined;
    if (l !== undefined) {
      setLayout(l);
      render();
    }
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") void freshState();
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // its last lines (turned off in the tab, the page left; turned off in the options, they are not kept)
    stopPerf();
    programs.close("The extension was turned off in that tab, or the page was left.");
    clearInterval(timer);
    for (const type of USER_EVENTS) window.removeEventListener(type, onUser, true);
    window.removeEventListener("keydown", keyHandler, true);
    window.removeEventListener("click", clickHandler, true);
    document.removeEventListener("visibilitychange", onVisible);
    try {
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {
      // the extension is gone already
    }
    run?.abort();
    learner?.cancel();
    learner = null;
    picker?.close();
    picker = null;
    overlay.hide();
    page.stop();
    pill.remove();
    removePageStyle();
    dbg("stopped");
  }

  const onUser = (e: Event) => {
    if (e.isTrusted && !fromOurs(e)) userAt = Date.now();
  };

  installPageStyle();
  setTheme(pageIsDark());
  const keyHandler = timed("keydown", onKeyDown);
  const clickHandler = timed("click", onClick);
  window.addEventListener("keydown", keyHandler, true);
  window.addEventListener("click", clickHandler, true);
  for (const type of USER_EVENTS) window.addEventListener(type, onUser, { capture: true, passive: true });
  chrome.storage.onChanged.addListener(onStorage);
  document.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(timed("tick", tick), TICK_MS);
  void refreshState();
  // the page was loaded anew in a tab where programs may write
  void send<boolean>({ type: "programs" }).then((on) => {
    if (on === true && !stopped) programs.let(true);
  });
  if (page.kind === "generic")
    void loadLayout().then((l) => {
      setLayout(l);
      render();
    });
  render();
  dbg("started", page.kind);
  return stop;
}
