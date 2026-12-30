// Any chat page other than gemini.google.com (Gemini Enterprise, and others like it), whose elements the
// extension does not know. It goes by what every chat page has:
//  - the input box is the box the user types in (a textarea, or an element one can write in),
//  - the send and stop buttons are told by their names (aria-label, title, icon name),
//  - a call is a code block that turned up after the message went out, also inside shadow roots.
//
// Which blocks are the answer: when a message goes out, the extension counts the call blocks on the page by their
// text and notes the last code block; a block counts as new only when it comes after that one and its text is
// on the page more often than before. Blocks that are in the message itself (the example in the instructions)
// never count. A page that draws its messages anew, or older messages that load while scrolling up, add no new
// blocks. When the address changes, the conversation is the same while it still shows the message that went out
// (a new chat may get its address only as its answer is written); otherwise the other chat's blocks count as there
// before. The conversation is the learned list of messages, else the page without its lists of chats and menus: a
// list of chats may show a chat's last message, in a new chat too.
//
// Once the user taught the extension the page (learn.ts), it goes by what it learned where the page has it: the
// learned input box, send button and writing indicator, and the answer is the learned kind of reply right after
// the user's message that holds the end of what went out; only the code blocks in it count. Where the learned
// elements are not on the page (the page changed), it guesses as above.

import { CALL_KEY, looksLikeCall, MARK, parseBlock } from "../shared/protocol.ts";
import { problem } from "../shared/report.ts";
import { busyNow, contains, deepText, findAll, letters, matchesPattern, resolve, textNodesIn, textNodesWith, type Layout } from "./layout.ts";
import { canPress, newChatButton, pressable, pressableKind, untilEmpty, type NewChat } from "./new-chat.ts";
import {
  buttonOf,
  caretToStart,
  clearText,
  codeText,
  composedOrder,
  composerRect,
  dbg,
  deepElements,
  deepTarget,
  editableOf,
  isButtonish,
  isMonospace,
  isOurs,
  isShown,
  nameOf,
  parentOf,
  SEND,
  selectAllIn,
  shadowOf,
  sleep,
  STOP,
  typeText,
  usable,
  valueOf,
  type Finished,
  type Item,
  type Page,
  type Progress,
} from "./page.ts";
import { timed } from "./perf.ts";
import { isProseMirror, lastPart, writeMessage } from "./prosemirror.ts";
import { textOf } from "./text.ts";
import { EXPECT_IDLE_MS, SEND_TRY_MS, SEND_WAIT_MS, SIGN_MAX_MS, signHolds, UNPROVEN_SIGN_MS, waitedOut } from "./waiting.ts";
import { Card } from "./ui.ts";

/** A reply's blocks unchanged this long (and the page not writing): the reply is finished. */
const STABLE_MS = 2000;
/** The same for a block that cannot be read yet: it may be cut off while the page still writes. */
const UNREADABLE_STABLE_MS = 6000;
/** A learned reply without a call and without a learned writing indicator: finished when it stood still this long. */
const NO_INDICATOR_STABLE_MS = 6000;
/** A reply taken as finished without a call is watched this much longer: the page may only have paused in it. */
const LATE_CALL_MS = 5 * 60_000;
/** It is looked at again this often meanwhile (lookLate reads the whole page): not at every tick. */
const LATE_LOOK_MS = 2000;

const squash = (s: string) => s.replace(/\s+/g, "");

/**
 * One walk through the whole page for all that is looked for in its text and its code at a tick: each of them
 * walking it by itself took most of the extension's time on a long conversation. Kept until the script that asked
 * is done (the page cannot change before that), so whoever asks next in the same turn gets the same.
 */
interface Scan {
  /** The page's body and every shadow root under it, as treesUnder gives them. */
  trees: (Element | ShadowRoot)[];
  /** Every <pre> and every <code> that is not in one, in page order. */
  code: Element[];
}

let scanned: Scan | null = null;

function scan(): Scan {
  if (scanned) return scanned;
  const top = document.body ?? document.documentElement;
  const s: Scan = { trees: [top], code: [] };
  const visit = (parent: Element | ShadowRoot, inPre: boolean): void => {
    for (let el = parent.firstElementChild; el; el = el.nextElementSibling) {
      if (isOurs(el)) continue;
      const name = el.localName;
      if (!inPre && (name === "pre" || name === "code")) s.code.push(el);
      const pre = inPre || name === "pre";
      const sr = shadowOf(el);
      if (sr) {
        s.trees.push(sr);
        visit(sr, pre);
      }
      if (el.firstElementChild) visit(el, pre);
    }
  };
  const own = shadowOf(top);
  if (own) {
    s.trees.push(own);
    visit(own, false);
  }
  visit(top, false);
  scanned = s;
  queueMicrotask(() => {
    scanned = null;
  });
  return s;
}

/** The text of the whole page, shadow roots included. */
function pageText(): string {
  return scan()
    .trees.map((tree) => tree.textContent ?? "")
    .join(" ");
}

/**
 * letters() of a text, kept while that text stays the same: on a long conversation it takes milliseconds, and after
 * the address changed it is asked at each tick for seconds (sameConversation).
 */
function keptLetters(): (text: string) => string {
  let kept: { text: string; letters: string } | null = null;
  return (text) => {
    if (kept?.text !== text) kept = { text, letters: letters(text) };
    return kept.letters;
  };
}

const pageLettersOf = keptLetters();
const conversationLettersOf = keptLetters();

/** letters() of the page's text. */
function pageLetters(): string {
  return pageLettersOf(pageText());
}

// ---------------------------------------------------------------------------------------------------------
// The conversation on a page not learned: what is drawn in the column of the input box, outside lists of chats and
// menus. A list of chats names chats by their first message (the instructions) or shows their last one, beside the
// conversation or in a drawer, and not always in a <nav>; a page may keep an old conversation in the page, hidden.

/** Where the conversation is not, whatever is drawn where: menus, lists of chats that say so, the page's code. */
const NOT_CONVERSATION = "script, style, noscript, template, title, nav, aside, [role=navigation], [role=menu], [role=listbox]";

/** The left and right edges of the column the conversation is in: those of the box around the input box. */
type Column = { left: number; right: number };

/** `el` is drawn, and where it has a box, that box is in `column` (a box of no size says nothing). */
function inColumn(el: Element, column: Column | null): boolean {
  if (!isShown(el)) return false;
  if (!column) return true;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return true;
  return r.right > column.left && r.left < column.right;
}

/**
 * `el` may hold the conversation: it and every element around it (through shadow roots) are not NOT_CONVERSATION,
 * are drawn and are in the column. Not `el` alone: a text cut off at the edge of a list of chats has a box as wide as
 * the whole text, out into the column. `known` keeps what was found for the elements around it, for the next one.
 */
function mayHoldConversation(el: Element, column: Column | null, known = new Map<Element, boolean>()): boolean {
  const seen = known.get(el);
  if (seen !== undefined) return seen;
  const parent = parentOf(el);
  const ok = !el.matches(NOT_CONVERSATION) && inColumn(el, column) && (!parent || mayHoldConversation(parent, column, known));
  known.set(el, ok);
  return ok;
}

/** The text of the conversation on a page not learned, shadow roots included. */
function conversationText(column: Column | null): string {
  const parts: string[] = [];
  const known = new Map<Element, boolean>();
  for (const tree of scan().trees) {
    if (tree instanceof ShadowRoot && !mayHoldConversation(tree.host, column, known)) continue;
    const walker = document.createTreeWalker(tree, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (!(n instanceof Element)) return NodeFilter.FILTER_ACCEPT;
        // the elements under one rejected are not looked at
        return n.matches(NOT_CONVERSATION) || !inColumn(n, column) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      },
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) parts.push((n as Text).data);
    parts.push(" ");
  }
  return parts.join("");
}

/** The text node `n` is drawn, in the conversation on a page not learned. */
function textInConversation(n: Text, column: Column | null): boolean {
  const range = document.createRange();
  range.selectNodeContents(n);
  if (!range.getClientRects().length) return false;
  const el = parentOf(n);
  return !!el && mayHoldConversation(el, column);
}

/** Where text is not a message: the page's code, and its menus (a chat list names chats by their first message). */
const NOT_MESSAGES = `${NOT_CONVERSATION}, a`;
/** Text in a message of the conversation: not in NOT_MESSAGES (looked for up to the shadow root it is in). */
function inMessage(n: Node): boolean {
  return !n.parentElement?.closest(NOT_MESSAGES);
}

/** The calls a block holds, as one string to compare. */
const callsOf = (text: string) => JSON.stringify(parseBlock(text).calls.map((c) => [c.tool, c.arguments]));

/**
 * Where the buttons of the input box are: the box around it with its buttons, and a strip above it (a stop button
 * may float over the box). A list of chats beside it is not there, however close.
 */
function buttonZone(ed: Element): { left: number; right: number; top: number; bottom: number } {
  const c = composerRect(ed);
  return { left: c.left - 16, right: c.right + 16, top: c.top - 120, bottom: c.bottom + 16 };
}
const inZone = (r: DOMRect, z: ReturnType<typeof buttonZone>) => r.right > z.left && r.left < z.right && r.bottom > z.top && r.top < z.bottom;

/** Buttons named with "send" that send something else than the message. */
const NOT_THE_MESSAGE = /feedback|report|share|invite|survey|e-?mail|sms|피드백|신고|공유|초대|의견/i;
/** A send button called just that. */
const JUST_SEND = /^\s*(send|submit|send message|send prompt|보내기|전송|제출|메시지 보내기)\s*$/i;

/** Inside these nothing is a button of the input box: code, icons, and what a native button holds. */
const PRUNE_BUTTONS = new Set(["pre", "svg", "button", "select", "textarea"]);

/**
 * A usable button named like `re` near `from`: in its parent, else its grandparent, and so on. For the send
 * button, one called just "Send" goes before one that only has the word in its name, and "Send feedback" and the
 * like are never it.
 */
function buttonNear(from: Element, re: RegExp, not?: RegExp): HTMLElement | null {
  const sending = re === SEND;
  const zone = buttonZone(from);
  let fallback: HTMLElement | null = null;
  let scope: Element | null = from;
  let inner: Element | undefined;
  for (let level = 0; scope && level < 10; level++, inner = scope, scope = parentOf(scope)) {
    // each step looks only at what the last one did not
    for (const el of deepElements(scope, inner, (e) => PRUNE_BUTTONS.has(e.localName))) {
      if (!(el instanceof HTMLElement) || !isButtonish(el)) continue;
      // a custom button element takes clicks on its inner <button>: the inner one is the one to press
      if (shadowOf(el)?.querySelector("button")) continue;
      const name = nameOf(el);
      if (!re.test(name) || (not && not.test(name)) || !usable(el)) continue;
      if (!inZone(el.getBoundingClientRect(), zone)) continue;
      if (!sending) return el;
      if (NOT_THE_MESSAGE.test(name)) continue;
      if (JUST_SEND.test(name)) return el;
      fallback ??= el;
    }
  }
  return fallback;
}

/** Enter as a script presses it (many editors take only the user's own keys); with Ctrl where the page wants it. */
function pressEnter(ed: HTMLElement, mod = false): void {
  for (const type of ["keydown", "keypress", "keyup"]) {
    const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, ctrlKey: mod, bubbles: true, cancelable: true, composed: true };
    ed.dispatchEvent(new KeyboardEvent(type, init));
  }
}

interface Block {
  el: HTMLElement;
  text: string;
}

/** Not shown: a copy of the text kept for copying or for screen readers (a call there is not a second call). */
function hidden(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width <= 2 || r.height <= 2) return true;
  return !el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

/** The nearest drawn element around a hidden one, and the part of it that holds the hidden one. */
function drawnAround(el: Element): { box: Element; part: Element } | null {
  let part = el;
  for (let box = parentOf(el); box; part = box, box = parentOf(box)) if (!hidden(box)) return { box, part };
  return null;
}

/**
 * `box`, the drawn element around the hidden code of a call, shows that call otherwise: Gemini draws JSON as a tree,
 * and keeps its text beside the tree, hidden. It names each tool of the call, and holds little else than the call and
 * its copies.
 */
function showsCall(box: Element, text: string): boolean {
  const { calls } = parseBlock(text);
  if (!calls.length || !(box instanceof HTMLElement) || (box.textContent ?? "").length > 12 * text.length + 400) return false;
  const seen = box.innerText;
  return calls.every((c) => seen.includes(c.tool));
}

/** A call block's text as copying it gives, kept while what the block shows stays the same. */
const callTexts = new WeakMap<Element, { raw: string; text: string }>();

/**
 * The text of a code block; of a call, as copying it gives (no Copy button, no line numbers). Every call block
 * on the page is read at each tick while a reply is awaited: one is worked out again only when it changed.
 */
function blockText(el: Element, text = deepText(el)): string {
  if (!looksLikeCall(text)) return text;
  const known = callTexts.get(el);
  if (known?.raw === text) return known.text;
  const code = codeText(el);
  callTexts.set(el, { raw: text, text: code });
  return code;
}

/**
 * Code blocks in document order, of the whole page or under `root`: <pre>, and <code> of more than one line
 * outside one (scan() and the walk below never go into a <pre>). Of a call whose text is hidden: one where the page
 * draws the call otherwise (showsCall), however many copies of it there are, else none. Where no block holds a call but
 * a call is there: the monospace boxes around it (a page that draws code blocks without <pre> and <code>).
 * `folded` gets the hidden calls that nothing on the page shows, one of each: a tree folded away, an old conversation.
 */
function codeBlocks(root?: Element, folded: Block[] = []): Block[] {
  const top = root ?? document.body ?? document.documentElement;
  const out: Block[] = [];
  let calls = false;
  const covered: (Block & { box: Element })[] = [];
  const take = (el: Element) => {
    const text = el.textContent ?? "";
    if (el.localName === "code" && !text.includes("\n")) return;
    const call = looksLikeCall(text);
    if (call && hidden(el)) {
      const box = drawnAround(el)?.box;
      if (box) covered.push({ el: el as HTMLElement, text: blockText(el, text), box });
      return;
    }
    calls ||= call;
    out.push({ el: el as HTMLElement, text: blockText(el, text) });
  };
  if (!root) for (const el of scan().code) take(el);
  else for (const el of deepElements(root, undefined, (e) => e.localName === "pre")) if (el.localName === "pre" || el.localName === "code") take(el);
  const drawn: Block[] = [];
  const taken: typeof covered = [];
  for (const b of covered) {
    if (out.some((o) => looksLikeCall(o.text) && contains(b.box, o.el))) continue;
    // Gemini has two copies of a call, one beside the tree and one in a part that is hidden whole: a box in the other's
    if (taken.some((t) => squash(t.text) === squash(b.text) && (contains(t.box, b.box) || contains(b.box, t.box)))) continue;
    taken.push(b);
    (showsCall(b.box, b.text) ? drawn : folded).push(b);
  }
  const inOrder = (extra: Block[]) => (extra.length ? [...out, ...extra].sort((a, b) => composedOrder(a.el, b.el)) : out);
  if (calls || drawn.length) return inOrder(drawn);
  const boxes = new Set<Element>();
  for (const n of root ? textNodesWith(root, CALL_KEY) : textNodesIn(scan().trees, CALL_KEY)) {
    let box: Element | null = null;
    for (let a = parentOf(n); a && a !== top; a = parentOf(a)) {
      if (isOurs(a) || a.localName === "pre" || a.localName === "code") {
        box = null;
        break;
      }
      if (isMonospace(a)) box = a;
      else if (box) break;
    }
    if (box) boxes.add(box);
  }
  return inOrder([...boxes].map((el) => ({ el: el as HTMLElement, text: blockText(el) })));
}

/**
 * `blocks` without the hidden copies of a call: a page may keep one beside the block it shows, and Gemini, which shows
 * JSON as a tree, has two copies of its text and shows neither. A call of which no block is shown counts once.
 */
function withoutCopies(blocks: Block[]): Block[] {
  const isCopy = (b: Block) => looksLikeCall(b.text) && hidden(b.el);
  const have = new Set(blocks.filter((b) => !isCopy(b)).map((b) => squash(b.text)));
  return blocks.filter((b) => {
    if (!isCopy(b)) return true;
    const key = squash(b.text);
    if (have.has(key)) return false;
    have.add(key);
    return true;
  });
}

/** What a block's card goes after: the block, or where that is hidden, the part of the drawn box that holds it. */
const besideBlock = (el: Element): Element => (hidden(el) ? (drawnAround(el)?.part ?? el) : el);

interface Expect {
  /** Call blocks on the page by text, and how many of each. */
  before: Map<string, number>;
  /** The code of the calls that was hidden: an old call folded away, and opened again meanwhile, is not the answer. */
  covered: WeakSet<Element>;
  /** Those of them that nothing showed: one that left the page may have been drawn anew, opened. */
  folded: { key: string; el: Element }[];
  /** The last code block on the page: the answer's blocks come after it. */
  last: Element | null;
  /** The message as sent, without whitespace: blocks inside it are not the answer. */
  sent: string;
  at: number;
  sawGenerating: boolean;
  /** When the page last showed that it writes (0: not since the message went out). */
  signAt: number;
  /** The sign of writing was seen off since the message was about to go out: one that shows after that is the page's own. */
  signOff: boolean;
  given?: string;
  /** The user's messages of the learned kind on the page when it went out, and how many. */
  mineBefore: WeakSet<Element>;
  mineCount: number;
  /** The end of the message as written (its last line), to tell where on the page the message ends. */
  end: string;
  /** How often the end of the message was on the page (the input box included) when it went out. */
  tailCount: number;
  /** Since when the end of the message is not on the page after the address changed (0: it is). */
  away: number;
}

/** Where the address of the chat is kept that was left for a new one, for the page that comes when it is loaded anew. */
const LEFT_KEY = "gmb-left";
/** A new chat's first page has no more letters than this where the messages are (a greeting, some suggestions). */
const FEW_LETTERS = 2000;

/** The message not seen again this long after the address changed: it went to another conversation. */
const AWAY_MS = 15_000;
const count = (hay: string, needle: string) => (needle ? hay.split(needle).length - 1 : 0);

export class GenericPage implements Page {
  readonly kind = "generic";
  readonly addressShared = true;
  private ed: HTMLElement | null = null;
  private expecting: Expect | null = null;
  /** Counts the stops: a send still trying when the extension was turned off gives up. */
  private gen = 0;
  /** The last message's reply, taken as finished without a call: watched a while longer (lookLate). */
  private after: { e: Expect; since: number; until: number; lookedAt: number } | null = null;
  /** The end of the last message that went out, letters and digits only: while the page shows it, the conversation is the same. */
  private lastTail = "";
  /**
   * The ends of the last messages that went out in this conversation: while the page shows one of them, the
   * conversation is the same (a virtual list keeps only the last turns, and a short message alone tells little).
   */
  private tails: string[] = [];
  private latest = { sig: "", since: 0 };
  /** When the page began to show its stop button, and when it was last seen: 0 while it is not shown. */
  private generatingSince = 0;
  private generatingAt = 0;
  /** The page's sign of writing was seen to come up after a message went out: it is the page's own. */
  private signProven = false;
  /** When the page was last stopped (the user pressed its stop button, or a program asked for it). */
  private stoppedAt = 0;
  private readonly cards = new Map<Element, Card>();
  private layout: Layout | null = null;
  private prog: Progress | null = null;
  /** The learned messages were seen on this page: where they are not drawn, there are none. */
  private messagesSeen = false;
  /** The New chat button was pressed on this page, or brought it here from another address. */
  private newChatPressed = false;

  constructor() {
    window.addEventListener("focusin", this.onFocus, true);
  }

  private readonly onFocus = timed("focusin", (e: FocusEvent) => {
    const ed = editableOf(deepTarget(e));
    if (ed && this.mayBeTheBox(ed)) this.ed = ed;
  });

  /**
   * The chat's input box can be `ed`: the learned one (or in it) where the page has it; else not a search field,
   * not in a menu, and not a document as tall as the page (an editor beside the chat).
   */
  private mayBeTheBox(ed: HTMLElement): boolean {
    const learned = resolve(this.layout?.input);
    if (learned?.isConnected) return contains(learned, ed) || contains(ed, learned);
    if (ed instanceof HTMLInputElement && ed.type === "search") return false;
    if (/^(combobox|searchbox)$/.test(ed.getAttribute("role") ?? "") || ed.closest("[role=search], nav, [role=navigation], [role=menu]")) return false;
    return ed.getBoundingClientRect().height <= innerHeight * 0.6;
  }

  useLayout(layout: Layout | null): void {
    this.layout = layout;
  }

  progress(): Progress | null {
    return this.prog;
  }

  /** The send button inputArea() found last, for its input box: looked for again when either left the page. */
  private areaSend: { ed: HTMLElement; send: Element } | null = null;

  inputArea(): Element[] {
    const ed = this.editor();
    if (!ed) return [];
    let send = resolve(this.layout?.send);
    if (!send) {
      // the boxes of the status button ask for it at each draw, the picker's at each move of the pointer: a
      // search of its own goes through much of the page
      const last = this.areaSend;
      send = last?.ed === ed && last.send.isConnected ? last.send : buttonNear(ed, SEND, STOP);
      this.areaSend = send ? { ed, send } : null;
    }
    return send ? [ed, send] : [ed];
  }

  /** The input box: the one the user wrote in last, else the learned one, else the last one on the page that one can write in. */
  private editor(): HTMLElement | null {
    // a box hidden or taken away (the page made a new one) is not it any more
    if (this.ed?.isConnected && this.ed.getClientRects().length) return this.ed;
    const learned = resolve(this.layout?.input);
    const box = learned ? editableOf(learned) : null;
    if (box?.getClientRects().length) return (this.ed = box);
    let found: HTMLElement | null = null;
    for (const el of deepElements(document.body ?? document.documentElement)) {
      const box = el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable);
      const ed = box ? editableOf(el) : null;
      if (ed && ed.getClientRects().length && this.mayBeTheBox(ed)) found = ed;
    }
    this.ed = found;
    return found;
  }

  editorText(): string {
    const ed = this.editor();
    return ed ? valueOf(ed) : "";
  }

  async insertAtStart(text: string): Promise<boolean> {
    const ed = this.editor();
    if (!ed) return false;
    if (isProseMirror(ed)) return writeMessage(ed, text, false);
    ed.focus();
    caretToStart(ed);
    return typeText(ed, text);
  }

  async replaceText(text: string): Promise<boolean> {
    const ed = this.editor();
    if (!ed) return false;
    if (isProseMirror(ed)) return writeMessage(ed, text, true);
    ed.focus();
    selectAllIn(ed);
    return typeText(ed, text);
  }

  clear(): void {
    const ed = this.editor();
    if (ed) clearText(ed);
  }

  writing(): boolean {
    return this.isGenerating();
  }

  /**
   * Presses the send button next to the input box; without one, or when it did nothing, Enter in the box.
   * A page that still writes (the reply before, whose call ran meanwhile) is waited for first: it takes no
   * message then, and its sign of writing says nothing about this one.
   */
  async submit(): Promise<boolean> {
    const gen = this.gen;
    const asked = Date.now();
    // the page's editor may take the new text into its own state a moment later
    await sleep(300);
    const ed = this.editor();
    if (!ed) return false;
    // a sign that was never seen to come up after a message is not believed for long (a wrong guess)
    const busyUntil = asked + (this.signProven ? SEND_WAIT_MS : UNPROVEN_SIGN_MS);
    while (this.isGenerating() && Date.now() < busyUntil) {
      // the extension was turned off, or the page was stopped: the message stays in the box
      if (gen !== this.gen || this.stoppedAt >= asked) return false;
      await sleep(200);
    }
    // still shown: it is not the page's sign of writing, and does not tell below that the message went out
    const signStuck = this.isGenerating();
    const start = Date.now();
    // a page learned to send with Ctrl+Enter: the keys the user presses there, before any button
    const keysFirst = this.layout?.sendKey === "mod";
    let clickedAt = 0;
    let enteredAt = 0;
    let modTried = keysFirst;
    let reclicked = false;
    // a page may make a new input box once the message is out
    const went = () => {
      const now = ed.isConnected ? ed : this.editor();
      return !now || valueOf(now) === "" || (!signStuck && this.isGenerating());
    };
    // asked before trying again (it reads the page): a page may clear its box only once its server answered,
    // and then the message on the page tells
    const out = () => went() || this.appeared();
    while (Date.now() - start < SEND_TRY_MS) {
      if (gen !== this.gen || (!clickedAt && !enteredAt && this.stoppedAt >= asked)) return false;
      const now = Date.now();
      if ((clickedAt || enteredAt) && went()) return true;
      if (!clickedAt && !keysFirst) {
        const b = this.sendButton(ed);
        if (b) {
          b.click();
          clickedAt = now;
        }
      } else if (enteredAt && !reclicked && now - (clickedAt || enteredAt) > 4000) {
        // neither the click nor the keys were taken (a dialog came up over the page then): one more click
        if (out()) return true;
        const b = this.sendButton(ed);
        if (b) b.click();
        reclicked = true;
      }
      // Enter when there is no send button, or when the click did nothing (the button is still there, ready):
      // never after a click the page took
      const pressNow = keysFirst || (clickedAt ? now - clickedAt > 1500 && this.sendButton(ed) !== null : now - start > 1000);
      if (!enteredAt && pressNow) {
        if (clickedAt && out()) return true;
        ed.focus();
        pressEnter(ed, modTried);
        enteredAt = now;
      } else if (enteredAt && !modTried && now - enteredAt > 2500 && valueOf(ed) !== "") {
        // Enter alone did nothing (the box still full, not writing): some pages send with Ctrl+Enter.
        // A synthetic Enter adds no new line, so the text goes as it was.
        if (out()) return true;
        ed.focus();
        pressEnter(ed, true);
        modTried = true;
      }
      await sleep(100);
    }
    return out();
  }

  /** The message is on the page now (in a message, not only in the input box). */
  private appeared(): boolean {
    const e = this.expecting;
    if (!e) return false;
    if (this.layout?.mine) return this.turns().some((x) => x.mine && !e.mineBefore.has(x.el) && letters(deepText(x.el)).includes(this.lastTail));
    return count(pageLetters(), this.lastTail) > e.tailCount;
  }

  isSendKey(e: KeyboardEvent): boolean {
    // a page that sends with Ctrl+Enter makes a new line with Enter alone
    if (this.layout?.sendKey === "mod" && !e.ctrlKey && !e.metaKey) return false;
    const ed = editableOf(deepTarget(e));
    if (!ed || !this.mayBeTheBox(ed)) return false;
    this.ed = ed;
    return valueOf(ed) !== "";
  }

  /** The send button: the learned one (while it sends), else one named like it near the input box. */
  private sendButton(ed: HTMLElement): HTMLElement | null {
    const learned = resolve(this.layout?.send);
    if (learned instanceof HTMLElement) return usable(learned) && !this.isGenerating() ? learned : null;
    return buttonNear(ed, SEND, STOP);
  }

  /** The click went to `learned` (or to the button around it). */
  private clickedOn(e: MouseEvent, learned: Element | null): boolean {
    if (!learned) return false;
    const b = buttonOf(e);
    const target = b ?? deepTarget(e);
    return !!target && (contains(learned, target) || (!!b && contains(b, learned)));
  }

  isSendClick(e: MouseEvent): boolean {
    if (this.editorText() === "") return false;
    if (this.clickedOn(e, resolve(this.layout?.send)) && !this.isGenerating()) return true;
    const b = buttonOf(e);
    if (!b) return false;
    const name = nameOf(b);
    return SEND.test(name) && !STOP.test(name);
  }

  isStopClick(e: MouseEvent): boolean {
    const l = this.layout;
    if ((this.clickedOn(e, resolve(l?.busy?.at)) || this.clickedOn(e, resolve(l?.send))) && this.isGenerating()) return true;
    const b = buttonOf(e);
    return !!b && STOP.test(nameOf(b));
  }

  noteStop(): void {
    this.stoppedAt = Date.now();
  }

  /** The button near the input box that is called so; else what the page shows only while it writes, or its send button turned into one. */
  pressStop(): boolean {
    if (!this.isGenerating()) return false;
    const ed = this.editor();
    const named = ed && buttonNear(ed, STOP);
    const l = this.layout;
    const sign = resolve(l?.busy?.at);
    // a send button that is one still would send what the user has in the box
    const send = this.editorText() === "" ? resolve(l?.send) : null;
    const b = named ?? [sign, send].find((x) => x instanceof HTMLElement && pressableKind(x) && canPress(x));
    if (!b) return false;
    (pressable(b) as HTMLElement).click();
    return true;
  }

  replySoFar(): string | null {
    const reply = this.expecting && this.awaitedByLayout(this.expecting).reply;
    return reply ? textOf(reply) : null;
  }

  /** By the learned writing indicator where the page has it; else a stop button near the input box. */
  private isGenerating(): boolean {
    const learned = busyNow(this.layout?.busy);
    if (learned !== undefined) return learned;
    const ed = this.editor();
    return !!ed && buttonNear(ed, STOP) !== null;
  }

  address(): string {
    return location.pathname + location.search;
  }

  chatKey(address = this.address()): string {
    return address;
  }

  /**
   * A new chat often gets its address only once the answer is being written; another chat opened from the list
   * changes the address too. The same conversation still shows the message that went out.
   */
  sameConversation(): boolean {
    const known = this.tails.filter((t) => t.length >= 8);
    if (!known.length) return false;
    // what the page does not show, the conversation does not either: the page's text is far quicker to read
    const page = pageLetters();
    if (!known.some((t) => page.includes(t))) return false;
    const text = this.conversationLetters();
    return known.some((t) => text.includes(t));
  }

  /** The messages of the learned kinds that are drawn; none where the page was not learned. */
  private shownMessages(): Element[] {
    return this.turns()
      .map((x) => x.el)
      .filter(isShown);
  }

  /**
   * The messages of the conversation, where the page was learned: the user's messages and the replies of the
   * learned kinds that are drawn. None in a new chat, where the learned input box is (its first page may be built
   * otherwise, the learned list not on it). Null where the page was not learned, and where it shows neither those
   * messages nor that input box: it changed since it was learned, and the conversation is guessed.
   */
  private learnedMessages(): Element[] | null {
    if (!this.layout?.reply) return null;
    const shown = this.shownMessages();
    return shown.length || resolve(this.layout.input) ? shown : null;
  }

  /** The column of the input box, for the conversation on a page not learned. */
  private column(): Column | null {
    const ed = this.editor();
    if (!ed) return null;
    const r = composerRect(ed);
    return r.width ? { left: r.left, right: r.right } : null;
  }

  /** letters() of the conversation: its learned messages, else the text conversationText() finds. */
  private conversationLetters(): string {
    const learned = this.learnedMessages();
    const text = learned ? learned.map((el) => deepText(el)).join(" ") : conversationText(this.column());
    return conversationLettersOf(text);
  }

  givenKey(): string | null {
    return location.host + this.address();
  }

  /**
   * The instructions in a message of the conversation: in one of its learned messages, else drawn whole in the
   * conversation (not in a list of chats or a card that names a chat by its first message, nor in an old
   * conversation kept hidden).
   */
  instructionsOnPage(): boolean {
    const learned = this.learnedMessages();
    if (learned) return learned.some((el) => deepText(el).includes(MARK.instructions));
    const column = this.column();
    // their first line and their last: a title or a card of a chat shows only the start of its first message
    const shown = (mark: string) => textNodesIn(scan().trees, mark).some((n) => inMessage(n) && textInConversation(n, column));
    return shown(MARK.instructions) && shown(MARK.instructionsEnd);
  }

  expect(text: string, given?: string): void {
    this.after = null;
    const mine = this.turns().flatMap((x) => (x.mine ? [x.el] : []));
    // a box with code blocks holds the message without their fences, and so does the page once it went out
    const ed = this.editor();
    const inBlocks = ed && isProseMirror(ed) && ed.querySelector("pre") ? ed : null;
    if (inBlocks) text = valueOf(inBlocks);
    this.lastTail = ((inBlocks && letters(lastPart(inBlocks))) || letters(text)).slice(-60);
    this.tails = [...this.tails.slice(-2), this.lastTail];
    const end = (text.trim().split("\n").at(-1) ?? "").trim().slice(-40);
    this.expecting = {
      ...this.baseline(),
      sent: squash(text),
      at: Date.now(),
      sawGenerating: false,
      signAt: 0,
      signOff: !this.isGenerating(),
      given,
      mineBefore: new WeakSet(mine),
      mineCount: mine.length,
      end,
      tailCount: this.layout?.mine ? 0 : count(pageLetters(), this.lastTail),
      away: 0,
    };
    this.latest = { sig: "", since: Date.now() };
    dbg("expecting", this.expecting.before.size, this.expecting.last?.localName);
  }

  /**
   * Known only where the page was learned: none of the learned messages is drawn. That no other messages are there, of
   * a page that changed since, is told by messages of the learned kinds seen before, or by the learned input box; a new
   * chat's first page may have another one, and then by the New chat button pressed and little text on the page.
   */
  empty(): boolean {
    if (!this.layout?.reply || !this.editor()) return false;
    if (this.shownMessages().length) {
      this.messagesSeen = true;
      return false;
    }
    return this.messagesSeen || resolve(this.layout.input) !== null || (this.newChatPressed && letters(conversationText(this.column())).length <= FEW_LETTERS);
  }

  async newChat(opened: boolean, may: () => boolean): Promise<NewChat> {
    // at the same address, the page loaded anew may be the old chat, its messages still to come
    const from = sessionStorage.getItem(LEFT_KEY);
    sessionStorage.removeItem(LEFT_KEY);
    if (opened && from !== null && from !== this.address()) this.newChatPressed = true;
    if (!opened) {
      const b = newChatButton(this.layout, this.shownMessages());
      // an empty chat is opened anew too, where the page lets it: that it is empty is less sure here than on Gemini
      const empty = this.empty();
      if (b && canPress(b)) {
        if (!may()) return "held";
        this.newChatPressed = true;
        sessionStorage.setItem(LEFT_KEY, this.address());
        (pressable(b) as HTMLElement).click();
      } else if (!empty) return b || this.layout?.newChat ? "hidden" : "noButton";
    }
    const open = await untilEmpty(() => this.empty(), may);
    sessionStorage.removeItem(LEFT_KEY);
    return open ? "open" : may() ? "failed" : "held";
  }

  unexpect(): void {
    this.expecting = null;
    this.prog = null;
  }

  /** The user's messages and the replies in the list, in page order, by the learned kinds; none when not learned. */
  private turns(): { mine: boolean; el: Element }[] {
    const l = this.layout;
    if (!l?.reply) return [];
    const out: { mine: boolean; el: Element }[] = [];
    // the outermost ones only: nothing under one found is looked at
    for (const el of deepElements(resolve(l.list) ?? document.body ?? document.documentElement, undefined, (e) => e === out.at(-1)?.el)) {
      const mine = !!l.mine && matchesPattern(el, l.mine);
      if (mine || matchesPattern(el, l.reply)) out.push({ mine, el });
    }
    return out;
  }

  /**
   * The answer by the learned kinds: the reply right after the user's message that holds the end of what went
   * out (else after a message that came after the ones there were). `learned` is false where the page has none of
   * the learned kinds (then the extension guesses).
   */
  private awaitedByLayout(e: Expect): { learned: boolean; reply: Element | null } {
    const turns = this.turns();
    if (!turns.length) return { learned: false, reply: null };
    // a message there before the send is not it (the same short message sent twice), unless the page draws its
    // messages anew (then there are more of them now)
    const mine = turns.flatMap((x, i) => (x.mine ? [i] : []));
    const more = mine.length > e.mineCount;
    const isNew = (i: number) => !e.mineBefore.has(turns[i].el) || more;
    let at = -1;
    for (let i = turns.length - 1; i >= 0 && at < 0; i--) if (turns[i].mine && isNew(i) && letters(deepText(turns[i].el)).includes(this.lastTail)) at = i;
    if (at < 0 && more && !e.mineBefore.has(turns[mine.at(-1) as number].el)) at = mine.at(-1) as number;
    const next = at >= 0 ? turns[at + 1] : undefined;
    return { learned: true, reply: next && !next.mine ? next.el : null };
  }

  /** The code blocks of a reply: of the learned kind, else <pre> and <code> of more than one line. */
  private blocksIn(reply: Element): Block[] {
    const kind = this.layout?.code;
    if (!kind) return codeBlocks(reply);
    return withoutCopies(findAll(kind, reply).map((el) => ({ el: el as HTMLElement, text: blockText(el) })));
  }

  /** What is on the page now: none of it is the answer. */
  private baseline(): Pick<Expect, "before" | "covered" | "folded" | "last"> {
    const before = new Map<string, number>();
    const folded: Block[] = [];
    const all = codeBlocks(undefined, folded);
    for (const b of all) {
      if (!looksLikeCall(b.text)) continue;
      const key = squash(b.text);
      before.set(key, (before.get(key) ?? 0) + 1);
    }
    const covered = new WeakSet(scan().code.filter((el) => looksLikeCall(el.textContent ?? "") && hidden(el)));
    return { before, covered, folded: folded.map((b) => ({ key: squash(b.text), el: b.el })), last: all.at(-1)?.el ?? null };
  }

  /** The call blocks that turned up since the message went out. */
  private fresh(e: Expect): Block[] {
    const seen = new Map<string, number>();
    const out: Block[] = [];
    // the last block of before may have been drawn anew: then only the counts tell
    let after = !e.last?.isConnected;
    let end: Node | null | undefined;
    for (const b of codeBlocks()) {
      if (b.el === e.last) {
        after = true;
        continue;
      }
      if (!looksLikeCall(b.text)) continue;
      const key = squash(b.text);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      const old = (e.before.get(key) ?? 0) + e.folded.filter((f) => f.key === key && !f.el.isConnected).length;
      if (e.covered.has(b.el) || !after || n <= old) continue;
      if (e.sent.includes(key)) {
        // the same text as in the message (its example): not an answer where it is in the message, before its end
        // the last place the message's end is, in the page's order (its trees are listed one after the other)
        end ??= e.end ? (textNodesIn(scan().trees, e.end).filter(inMessage).sort(composedOrder).at(-1) ?? null) : null;
        if (!end || composedOrder(b.el, end) < 0) continue;
      }
      out.push(b);
    }
    return out;
  }

  /**
   * The answer's call blocks: every call block in the learned reply (the message's own blocks are in the message),
   * else those that turned up since the message went out. `learned` and `reply` as awaitedByLayout gives them.
   */
  private answer(e: Expect): { learned: boolean; reply: Element | null; blocks: Block[] } {
    const { learned, reply } = this.awaitedByLayout(e);
    const blocks = learned ? (reply ? this.blocksIn(reply).filter((b) => looksLikeCall(b.text)) : []) : this.fresh(e);
    return { learned, reply, blocks };
  }

  /**
   * A reply taken as finished without a call (it stood still) may have only paused: a call that turns up in it
   * afterwards is waited for as if the reply had not finished.
   */
  private lookLate(): void {
    const a = this.after;
    if (!a) return;
    const now = Date.now();
    // it reads the whole page: not at every tick, for the minutes this goes on
    if (now - a.lookedAt < LATE_LOOK_MS) return;
    a.lookedAt = now;
    // the page still shows that it writes (a model that thinks for minutes before it writes its call): watched on
    if (now - a.since < SIGN_MAX_MS && this.isGenerating()) a.until = Math.max(a.until, now + LATE_CALL_MS);
    if (now > a.until) {
      this.after = null;
      return;
    }
    if (!this.answer(a.e).blocks.length) return;
    dbg("a call after the reply looked finished");
    this.after = null;
    this.expecting = { ...a.e, sawGenerating: false, signAt: now };
    this.latest = { sig: "", since: now };
  }

  tick(active: boolean, busy: boolean): Finished | null {
    if (this.cards.size) this.keepCards(busy);
    if (!this.expecting && this.after && active && !busy) this.lookLate();
    const e = this.expecting;
    if (!e || !active) {
      this.prog = null;
      return null;
    }
    const now = Date.now();
    if (e.away) {
      // the address changed and the message is not on the page: nothing here is its answer, unless it shows up
      // (a new chat that got its address before it drew the message)
      if (this.sameConversation()) e.away = 0;
      else {
        if (now - e.away > AWAY_MS) {
          problem("The page went to another address, and the message sent is not on it: the bridge stopped waiting for its reply.");
          this.expecting = null;
        }
        this.prog = null;
        return null;
      }
    }
    const generating = this.isGenerating();
    if (generating) {
      e.sawGenerating = true;
      e.signAt = now;
      if (e.signOff) this.signProven = true;
      this.generatingSince ||= now;
    } else {
      e.signOff = true;
      this.generatingSince = 0;
    }
    const { learned, reply, blocks } = this.answer(e);
    // with the learned reply, its whole text tells whether it is still written
    // guessing, with nothing seen that shows the page writing: only the page as a whole standing still tells
    const blind = !learned && !e.sawGenerating && !blocks.length;
    const sig = (reply ? `${squash(deepText(reply))}\u0001` : "") + blocks.map((b) => b.text).join("\u0000") + (blind ? `\u0002${pageText().length}` : "");
    const changed = sig !== this.latest.sig;
    if (changed) this.latest = { sig, since: now };
    // the page's sign that it writes holds the reply back while it is to be believed (waiting.ts): one that came
    // up after the message went out for as long as it shows and the answer moves, one that was there before
    // (a wrong guess) only briefly
    const writing = signHolds({ shown: generating, cameAfter: e.signOff, shownFor: generating ? now - this.generatingSince : 0, still: now - this.latest.since, calls: blocks.length > 0 });
    if (writing) this.generatingAt = now;
    this.prog = { writing, replySeen: learned ? !!reply : blocks.length > 0, calls: blocks.length, how: learned ? "learned" : "guessed" };
    for (const b of blocks) this.show(b, "waiting");
    if (changed) return null;
    // unchanged since the blocks last changed, and since the page stopped writing: a page may draw the code blocks
    // of a reply only as it finishes it
    const quiet = now - Math.max(this.latest.since, this.generatingAt);
    if (!blocks.length) {
      // an answer without a call: done once the page stopped writing (seen only when it shows that it writes); a
      // learned reply on a page without a learned indicator, once it stood still for a while
      // (a call that comes after a pause is still taken: see lookLate)
      const stillLong = (!!reply && !this.layout?.busy && quiet > NO_INDICATOR_STABLE_MS) || (blind && quiet > NO_INDICATOR_STABLE_MS);
      if ((e.sawGenerating && !writing && quiet > STABLE_MS && (!learned || reply)) || stillLong) {
        dbg("answer without calls");
        this.after = { e, since: now, until: now + LATE_CALL_MS, lookedAt: now };
        this.unexpect();
        return { items: () => [], text: () => (reply ? textOf(reply) : null), present: () => true, given: e.given };
      }
      // counted from the last sign of the answer (the page changed, or showed that it writes), not from the send
      if (waitedOut(now, e.at, this.latest.since, e.signAt)) {
        problem(
          `No reply to the message was found: nothing of it showed for ${Math.round(EXPECT_IDLE_MS / 60_000)} minutes (${Math.round((now - e.at) / 60_000)} minutes after it was sent), and the bridge stopped waiting for it. Learning the page may help.`,
        );
        this.expecting = null;
      }
      return null;
    }
    if (busy || writing) return null;
    const unreadable = blocks.some((b) => parseBlock(b.text).problems.length);
    if (quiet < (unreadable ? UNREADABLE_STABLE_MS : STABLE_MS)) return null;
    this.unexpect();
    dbg("reply finished", blocks.length, learned ? "learned" : "guessed");
    return {
      items: () => {
        const items: Item[] = [];
        for (const b of blocks) {
          const card = this.show(b, "live");
          const parsed = parseBlock(b.text);
          if (parsed.calls.length || parsed.problems.length) items.push({ card, ...parsed });
        }
        return items;
      },
      text: () => (reply ? textOf(reply) : null),
      present: () => true,
      given: e.given,
    };
  }

  /**
   * A page that draws its messages anew takes the cards away with the old blocks. While the calls run, their
   * cards (with Run, and the progress) go under the new block of the same text; afterwards they are let go.
   */
  private keepCards(busy: boolean): void {
    const lost = [...this.cards].filter(([el]) => !el.isConnected);
    if (!lost.length) return;
    if (!busy) {
      for (const [el, card] of lost) {
        card.drop();
        this.cards.delete(el);
      }
      return;
    }
    const live = lost.filter(([, card]) => card.mode === "live");
    if (!live.length) return;
    // the replies' blocks of the learned kind; where none are (or none is learned), the page's
    const learned = this.layout?.code ? this.turns().flatMap((x) => (x.mine ? [] : this.blocksIn(x.el))) : [];
    const free = (learned.length ? learned : codeBlocks()).filter((b) => !this.cards.has(b.el) && looksLikeCall(b.text));
    for (const [el, card] of live) {
      // the same calls: the page may draw the finished block otherwise (a heading, a Copy button), not word for word
      const text = squash(card.text);
      const calls = callsOf(card.text);
      let i = free.findIndex((b) => squash(b.text) === text);
      if (i < 0) i = free.findIndex((b) => callsOf(b.text) === calls);
      // none like it: under the last call block, so that Run and Deny stay where they can be pressed
      if (i < 0) i = free.length - 1;
      if (i < 0) continue;
      const [b] = free.splice(i, 1);
      this.cards.delete(el);
      this.cards.set(b.el, card);
      card.placeAfter(besideBlock(b.el));
    }
  }

  /** The card under a block; a block still being written is parsed again when it grows. */
  private show(b: Block, mode: "waiting" | "live"): Card {
    let card = this.cards.get(b.el);
    if (!card) {
      card = new Card();
      this.cards.set(b.el, card);
    }
    card.placeAfter(besideBlock(b.el));
    // its rows wait until the bridge handles the calls (and sets them itself)
    card.showBlock(b.text, mode, "waiting");
    return card;
  }

  otherConversation(): void {
    this.after = null;
    // what went out before went to the other conversation; the last message may yet show up here
    this.tails = this.expecting ? [this.lastTail] : [];
    for (const c of this.cards.values()) c.drop();
    this.cards.clear();
    // another chat brings its own blocks along, and those are not the answer (it may yet come: the message may
    // not have been on the page yet); nothing counts until the message is seen there
    if (this.expecting) Object.assign(this.expecting, this.baseline(), { away: Date.now() });
  }

  stop(): void {
    this.gen++;
    this.expecting = null;
    this.after = null;
    this.prog = null;
    window.removeEventListener("focusin", this.onFocus, true);
    for (const c of this.cards.values()) c.drop();
    this.cards.clear();
  }
}
