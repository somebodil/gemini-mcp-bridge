// Everything the extension knows about the page of gemini.google.com. When Gemini changes its page, this is
// the file to change. Selectors avoid text (the page is in the user's language) and prefer Gemini's own
// element names and test ids.
//
// Which reply is handled: only the answer to a message this tab sent. When a message goes out, the extension
// notes which replies are on the page already (none of them is the answer) and what the message says; the
// answer is the first new reply that directly follows that message. Opening an old conversation, reloading,
// or switching chats therefore never runs the calls on the page.

import { FRAMES_EVENT } from "../shared/config.ts";
import { t } from "../shared/i18n.ts";
import { instructionsEndLine, looksLikeCall, MARK, parseBlock, parseCalls, resultsEnd, summarizeResults, TOOLS_HEADING } from "../shared/protocol.ts";
import { problem } from "../shared/report.ts";
import { untilEmpty, type NewChat } from "./new-chat.ts";
import { caretToStart, clearText, composedOrder, dbg, isShown, pasteText, selectAllIn, siteReached, sleep, usable, type Finished, type Item, type Page, type Progress } from "./page.ts";
import { textOf } from "./text.ts";
import { Card, collapse } from "./ui.ts";
import { EXPECT_IDLE_MS, SEND_TRY_MS, SEND_WAIT_MS } from "./waiting.ts";

/**
 * Google gives some browsers another page (since the end of 2026), each time the same: made anew, with names of its own
 * for the same parts. Each selector finds the part on both; "the new page" below is that one.
 */
const SEL = {
  editor: "rich-textarea .ql-editor, [data-test-id='prompt-input'][contenteditable]",
  /** The send button's wrapper carries `submit` when it sends and `stop` while Gemini writes. */
  sendWrapper: ".send-button",
  sendButton: ".send-button button, [data-test-id='send-button-container'] button, button[data-test-id='send-button']",
  /** The new page has the one button or the other. */
  newSend: "button[data-test-id='send-button']",
  newStop: "button[data-test-id='stop-button']",
  response: "model-response, [data-test-id='model-response']",
  /** On the new page it is there once an answer began: till then the reply only says that Gemini thinks. */
  responseContent: "message-content, [data-model-response-turn-id]",
  codeBlock: "code-block, [data-testid='code-block'], [data-testid='json-yaml-tree-view']",
  /** The new page draws a block of JSON as a tree that folds, the code only once its tab "Code" was pressed. */
  tree: "[data-testid='json-yaml-tree-view']",
  treeCode: "[data-testid='code-block-header-mode-toggle'] [role='tab']:last-of-type",
  /** Code of code blocks only: inline code in a sentence is not a call block (the plain-text search covers it). */
  code: "code[data-test-id='code-content'], pre code",
  query: "user-query, [data-test-id='user-query']",
  queryText: ".query-text, [data-testid='user-prompt-content']",
  queryLine: ".query-text-line, [data-testid='user-prompt-content'] > :not(.gmb-chip)",
  /** Signed out, a message now and then waits for the answer to "Sign in to keep chatting": "Not now" sends it. */
  notNow: "sign-in-nudge-dialog [data-test-id='cancel-button'] button, [data-test-id='sign-in-nudge-dialog']:not([data-closed]) button[data-test-id='cancel-button']",
  /** The text of a reply, while more may come or is still to be drawn in. */
  unfinished: "[aria-busy='true']",
  /** Under a reply Gemini gave up (the network was gone for half a minute, say): what it wrote before stays above it. */
  failure: "response-failure-notice, [data-test-id='response-failure-inline-card']",
  failureText: ".failure-message, [data-test-id='response-failure-inline-message']",
  /** The new page leaves a closed one there where nobody looks, till somebody does. */
  dialog: "[role='dialog']:not([data-closed])",
  /** The new page has this in place of the conversation where the network broke off right after a message, for good. */
  notLoaded: "[data-chat-container] [role='alert'] button",
  /** Signed out, a new chat asks first whether the one there may be cleared. */
  confirmNewChat: "reset-chat-signed-out-dialog [data-test-id='confirm-button'] button, [data-test-id='reset-chat-signed-out-dialog']:not([data-closed]) button[data-test-id='confirm-button']",
  cancelNewChat: "reset-chat-signed-out-dialog [data-test-id='cancel-button'] button, [data-test-id='reset-chat-signed-out-dialog']:not([data-closed]) button[data-test-id='cancel-button']",
} as const;

function editor(): HTMLElement | null {
  return document.querySelector<HTMLElement>(SEL.editor);
}

/**
 * The text in the input box, one line per paragraph as Quill keeps it. Quill's placeholder is drawn by CSS, so
 * it is not in the text; its "ql-blank" class is not used here, as Quill updates it only a moment after a change.
 */
function editorText(): string {
  const ed = editor();
  if (!ed) return "";
  const blocks = [...ed.children].filter((c) => /^(P|DIV|PRE|H\d|LI)$/.test(c.tagName));
  if (blocks.length) return blocks.map((b) => (b.textContent ?? "").replace(/ /g, " ")).join("\n").trim();
  return ed.innerText.replace(/ /g, " ").trim();
}

function isGenerating(): boolean {
  return document.querySelector(`${SEL.sendWrapper}.stop, ${SEL.newStop}`) !== null;
}

/** The send button, only while it sends (not while it is the stop button). */
function sendButton(): HTMLButtonElement | null {
  if (isGenerating()) return null;
  const b = document.querySelector<HTMLButtonElement>(SEL.sendButton);
  if (!b || b.disabled || b.getAttribute("aria-disabled") === "true") return null;
  return b;
}

/** True when `target` is the send button (or inside it) while it sends. */
function isSendButton(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(SEL.newSend)) return true;
  const wrapper = target.closest(SEL.sendWrapper);
  return wrapper !== null && !wrapper.classList.contains("stop") && target.closest("button") !== null;
}

function isStopButton(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`${SEL.sendWrapper}.stop, ${SEL.newStop}`) !== null;
}

function isInEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`rich-textarea, ${SEL.editor}`) !== null;
}

/**
 * Messages of the conversation before that are still in the page after a new chat was opened. Gemini takes them away
 * once they have faded, which in a tab nobody looks at never ends: they stay, and stand above the new messages then.
 */
const leftOver = new WeakSet<HTMLElement>();

const messages = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((e) => !leftOver.has(e));

function responses(): HTMLElement[] {
  return messages(SEL.response);
}

/** Gemini's id of a response (`r_...`), taken from its message element; the position when there is none. */
function responseId(el: HTMLElement, index: number): string {
  const holder = el.querySelector<HTMLElement>("message-content[id], [id^='model-response-message-content'], [data-model-response-turn-id]");
  const m = (holder?.id || holder?.dataset.modelResponseTurnId)?.match(/r_[0-9a-f]+/i);
  return m ? m[0] : `${location.pathname}#${index}`;
}

/** The new page: an answer to the message began. The other shows a reply only then. */
const began = (el: HTMLElement) => el.localName !== "section" || el.querySelector(SEL.responseContent) !== null;

/** The new page: all of the answer came, and it still shows it part by part, slowly where nobody looks. */
const stillDrawn = (el: HTMLElement) => el.localName === "section" && el.querySelector(SEL.unfinished) !== null;

/** What the model wrote, without the buttons around it. */
function contentOf(el: HTMLElement): HTMLElement {
  return el.querySelector<HTMLElement>(SEL.responseContent) ?? el;
}

/** On a reply while it is read: what Gemini has not drawn in yet counts as shown (PAGE_CSS). */
const WHOLE = "data-gmb-whole";

/**
 * Reads the text of a reply, all of it. Gemini puts what it wrote into the page at once, and lets it appear part by
 * part: what is still to appear has the class "pending" and is not displayed. In a tab nobody looks at nothing appears
 * till someone does, so what the user would see is the first line. Nothing is drawn while `read` runs.
 */
function whole(reply: HTMLElement, read: (content: HTMLElement) => string): string {
  const content = contentOf(reply);
  content.setAttribute(WHOLE, "");
  try {
    return read(content);
  } finally {
    content.removeAttribute(WHOLE);
  }
}

/** The reply as the user reads it (innerText forces a layout: only when it is needed). */
const responseText = (el: HTMLElement) => whole(el, (c) => c.innerText);

/** Cheap: to notice that a reply is still being written. */
function responseRaw(el: HTMLElement): string {
  return el.textContent ?? "";
}

interface Block {
  /** The element after which the extension puts its card. */
  anchor: HTMLElement;
  text: string;
}

/** Folds the results that start at line `start` of a user message (`lines`, their texts `texts`) into a chip that sums them up. */
function foldResults(lines: HTMLElement[], texts: string[], start: number, key?: string): void {
  const end = resultsEnd(texts, start);
  collapse(lines.slice(start, end), t("chipResults", { s: summarizeResults(texts.slice(start, end).join("\n")) }), key);
}

function codeBlocks(el: HTMLElement): Block[] {
  const blocks: Block[] = [];
  const seen = new Set<Element>();
  for (const code of el.querySelectorAll<HTMLElement>(SEL.code)) {
    const anchor = code.closest<HTMLElement>(SEL.codeBlock) ?? code.closest<HTMLElement>("pre") ?? code;
    if (seen.has(anchor)) continue;
    seen.add(anchor);
    blocks.push({ anchor, text: code.textContent ?? "" });
  }
  return blocks;
}

/** Has the blocks of `reply` drawn as trees (their keys without quotes) show their code: all, or only calls; false while one does not yet. */
function showCode(reply: HTMLElement, all: boolean): boolean {
  let shown = true;
  for (const tree of reply.querySelectorAll<HTMLElement>(SEL.tree)) {
    if (tree.querySelector("pre code")?.textContent || !(all || tree.textContent?.includes("mcp_call"))) continue;
    shown = false;
    const tab = tree.querySelector<HTMLElement>(SEL.treeCode);
    if (tab?.getAttribute("aria-selected") === "false") tab.click();
  }
  return shown;
}

function queries(): HTMLElement[] {
  return messages(SEL.query);
}

/** What the page says under a reply that Gemini gave up. */
function failureOf(reply: HTMLElement): string | undefined {
  const notice = reply.querySelector<HTMLElement>(SEL.failure);
  if (!notice) return undefined;
  return (notice.querySelector(SEL.failureText) ?? notice).textContent?.replace(/\s+/g, " ").trim() || "no answer";
}

/** Gemini gave up its reply to this message. It may know nothing of the two later, so what the message told it is told again. */
function gaveUp(query: HTMLElement): boolean {
  const after = (el: HTMLElement) => composedOrder(query, el) < 0;
  const reply = responses().find(after);
  if (!reply || !failureOf(reply)) return false;
  const next = queries().find(after);
  return !next || composedOrder(reply, next) < 0;
}

/** The lines of a message of the user as Gemini shows them, each a paragraph. */
function queryLines(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(SEL.queryLine)];
}

function queryTextBox(el: HTMLElement): HTMLElement | null {
  return el.querySelector<HTMLElement>(SEL.queryText);
}

/** The conversation's id from the address (/app/<id>, /gem/<gem>/<id>); null in a new chat. */
function conversationId(path = location.pathname): string | null {
  const m = path.match(/^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/([0-9a-f]{8,})/i);
  return m ? m[1] : null;
}

/** The address of a new chat: of the same Gem in a Gem's chat, and with the same account. */
function newChatPath(path = location.pathname): string {
  const [, user = "", gem = "/app"] = path.match(/^(\/u\/\d+)?(\/gem\/[^/]+)?/) ?? [];
  return user + gem;
}

/** The page's own link to a new chat (New chat in the side bar; for a Gem, its entry there), where it can be pressed. */
function newChatLink(): HTMLElement | null {
  const path = newChatPath();
  return [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find((a) => a.origin === location.origin && a.pathname === path && a.target !== "_blank" && usable(a)) ?? null;
}

/** The link, or the answer to what Gemini asks then, did nothing for this long: the address is opened instead. */
const LINK_MS = 3000;

// ---------------------------------------------------------------------------------------------------------
// Writing into the input box. Gemini's box is a Quill editor: text typed through execCommand goes through the
// same path as typing, so Quill's model stays in step with what is shown.

function focusEditor(): HTMLElement | null {
  const ed = editor();
  if (!ed) return null;
  ed.focus();
  return ed;
}

/** The new page's box (Lexical) drops the line breaks of typed text, and keeps those of a paste. It learns of a script's selection by the event. */
function write(ed: HTMLElement, text: string): boolean {
  if (ed.closest("rich-textarea")) return document.execCommand("insertText", false, text);
  document.dispatchEvent(new Event("selectionchange"));
  return pasteText(ed, text);
}

function insertAtStart(text: string): boolean {
  const ed = focusEditor();
  if (!ed) return false;
  caretToStart(ed);
  return write(ed, text);
}

function replaceText(text: string): boolean {
  const ed = focusEditor();
  if (!ed) return false;
  selectAllIn(ed);
  return write(ed, text);
}

/** Where nobody looks at the page, the animation frames it waits for run now (src/background/idle.ts), in a tab open to programs. */
function runFrames(): void {
  if (!document.hidden) return;
  // the new page waits for what fades away (a dialog that was answered) to be gone, and nothing moves on in a hidden one
  for (const e of document.querySelectorAll("[data-ending-style]")) for (const a of e.getAnimations({ subtree: true })) a.finish();
  document.dispatchEvent(new Event(FRAMES_EVENT));
}

/** Counts the stops: a send still trying when the extension was turned off gives up. */
let stops = 0;

/** When Gemini was last stopped (the user pressed its stop button, or a program asked for it). */
let stoppedAt = 0;

/** A click on send that Gemini did not take is made again after this long. */
const RECLICK_MS = 2500;
/** Without a network, Gemini empties the box, and has the text in it again within this time, with "Can't complete this request". */
const GIVEN_BACK_MS = 300;
/** Gemini empties the box within this time after a click it takes. */
const TAKEN_MS = 1000;
/** So long the network is waited for. */
const NETWORK_WAIT_MS = 60_000;

/**
 * Clicks send once the button is ready; true when Gemini started writing or the box emptied.
 * Quill takes text written into the box into its model a moment later (through a MutationObserver), and Gemini
 * sends the model: a click in the same moment would send the box as it was before.
 * A click Gemini did not take (a dialog came up over the page at that moment) is made again after a while: Gemini
 * empties the box at once when it takes one. So is one after which Gemini gave the text back: it was not sent.
 * `wanted`: as long as it says so; a message Gemini has not taken by then does not go.
 * `going` is told before each click: the user may have typed on since the send was asked for, and that goes too.
 */
async function submit(going: () => void, alone: boolean, wanted: () => boolean): Promise<boolean> {
  const gen = stops;
  const asked = Date.now();
  const unwanted = () => stoppedAt >= asked || !wanted();
  await sleep(300);
  // Gemini still writes (the reply before, whose call ran meanwhile): it takes no message now. Waited for.
  while (isGenerating() && Date.now() - asked < SEND_WAIT_MS) {
    // the extension was turned off, or Gemini was stopped: the message stays in the box
    if (gen !== stops || unwanted()) return false;
    await sleep(200);
  }
  const from = Date.now();
  let end = from + SEND_TRY_MS;
  let clickedAt = 0;
  let clicks = 0;
  let declinedAt = 0;
  let givenBack = false;
  let sent = "";
  /** The box was empty after the click, if only for a moment. */
  let emptied = false;
  const watch = new MutationObserver(() => (emptied ||= clicks > 0 && editorText() === ""));
  const box = editor();
  if (box) watch.observe(box, { subtree: true, childList: true, characterData: true });
  try {
    let last = Date.now();
    for (; Date.now() < end || Date.now() - last > SLEPT_MS; ) {
      // the computer slept meanwhile: that is no time in which the page could take the message
      if (Date.now() - last > SLEPT_MS) {
        end += Date.now() - last;
        clickedAt = Date.now();
      }
      last = Date.now();
      // stopped: a click Gemini did not take by now is none
      const taken = clicks > 0 && !givenBack && (Date.now() - clickedAt < TAKEN_MS || isGenerating() || editorText() !== sent);
      if (gen !== stops || (!taken && unwanted())) return false;
      if (clicks && (emptied || isGenerating() || editorText() === "")) {
        await sleep(GIVEN_BACK_MS);
        if (isGenerating() || editorText() !== sent) return true;
        dbg("Gemini gave the text back");
        if (!givenBack) end = Date.now() + NETWORK_WAIT_MS;
        givenBack = true;
        emptied = false;
        clicks = 1;
        clickedAt = Date.now();
      }
      // nothing goes out without a network: waited for, and the tries begin after
      if (!navigator.onLine && Date.now() - from < NETWORK_WAIT_MS) {
        end = Math.max(end, Date.now() + SEND_TRY_MS);
        await sleep(200);
        continue;
      }
      const notNow = document.querySelector<HTMLElement>(SEL.notNow);
      if (notNow) {
        // the page has the message, and sends it itself once it is answered: a click more would ask once more
        // it may ask again, where the network failed in between
        if (alone && Date.now() - declinedAt > RECLICK_MS) {
          dbg("Gemini asks to sign in: not now");
          declinedAt = Date.now();
          // the question was there before the text: its answer sends what is in the box
          if (!clicks) {
            going();
            sent = editorText();
            clicks = 1;
          }
          notNow.click();
        }
        clickedAt = Date.now();
        await sleep(100);
        continue;
      }
      // a hidden page takes the question away in animation frames, one after the other, and sends the message then
      if (declinedAt) runFrames();
      const b = sendButton();
      if (b && (!clicks || (clicks < 3 && Date.now() - clickedAt > RECLICK_MS))) {
        going();
        sent = editorText();
        b.click();
        clickedAt = Date.now();
        clicks++;
        dbg("send pressed", clicks, `${sent.length} characters`);
      }
      await sleep(100);
    }
    dbg("send not taken", clicks, sendButton() ? "its button is ready" : "its button is not ready", editorText() === sent ? "" : `the box has ${editorText().length} characters`);
    return clicks > 0 && (isGenerating() || editorText() === "");
  } finally {
    watch.disconnect();
  }
}

// ---------------------------------------------------------------------------------------------------------
// Watching the replies

const STABLE_MS = 1200;
/** The new page shows an answer part by part; one of which nothing more appears for this long is taken as it is. */
const DRAWN_MS = 90_000;
/** The code of its blocks is waited for this long. */
const CODE_MS = 10_000;

/** A page that writes and shows nothing new for this long stands still. */
const STILL_MS = 5000;
/** One where nothing came after that either, for this long: Gemini may have all of the answer, and only not end it. */
const STILL_LONG_MS = 20_000;
/** So where the page's connection for the answer tells that it is all there ... */
const STILL_WHOLE_MS = 1500;
/** ... or that it is not: Gemini may have given it up, and only not say so. */
const STILL_OPEN_MS = 45_000;
/** An answer that ended while the page stood still is taken as it is after this long. */
const BROKEN_MS = 90_000;
/** The network broke off, or the computer slept, and the page writes and shows nothing new for this long since: it hangs. */
const HANGS_LOST_MS = 75_000;
/** So too without that, where no answer began (a model that thinks first shows that it does) ... */
const HANGS_MS = 2 * 60_000;
/** ... and where one did. */
const HANGS_BEGUN_MS = 10 * 60_000;
/** No tick for so long while an answer is awaited (programs.ts wakes the page then): the computer slept. */
const SLEPT_MS = 15_000;
/** So too at other times: Chrome runs the timers of a tab long out of sight only once a minute. */
const SLEPT_IDLE_MS = 90_000;

/** When the network last broke off, as far as the browser tells, or the computer slept. */
let lostAt = 0;
window.addEventListener("offline", () => {
  dbg("Gemini's page is offline");
  lostAt = Date.now();
});

/**
 * The connection the answer comes over, by the requests of the page that were over last (when they began). Gemini closes
 * it when it has all of the answer, and not where the network broke off: it goes on over it, or over a new one.
 */
const wire = { used: 0, closed: 0 };
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (!/\/processSession\?/.test(e.name)) continue;
    const what = /[?&]TYPE=terminate\b/.test(e.name) ? "closed" : "used";
    wire[what] = Math.max(wire[what], performance.timeOrigin + e.startTime);
  }
}).observe({ type: "resource", buffered: true });

/** The message this tab sent and waits for the answer to. */
interface Expect {
  /** Start and end of the message without whitespace: the answer follows the user message that matches. */
  print: string;
  /** Ids of the replies on the page when the message went out. */
  before: Set<string>;
  /** When it went out, or when Gemini was last seen writing after that. */
  at: number;
  /** When it went out, or Gemini was first seen writing for it. */
  from: number;
  /** It is a program's: its answer is read as text. */
  alone?: boolean;
  given?: string;
}

function fingerprint(text: string): string {
  const s = text.replace(/\s+/g, "");
  return s.length <= 200 ? s : `${s.slice(0, 100)}…${s.slice(-100)}`;
}

function queryText(q: HTMLElement): string {
  return queryLines(q)
    .map((l) => l.textContent ?? "")
    .join("\n");
}

function replyIds(): Set<string> {
  return new Set(responses().map((r, i) => responseId(r, i)));
}

/** The user message right before `reply` among the user messages `qs` (walking back from the last one). */
function queryBefore(reply: HTMLElement, qs: HTMLElement[]): HTMLElement | null {
  for (let i = qs.length - 1; i >= 0; i--) if (composedOrder(qs[i], reply) < 0) return qs[i];
  return null;
}

export class GeminiPage implements Page {
  readonly kind = "gemini";
  readonly addressShared = false;
  private expecting: Expect | null = null;
  private prog: Progress | null = null;
  private readonly handled = new Set<string>();
  private latest = { id: "", raw: "", since: 0 };
  /** What the page shows while it writes, and since when. */
  private still = { is: "", since: 0, again: false };
  /** The page ended its writing while it stood still, since when, with this on it: the rest of the answer may still come. */
  private broken: { is: string; since: number } | null = null;
  private tickedAt = 0;
  /** An answer was awaited at the last tick. */
  private awaited = false;
  /** Cards by reply id and block number, for the conversation on the page. */
  private readonly cards = new Map<string, Card>();
  /**
   * Messages already given their chips (each with the box of its text then: Gemini may draw that box anew), and
   * earlier replies already given their cards: skipped by each tick.
   */
  private doneQueries = new WeakMap<HTMLElement, HTMLElement>();
  private doneReplies = new WeakSet<HTMLElement>();

  editorText = editorText;
  insertAtStart = (text: string) => Promise.resolve(insertAtStart(text));
  replaceText = (text: string) => Promise.resolve(replaceText(text));
  writing = isGenerating;

  clear(): void {
    const ed = editor();
    if (ed) clearText(ed);
  }

  isSendKey(e: KeyboardEvent): boolean {
    return isInEditor(e.target) && editorText() !== "";
  }

  isSendClick(e: MouseEvent): boolean {
    return isSendButton(e.target);
  }

  isStopClick(e: MouseEvent): boolean {
    return isStopButton(e.target);
  }

  noteStop(): void {
    stoppedAt = Date.now();
  }

  pressStop(): boolean {
    const b = document.querySelector<HTMLButtonElement>(`${SEL.sendWrapper}.stop button, ${SEL.newStop}`);
    b?.click();
    // a hidden page ends it in an animation frame
    if (b) setTimeout(runFrames, 300);
    return b !== null;
  }

  replySoFar(): string | null {
    const reply = this.awaitedReply(responses(), queries())?.reply;
    return reply ? whole(reply, textOf) : null;
  }

  address(): string {
    return location.pathname;
  }

  chatKey(address = location.pathname): string {
    return conversationId(address) ?? "new";
  }

  sameConversation(from: string): boolean {
    // a new chat got its address (or the user opened another chat: then the answer check fails, nothing runs)
    return this.chatKey(from) === "new" && this.chatKey() !== "new";
  }

  addressTakenBack(from: string): boolean {
    return this.chatKey() === "new" && this.chatKey(from) !== "new";
  }

  givenKey(): string | null {
    return conversationId();
  }

  instructionsOnPage(): boolean {
    // drawn: not of an old conversation the page might keep, hidden
    return queries().some((q) => q.textContent?.includes(MARK.instructions) && isShown(q) && !gaveUp(q));
  }

  sinceInstructions(): number {
    const shown = queries().filter(isShown);
    const from = [...shown].reverse().find((q) => q.textContent?.includes(MARK.instructions) && !gaveUp(q));
    return [...shown, ...responses().filter(isShown)].reduce((n, el) => (from && el !== from && composedOrder(from, el) > 0 ? n : n + (el.textContent?.length ?? 0)), 0);
  }

  expect(text: string, given?: string): void {
    this.expecting = { print: fingerprint(text), before: replyIds(), at: Date.now(), from: Date.now(), given };
    dbg("expecting", this.expecting.print.slice(0, 60), this.expecting.before.size);
  }

  asksUser(): string | null {
    const d = [...document.querySelectorAll<HTMLElement>(SEL.dialog)].find(isShown);
    return d ? d.innerText.replace(/\s+/g, " ").trim() || null : null;
  }

  viewLost(): boolean {
    return document.querySelector(SEL.notLoaded) !== null;
  }

  askedStays(): boolean {
    return document.querySelector(SEL.notNow) !== null;
  }

  submit(alone = false, wanted = () => true): Promise<boolean> {
    if (this.expecting) this.expecting.alone = alone;
    return submit(() => {
      const e = this.expecting;
      const print = fingerprint(editorText());
      // other text than what was to go: that went, and this is the user's next
      if (e && print.startsWith(e.print.slice(0, 100))) e.print = print;
    }, alone, wanted);
  }

  unexpect(): void {
    this.expecting = null;
    this.prog = null;
    this.broken = null;
  }

  progress(): Progress | null {
    return this.prog;
  }

  inputArea(): Element[] {
    return [editor(), document.querySelector(SEL.sendButton)].filter((e): e is Element => !!e);
  }

  empty(): boolean {
    return editor() !== null && conversationId() === null && ![...queries(), ...responses()].some(isShown);
  }

  async newChat(opened: boolean, may: () => boolean): Promise<NewChat> {
    // a page that was loaded anew for another reason may show its conversation again
    let byAddress = (opened && conversationId() === null) || this.empty();
    let confirmed = 0;
    let over = false;
    const openAddress = () => {
      byAddress = true;
      void siteReached(() => !over && may()).then((there) => there && location.assign(newChatPath() + location.search));
    };
    const start = Date.now();
    if (!byAddress) {
      if (!may()) return "held";
      const link = newChatLink();
      if (link) link.click();
      else openAddress();
    }
    const open = await untilEmpty((wanted) => {
      if (this.empty()) return true;
      const confirm = confirmed ? null : document.querySelector<HTMLElement>(SEL.confirmNewChat);
      if (!wanted) {
        if (confirm) document.querySelector<HTMLElement>(SEL.cancelNewChat)?.click();
      } else if (confirm) {
        confirmed = Date.now();
        confirm.click();
        // in a tab nobody looks at the dialog never closes: the page waits for it to fade away
      } else if (!byAddress && Date.now() - (confirmed || start) > LINK_MS) openAddress();
      return false;
    }, may);
    over = true;
    return open === "open" || may() ? open : "held";
  }

  tick(active: boolean, busy: boolean): Finished | null {
    const generating = isGenerating();
    const qs = queries();
    this.moveOn(generating);
    // Gemini writes, but not for a message this tab sent (a suggestion chip, "regenerate"): the answer is the
    // reply that comes after the replies there are now, to the user message that is last now
    if (generating && !this.expecting && active) {
      const last = qs.at(-1);
      if (last) this.expecting = { print: fingerprint(queryText(last)), before: replyIds(), at: Date.now(), from: Date.now() };
    }
    // a reply that is being written is still awaited, however long it takes, and taken when it ends: the idle time
    // counts from the send or from when Gemini last wrote
    if (this.expecting && generating) this.expecting.at = Date.now();
    if (this.expecting && !generating && Date.now() - this.expecting.at > EXPECT_IDLE_MS) {
      problem(
        `No reply to the message was found: Gemini has not been writing for ${EXPECT_IDLE_MS / 60_000} minutes, and the bridge stopped waiting for it. Gemini's page may have changed (the status menu has "Copy page structure").`,
      );
      this.unexpect();
    }
    const list = responses();
    const awaited = this.awaitedReply(list, qs);
    // cards under the call blocks, chips over the instruction and result messages: each done once
    this.placeCards(list, awaited?.id, generating);
    this.placeChips(qs);
    this.prog = this.expecting
      ? { writing: generating, replySeen: !!awaited, calls: awaited ? codeBlocks(awaited.reply).filter((b) => looksLikeCall(b.text)).length : 0, how: "known", dropped: !this.shows(qs) }
      : null;
    if (busy || generating || !awaited) return null;
    const raw = responseRaw(awaited.reply);
    if (this.latest.id !== awaited.id || this.latest.raw !== raw) {
      this.latest = { id: awaited.id, raw, since: Date.now() };
      return null;
    }
    const { reply, id } = awaited;
    if (!showCode(reply, this.expecting?.alone === true) && Date.now() - this.latest.since < CODE_MS) return null;
    if (Date.now() - this.latest.since < STABLE_MS) return null;
    if (this.broken && Date.now() - this.broken.since < BROKEN_MS && (this.whole() === false ? !failureOf(reply) : reply.querySelector(SEL.unfinished))) {
      runFrames();
      return null;
    }
    if (stillDrawn(reply)) {
      if (Date.now() - this.latest.since < DRAWN_MS) return null;
      problem(`Gemini's page did not show all of an answer within ${DRAWN_MS / 1000} s: it is taken as far as it is there.`);
    }
    this.handled.add(id);
    const failure = failureOf(reply);
    const all = this.whole();
    const given = failure ? undefined : this.expecting?.given;
    this.unexpect();
    dbg("reply finished", id, "whole by the connection:", all, failure ?? "");
    return { items: () => this.itemsOf(reply, id), text: () => whole(reply, textOf), present: () => replyIds().has(id), given, failure };
  }

  otherConversation(): void {
    // a new chat has nothing of its own yet
    if (conversationId() === null) for (const e of [...queries(), ...responses()]) leftOver.add(e);
    this.forget();
  }

  private forget(): void {
    this.unexpect();
    for (const c of this.cards.values()) c.drop();
    this.cards.clear();
    this.handled.clear();
    this.doneQueries = new WeakMap();
    this.doneReplies = new WeakSet();
  }

  stop(): void {
    stops++;
    this.forget();
    for (const c of document.querySelectorAll(".gmb-chip")) c.remove();
    for (const l of document.querySelectorAll(".gmb-hidden-line")) l.classList.remove("gmb-hidden-line");
  }

  /**
   * Where the network broke off, Gemini goes on "writing", fetches the rest of the answer some seconds after it is back,
   * and ends the answer in an animation frame, which Chrome gives no hidden tab: in one open to programs, those run now
   * (src/background/idle.ts). Not before the rest is there: with a frame Gemini ends its writing without it. So too
   * where Google's server only pauses. Where the page's connection does not tell, how long nothing came has to.
   */
  private moveOn(generating: boolean): void {
    const now = Date.now();
    const slept = this.tickedAt > 0 && now - this.tickedAt > (this.awaited ? SLEPT_MS : SLEPT_IDLE_MS);
    if (slept) {
      dbg("Gemini's page did not run for", now - this.tickedAt, this.awaited ? "while an answer was awaited" : "");
      lostAt = now;
    }
    this.tickedAt = now;
    this.awaited = generating || !!this.expecting;
    const was = this.still;
    const stood = was.since ? now - was.since : 0;
    const list = responses();
    const is = generating || was.since || this.broken || this.expecting ? `${queries().length} ${list.length} ${list.at(-1)?.textContent?.length}` : "";
    const all = this.whole();
    if (!generating) {
      if (all !== null) {
        if (all) this.broken = null;
        else if (this.broken?.is !== is) this.broken = { is, since: now };
      } else if (stood > STILL_MS && !was.again && is === was.is) this.broken = { is, since: was.since };
      else if (this.broken && this.broken.is !== is) this.broken = null;
      this.still = { is: "", since: 0, again: false };
      return;
    }
    this.broken = null;
    if (is !== was.is) this.still = { is, since: now, again: was.again || stood > STILL_MS };
    else if (slept) this.still = { ...was, since: now };
    else if (stood > (all === null ? (was.again ? STILL_MS : STILL_LONG_MS) : all ? STILL_WHOLE_MS : STILL_OPEN_MS)) runFrames();
  }

  hangs(): boolean {
    if (this.broken) return !!this.prog && Date.now() - this.broken.since > HANGS_LOST_MS;
    if (!this.still.since || !this.prog?.writing) return false;
    const lost = lostAt > this.still.since - HANGS_LOST_MS;
    return Date.now() - this.still.since > (lost ? HANGS_LOST_MS : this.prog.replySeen ? HANGS_BEGUN_MS : HANGS_MS);
  }

  /** The page has all of the answer, or not, by its connection for it; null where that does not tell. */
  private whole(): boolean | null {
    const e = this.expecting;
    // it is told of a request when that is over: one that began before the message was seen to go out counts
    if (!e || Math.max(wire.used, wire.closed) < e.from - 1000) return null;
    return wire.closed > wire.used;
  }

  /** The expected message is on the page. */
  private shows(qs: HTMLElement[]): boolean {
    const last = qs.at(-1);
    return !!last && fingerprint(queryText(last)) === this.expecting?.print;
  }

  /** The last reply, when it is the answer to the expected message. */
  private awaitedReply(list: HTMLElement[], qs: HTMLElement[]): { reply: HTMLElement; id: string } | null {
    const e = this.expecting;
    if (!e) return null;
    const reply = list.at(-1);
    if (!reply) return null;
    if (!began(reply)) return null;
    const id = responseId(reply, list.length - 1);
    if (this.handled.has(id) || e.before.has(id)) return null;
    const q = queryBefore(reply, qs);
    if (!q || fingerprint(queryText(q)) !== e.print) return null;
    return { reply, id };
  }

  private cardFor(key: string, anchor: HTMLElement): Card {
    let card = this.cards.get(key);
    if (!card) {
      card = new Card();
      this.cards.set(key, card);
    }
    card.placeAfter(anchor);
    return card;
  }

  /** Cards under the call blocks of the replies; an earlier reply is done once its cards are placed. */
  private placeCards(list: HTMLElement[], awaitedId: string | undefined, generating: boolean): void {
    const e = this.expecting;
    list.forEach((resp, i) => {
      const isLast = i === list.length - 1;
      if (this.doneReplies.has(resp)) return;
      const id = responseId(resp, i);
      const live = id === awaitedId || (generating && isLast && !this.handled.has(id) && !!e && !e.before.has(id));
      let complete = true;
      codeBlocks(resp)
        .filter((b) => looksLikeCall(b.text))
        .forEach((b, j) => {
          const card = this.cardFor(`${id}#${j}`, b.anchor);
          if (card.mode === "live") return;
          const mode = live ? "waiting" : "earlier";
          card.showBlock(b.text, mode, mode);
          if (!card.host.isConnected) complete = false;
        });
      // the last reply may still change; earlier ones are done once their cards are placed
      if (!isLast && complete) this.doneReplies.add(resp);
    });
  }

  /** Chips over the instructions and the results in the user's messages `qs`: each message done once. */
  private placeChips(qs: HTMLElement[]): void {
    for (const q of qs) {
      const seen = this.doneQueries.get(q);
      if (seen && q.contains(seen)) continue;
      const box = queryTextBox(q);
      if (!box) continue;
      const lines = queryLines(q);
      if (!lines.length) continue;
      this.doneQueries.set(q, box);
      const texts = lines.map((l) => (l.textContent ?? "").trim());
      if (texts[0]?.startsWith(MARK.results)) {
        // results, perhaps followed by the user's own text
        foldResults(lines, texts, 0);
        continue;
      }
      const start = texts.findIndex((x) => x.startsWith(MARK.instructions) || x.startsWith(MARK.toolsUpdate));
      if (start < 0) continue;
      const end = instructionsEndLine(texts, start);
      const block = texts.slice(start, end < 0 ? undefined : end);
      const heading = block.findIndex((x) => x.startsWith(TOOLS_HEADING));
      const count = heading < 0 ? 0 : block.slice(heading + 1).filter((x) => /^- \S+: /.test(x)).length;
      collapse(lines.slice(start, end < 0 ? undefined : end + 1), texts[start].startsWith(MARK.instructions) ? t("chipInstructions", { n: count }) : t("chipUpdate"));
      // results that waited for the user's message come after the instructions in the same message
      const r = texts.findIndex((x, k) => k > (end < 0 ? start : end) && x.startsWith(MARK.results));
      if (r >= 0) foldResults(lines, texts, r, "results");
    }
  }

  /** The calls of a reply, each block with its card, already live (no tick turns them into "earlier"). */
  private itemsOf(resp: HTMLElement, id: string): Item[] {
    const items: Item[] = [];
    let j = 0;
    for (const b of codeBlocks(resp)) {
      if (!looksLikeCall(b.text)) continue;
      items.push({ card: this.cardFor(`${id}#${j++}`, b.anchor), ...parseBlock(b.text) });
    }
    if (!items.length) {
      // Gemini dropped the code fence: the card goes at the end of the reply
      const text = responseText(resp);
      const parsed = parseCalls([], text);
      if (parsed.calls.length || parsed.problems.length) items.push({ card: this.cardFor(`${id}#text`, contentOf(resp)), ...parsed });
      // prose may name the key too, so nothing goes back to Gemini for it
      else if (looksLikeCall(text)) problem("The reply names mcp_call outside a code block, and no call could be read from it.", text.slice(0, 2000));
    }
    const found = items.filter((it) => it.calls.length || it.problems.length);
    for (const it of found) it.card.mode = "live";
    return found;
  }
}
