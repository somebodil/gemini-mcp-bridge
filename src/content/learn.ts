// Learning a chat page the extension does not know. The user sends one test message while the extension only
// watches (no instructions go along, no call runs). The message asks for a code block holding a random word:
//  - the word in a text with the start of the message is the user's message as the page shows it,
//  - the word anywhere else is the reply's code block; going up from the two, the elements just below the
//    one that holds both are the message and the reply, and the scrolling element around them is the list,
//  - the buttons near the input box are looked at every few tenths of a second: the one that looked different
//    from just after the message went out until the reply was finished is the writing indicator (most often the
//    send button turned into a stop button), and the button the user clicked to send is the send button.
// The user stops the learning; what it found is kept for the site (layout.ts) and shown on the page.

import { t } from "../shared/i18n.ts";
import {
  busyNow,
  contains,
  deepText,
  findAll,
  letters,
  locatorOf,
  lookOf,
  nameOnly,
  patternOf,
  resolve,
  ROLES,
  textNodesWith,
  type Layout,
  type Locator,
  type Role,
} from "./layout.ts";
import { buttonAt, newChatButton, pressable } from "./new-chat.ts";
import { buttonOf, composerOf, deepElements, deepTarget, editableOf, fromOurs, isButtonish, isOurs, isShown, nameOf, parentOf, plainEnter, selectAllIn, SEND, short, STOP, typeText, valueOf } from "./page.ts";
import { timed } from "./perf.ts";

const TICK_MS = 300;
/** The reply's text unchanged this long, and the indicator back: the reply is finished. */
const QUIET_MS = 2000;
/** Without an indicator that changed back: the reply's text unchanged this long. */
const QUIET_NO_INDICATOR_MS = 4000;
/** The writing indicator changes within this time after the message went out. */
const BUSY_START_MS = 5000;
/** A click after which the input box still holds the test message this long did not send it. */
const SEND_CONFIRM_MS = 10_000;

type Step = "input" | "send" | "busy" | "mine" | "reply" | "code" | "end" | "newChat";
const STEPS: readonly Step[] = ["input", "send", "busy", "mine", "reply", "code", "end", "newChat"];
/** "without": a part that can be done without (EXTRA_ROLES) is not known. */
export type Found = "ok" | "unsure" | "missing" | "without";

export interface RoleResult {
  role: Role;
  found: Found;
  el: Element | null;
  note?: string;
}

export interface LearnResult {
  /** Null when nothing worth keeping was found. */
  layout: Layout | null;
  roles: RoleResult[];
}

export interface LearnView {
  /** skip: not seen, and learning was complete without it (a page that shows nothing while it writes). */
  steps: { step: Step; state: "todo" | "now" | "done" | "skip"; detail?: string }[];
  /** Everything was seen: the user can stop. */
  complete: boolean;
}

interface Sample {
  t: number;
  looks: Map<string, string>;
}

interface Sent {
  at: number;
  /** What the user clicked to send; null for Enter. */
  button: Element | null;
  /** The looks of the buttons near the input box at that moment. */
  before: Map<string, string>;
  /** Sent with Ctrl+Enter (Cmd+Enter). */
  mod?: boolean;
}

interface Parts {
  mine: Element;
  reply: Element;
  lca: Element;
  code: Element | null;
  /** The code block is a <pre>: sure. */
  codeSure: boolean;
  /** Found from the random word in both (not from the message's next sibling). */
  sure: boolean;
}

interface Busy {
  key: string;
  look: string;
  start: number;
  /** It looked different again later: the page stopped writing. */
  ended: boolean;
}

/** Buttons near `from`: in its parent, its grandparent and so on, nearest first. */
function buttonsNear(from: Element, max = 60): Element[] {
  const out = new Set<Element>();
  // four levels up, and on to the box that holds the input box and its buttons: an input box may sit deep inside
  // it (Gemini's), with the send and stop buttons beside the outer layers
  const top = composerOf(from);
  let reached = top === from;
  let scope: Element | null = from;
  let inner: Element | undefined;
  for (let level = 0; scope && (level < 4 || !reached) && out.size < max; level++, inner = scope, scope = parentOf(scope)) {
    for (const el of deepElements(scope, inner)) {
      if (isButtonish(el)) out.add(el);
      if (out.size >= max) break;
    }
    if (scope === top) reached = true;
  }
  return [...out];
}

/** What a click went to when it is not a button: the outermost element around it with a pointer cursor. */
function clickableOf(e: MouseEvent): Element | null {
  let found: Element | null = null;
  let el = deepTarget(e);
  for (let i = 0; el && i < 6; i++, el = parentOf(el)) {
    if (getComputedStyle(el).cursor === "pointer") found = el;
    else if (found) break;
  }
  return found;
}

/** `el` and the elements around it, up to the document, through shadow roots. */
function chain(el: Element): Element[] {
  const out: Element[] = [];
  for (let cur: Element | null = el; cur; cur = parentOf(cur)) out.push(cur);
  return out;
}

function sameLooks(a: Sample, b: Sample): boolean {
  if (a.looks.size !== b.looks.size) return false;
  for (const [k, v] of a.looks) if (b.looks.get(k) !== v) return false;
  return true;
}

export class Learner {
  readonly nonce: string;
  readonly message: string;
  /** The first letters of the message: the text that holds the word next to them is the user's message. */
  private readonly head: string;
  /** Letters of the JSON the reply should hold. */
  private readonly json: string;
  private input: HTMLElement | null = null;
  private inputLoc: Locator | null = null;
  private attempt: Sent | null = null;
  private sent: Sent | null = null;
  private samples: Sample[] = [];
  private readonly elements = new Map<string, Element>();
  private readonly locators = new Map<string, Locator>();
  private mineSeen = false;
  private parts: Parts | null = null;
  private newChat: Element | null = null;
  private replyText = "";
  private replyChangedAt = 0;
  private complete = false;
  private stopped = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly onChange: () => void;
  private lastView = "";

  constructor(onChange: () => void) {
    this.onChange = onChange;
    const rnd = crypto.getRandomValues(new Uint32Array(2));
    this.nonce = `q${rnd[0].toString(36)}${rnd[1].toString(36)}`.slice(0, 10);
    const json = `{"gmb_test": "${this.nonce}"}`;
    this.message = t("learnMessage", { json });
    this.head = letters(this.message).slice(0, 20);
    this.json = letters(json);
    window.addEventListener("focusin", this.onFocus, true);
    window.addEventListener("click", this.onClick, true);
    window.addEventListener("keydown", this.onKey, true);
    this.timer = setInterval(timed("learn.tick", () => this.tick()), TICK_MS);
  }

  // -------------------------------------------------------------------------------------------------------
  // The user's steps

  private readonly onFocus = timed("learn.focusin", (e: FocusEvent) => {
    if (!e.isTrusted || this.sent || this.attempt || fromOurs(e)) return;
    const ed = editableOf(deepTarget(e));
    if (ed) setTimeout(() => this.useInput(ed), 0);
  });

  /** The box the user clicked is the input box: the test message goes in, in place of what was there. */
  private useInput(ed: HTMLElement): void {
    // not while a message is going out: the page empties the box before the next tick sees it went
    if (this.stopped || this.sent || this.attempt) return;
    if (ed !== this.input || !valueOf(ed).includes(this.nonce)) {
      this.input = ed;
      this.inputLoc = locatorOf(ed);
      ed.focus();
      selectAllIn(ed);
      typeText(ed, this.message);
    }
    this.changed();
  }

  private inputNow(): HTMLElement | null {
    if (this.input?.isConnected) return this.input;
    const el = resolve(this.inputLoc ?? undefined);
    return el instanceof HTMLElement ? el : null;
  }

  /** The input box the user chose, with the button that sent the test message; null before one was chosen. */
  inputArea(): Element[] | null {
    const box = this.inputNow();
    if (!box) return null;
    const b = this.attempt?.button ?? this.sent?.button;
    return b?.isConnected ? [box, b] : [box];
  }

  private holdsMessage(): boolean {
    const box = this.inputNow();
    return !!box && valueOf(box).includes(this.nonce);
  }

  private readonly onClick = timed("learn.click", (e: MouseEvent) => {
    if (!e.isTrusted || this.sent || fromOurs(e)) return;
    const ed = editableOf(deepTarget(e));
    if (ed) {
      if (!this.input) this.useInput(ed);
      return;
    }
    if (!this.holdsMessage()) return;
    const hit = buttonOf(e) ?? clickableOf(e);
    const b = hit && pressable(hit);
    // in the capture phase, before the page does anything: how the buttons look before the message goes
    if (b) this.attempt = { at: Date.now(), button: b, before: this.sample().looks };
  });

  private readonly onKey = timed("learn.keydown", (e: KeyboardEvent) => {
    if (!e.isTrusted || !plainEnter(e) || this.sent) return;
    const ed = editableOf(deepTarget(e));
    if (!ed || ed !== this.inputNow() || !this.holdsMessage()) return;
    this.attempt = { at: Date.now(), button: null, before: this.sample().looks, mod: e.ctrlKey || e.metaKey };
  });

  // -------------------------------------------------------------------------------------------------------
  // Watching

  private sample(): Sample {
    const looks = new Map<string, string>();
    const box = this.inputNow();
    if (box) {
      // the button the user sent with, also when it is farther from the box than the others looked at
      const pressed = (this.sent ?? this.attempt)?.button;
      const near = buttonsNear(box);
      for (const b of pressed && !near.includes(pressed) ? [...near, pressed] : near) {
        const loc = locatorOf(b);
        const key = loc.join(" | ");
        this.locators.set(key, loc);
        this.elements.set(key, b);
        looks.set(key, lookOf(b));
      }
    }
    return { t: Date.now(), looks };
  }

  private tick(): void {
    if (this.stopped || this.complete) return;
    const now = Date.now();
    if (this.attempt && !this.sent) {
      // it went when the box let go of the message, or the message is on the page
      if (!this.holdsMessage() || this.leaves().mine.length) {
        this.sent = this.attempt;
        this.attempt = null;
      } else if (now - this.attempt.at > SEND_CONFIRM_MS) this.attempt = null;
    }
    if (this.sent) {
      // a look that stays the same is kept as two samples (enough to tell that it stayed): a box left open does
      // not grow without end
      const s = this.sample();
      const n = this.samples.length;
      if (!(n >= 2 && sameLooks(s, this.samples[n - 1]) && sameLooks(s, this.samples[n - 2]))) this.samples.push(s);
      this.scan(now);
      if (this.finished(now)) this.complete = true;
    }
    this.changed();
  }

  /** Where the random word is on the page, outside the input box: in the user's message, and elsewhere. */
  private leaves(): { mine: Element[]; replies: Element[] } {
    const mine: Element[] = [];
    const replies: Element[] = [];
    const box = this.inputNow();
    for (const n of textNodesWith(document.body ?? document.documentElement, this.nonce)) {
      const p = parentOf(n);
      if (!p || (box && contains(box, p)) || p.getClientRects().length === 0) continue;
      const isMine = letters(n.data).includes(this.head) || letters(deepText(p)).includes(this.head);
      (isMine ? mine : replies).push(p);
    }
    return { mine, replies };
  }

  private scan(now: number): void {
    const { mine, replies } = this.leaves();
    if (mine.length) this.mineSeen = true;
    let parts: Parts | null = null;
    // the pair whose common element is the deepest: a copy of the message elsewhere (a title) is not the message
    let best = -1;
    for (const m of mine) {
      for (const r of this.ranked(replies)) {
        const p = this.partsOf(m, r);
        if (!p) continue;
        const depth = chain(p.lca).length;
        if (depth > best) {
          best = depth;
          parts = p;
        }
        break;
      }
    }
    if (!parts && mine.length && !replies.length) parts = this.nextSibling(mine.at(-1) as Element);
    if (!parts) return;
    this.parts = parts;
    const text = letters(deepText(parts.reply));
    if (text !== this.replyText) {
      this.replyText = text;
      this.replyChangedAt = now;
    }
  }

  /** The word in a code block first. */
  private ranked(replies: Element[]): Element[] {
    const inCode = (el: Element) => chain(el).slice(0, 5).some((a) => a.localName === "pre" || a.localName === "code");
    return [...replies.filter(inCode), ...replies.filter((r) => !inCode(r))];
  }

  private partsOf(mineLeaf: Element, replyLeaf: Element): Parts | null {
    const mineChain = chain(mineLeaf);
    const replyChain = chain(replyLeaf);
    const inMine = new Set(mineChain);
    const li = replyChain.findIndex((el) => inMine.has(el));
    if (li <= 0) return null;
    const lca = replyChain[li];
    const reply = replyChain[li - 1];
    const mine = mineChain[mineChain.indexOf(lca) - 1];
    if (!mine) return null;
    // the code block: a <pre> around the word, else the largest element around it that holds little more
    let pre: Element | null = null;
    let box: Element | null = null;
    const bound = this.json.length + 40;
    for (let i = 0; i < li - 1; i++) {
      const el = replyChain[i];
      if (letters(deepText(el)).length > bound) break;
      box = el;
      if (!pre && el.localName === "pre") pre = el;
    }
    return { mine, reply, lca, code: pre ?? box, codeSure: !!pre, sure: true };
  }

  /** The word is only in the user's message (the reply did not repeat it): the reply is what comes after it. */
  private nextSibling(mineLeaf: Element): Parts | null {
    let el: Element | null = mineLeaf;
    for (let i = 0; el && i < 8; i++, el = parentOf(el)) {
      let sib = el.nextElementSibling;
      while (sib && (isOurs(sib) || !letters(deepText(sib)))) sib = sib.nextElementSibling;
      const lca = parentOf(el);
      if (sib && lca) {
        const pre = [...deepElements(sib)].find((x) => x.localName === "pre") ?? null;
        return { mine: el, reply: sib, lca, code: pre, codeSure: false, sure: false };
      }
    }
    return null;
  }

  /** Elements near the input box that looked different from just after the message went out. */
  private busyCandidates(): Busy[] {
    const sent = this.sent;
    if (!sent || !this.samples.length) return [];
    const out: Busy[] = [];
    const keys = new Set<string>();
    for (const s of this.samples) for (const k of s.looks.keys()) keys.add(k);
    const last = this.samples.length - 1;
    for (const key of keys) {
      const el = this.elements.get(key);
      // a button in a message (copy, like) comes and stays: not the page's state
      if (el && this.parts && (contains(this.parts.reply, el) || contains(this.parts.mine, el))) continue;
      const looks = this.samples.map((s) => s.looks.get(key) ?? "absent");
      const look0 = sent.before.get(key) ?? "absent";
      for (let i = 0; i <= last; ) {
        let j = i;
        while (j < last && looks[j + 1] === looks[i]) j++;
        const start = this.samples[i].t;
        if (start - sent.at > BUSY_START_MS) break;
        if (looks[i] !== look0 && j > i) {
          out.push({ key, look: looks[i], start, ended: j < last });
          break;
        }
        i = j + 1;
      }
    }
    const rank = (b: Busy) => [
      b.ended ? 0 : 1,
      STOP.test(b.look) ? 0 : 1,
      b.look === "absent" || b.look === "hidden" ? 1 : 0,
      sent.button && this.elements.get(b.key) === sent.button ? 0 : 1,
      b.start,
    ];
    return out.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    });
  }

  /**
   * The writing indicator: a look that came and went. One that has not gone back yet only while the reply may
   * still be written and it is a stop button; not one that stays (a send button greyed while the box is empty
   * comes when the message goes out and stays after the reply: kept, the page would look busy for ever).
   */
  private busy(): Busy | undefined {
    return this.busyCandidates().find((b) => b.ended || (!this.complete && STOP.test(b.look)));
  }

  private finished(now: number): boolean {
    if (!this.parts || now - this.replyChangedAt < QUIET_MS) return false;
    const busy = this.busyCandidates();
    if (busy.some((b) => b.ended)) return true;
    // a stop button still there: the page is still writing
    if (busy.some((b) => STOP.test(b.look))) return false;
    return now - this.replyChangedAt >= QUIET_NO_INDICATOR_MS;
  }

  // -------------------------------------------------------------------------------------------------------
  // What the user sees

  view(): LearnView {
    const busy = this.sent ? this.busy() : undefined;
    const done: Record<Step, boolean> = {
      input: !!this.input,
      send: !!this.sent,
      busy: !!busy,
      mine: this.mineSeen,
      reply: !!this.parts,
      code: !!this.parts?.code,
      end: this.complete,
      newChat: !!this.findNewChat(),
    };
    const detail: Partial<Record<Step, string>> = {
      input: short(this.input),
      send: this.sent ? (this.sent.button ? short(this.sent.button) : this.sent.mod ? "Ctrl+Enter" : "Enter") : undefined,
      busy: busy?.look,
      mine: short(this.parts?.mine ?? null),
      reply: short(this.parts?.reply ?? null),
      code: short(this.parts?.code ?? null),
      newChat: short(this.newChat),
    };
    const firstOpen = STEPS.find((s) => !done[s]);
    return {
      steps: STEPS.map((step) =>
        done[step]
          ? { step, state: "done", detail: detail[step] || undefined }
          : this.complete
            ? { step, state: "skip", detail: t(step === "busy" ? "noteNoChange" : step === "newChat" ? "noteNoNewChat" : "noteNotSeen") }
            : { step, state: step === firstOpen ? "now" : "todo" },
      ),
      complete: this.complete,
    };
  }

  /** The New chat button, by its name: nothing is asked of the user for it. */
  private findNewChat(): Element | null {
    if (!this.newChat?.isConnected) this.newChat = newChatButton(null, this.parts ? [this.parts.mine, this.parts.reply] : []);
    return this.newChat;
  }

  private changed(): void {
    const v = JSON.stringify(this.view());
    if (v === this.lastView) return;
    this.lastView = v;
    this.onChange();
  }

  private detach(): void {
    this.stopped = true;
    clearInterval(this.timer);
    window.removeEventListener("focusin", this.onFocus, true);
    window.removeEventListener("click", this.onClick, true);
    window.removeEventListener("keydown", this.onKey, true);
  }

  cancel(): void {
    this.detach();
  }

  /** Ends the learning: what was found, as a layout for the site, and per role how sure. */
  stop(): LearnResult {
    const now = Date.now();
    // the page may have drawn its messages anew since: the elements as they are now
    if (this.sent) this.scan(now);
    const busy = this.busy();
    this.detach();
    const layout: Layout = { v: 1, at: now };
    const roles: RoleResult[] = [];
    const add = (role: Role, found: Found, el: Element | null, note?: string) => roles.push({ role, found, el, note });

    const input = this.inputNow();
    if (input) {
      layout.input = locatorOf(input, true);
      add("input", resolve(layout.input) === input ? "ok" : "unsure", input);
    } else add("input", "missing", null, t("noteNotSeen"));

    if (this.sent?.button) {
      const b = this.sent.button.isConnected ? this.sent.button : null;
      layout.send = locatorOf(this.sent.button, this.sent.button.isConnected);
      add("send", b && resolve(layout.send) === b ? "ok" : "unsure", b ?? resolve(layout.send));
    } else if (this.sent) {
      if (this.sent.mod) layout.sendKey = "mod";
      const note = t(this.sent.mod ? "noteModEnter" : "noteEnter");
      // sent with Enter: a button by the box named like a send button
      const key = [...this.sent.before.entries()].find(([, look]) => SEND.test(look) && !STOP.test(look) && look !== "absent" && look !== "hidden")?.[0];
      const el = key ? this.elements.get(key) : undefined;
      const loc = el?.isConnected ? locatorOf(el, true) : key ? this.locators.get(key) : undefined;
      if (loc) {
        layout.send = loc;
        add("send", "unsure", resolve(loc) ?? this.elements.get(key as string) ?? null, note);
      } else add("send", "missing", null, note);
    } else add("send", "missing", null, t("noteNotSeen"));

    const busyEl = busy ? this.elements.get(busy.key) : undefined;
    const busyLoc = busy ? (busyEl?.isConnected ? locatorOf(busyEl, true) : this.locators.get(busy.key)) : undefined;
    if (busy && busyLoc) {
      layout.busy = { at: busyLoc, look: busy.look };
      add("busy", busy.ended ? "ok" : "unsure", resolve(busyLoc) ?? this.elements.get(busy.key) ?? null, busy.ended ? undefined : t("noteNotBack"));
    } else add("busy", "missing", null, this.sent ? t("noteNoChange") : t("noteNotSeen"));

    const p = this.parts;
    if (p) {
      let list: Element | null = null;
      for (let el: Element | null = p.lca; el && el !== document.body && el !== document.documentElement; el = parentOf(el)) {
        if (/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY)) {
          list = el;
          break;
        }
      }
      layout.list = locatorOf(list ?? p.lca, true);
      add("list", list ? "ok" : "unsure", list ?? p.lca, list ? undefined : t("noteContainer"));

      const inside = (el: Element, limit = 3000) => [...deepElements(el)].slice(0, limit);
      const mineAvoid = [p.reply, ...inside(p.reply), ...chain(p.mine).slice(1)];
      const replyAvoid = [p.mine, ...inside(p.mine), ...chain(p.reply).slice(1)];
      const mineP = patternOf(p.mine, mineAvoid);
      const replyP = patternOf(p.reply, replyAvoid);
      if (mineP) layout.mine = mineP;
      if (replyP) layout.reply = replyP;
      const sure: Found = p.sure ? "ok" : "unsure";
      add("mine", mineP ? sure : "missing", p.mine, p.sure ? undefined : t("noteGuessed"));
      add("reply", replyP ? sure : "missing", p.reply, p.sure ? undefined : t("noteGuessed"));
      if (p.code) {
        const code = p.code;
        const around = chain(code).slice(1, chain(code).indexOf(p.reply) + 1);
        const others = inside(p.reply).filter((el) => !contains(code, el) && !around.includes(el));
        const codeP = patternOf(code, [...around, ...others]);
        if (codeP) layout.code = codeP;
        add("code", codeP ? (p.codeSure ? "ok" : "unsure") : "missing", code);
      } else add("code", "missing", null, t("noteNoCode"));
    } else {
      for (const role of ["list", "mine", "reply", "code"] as const) add(role, "missing", null, t("noteNotSeen"));
    }
    const newChat = this.findNewChat();
    if (newChat) {
      layout.newChat = newChatPart(newChat);
      add("newChat", "ok", newChat, t("noteByName"));
    } else add("newChat", "without", null, t("noteNoNewChat"));
    roles.sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role));
    return { layout: layout.input || layout.reply ? layout : null, roles };
  }
}

const messagesOf = (layout: Layout, list: Element) => [...findAll(layout.mine, list), ...findAll(layout.reply, list)];
const newChatPart = (el: Element): Layout["newChat"] => ({ at: locatorOf(el, true), name: nameOf(el) });

/** A kept layout checked against the page as it is now: what is there, what is not. */
export function checkLayout(layout: Layout): RoleResult[] {
  const one = (role: Role, loc: Locator | undefined): RoleResult => {
    if (!loc) return { role, found: "missing", el: null, note: t("noteNotLearned") };
    const el = resolve(loc);
    return el ? { role, found: "ok", el } : { role, found: "missing", el: null, note: t("noteNotOnPage") };
  };
  const list = resolve(layout.list) ?? document.body;
  const kind = (role: Role, pattern: string | undefined): RoleResult => {
    if (!pattern) return { role, found: "missing", el: null, note: t("noteNotLearned") };
    const all = findAll(pattern, list);
    return all.length ? { role, found: "ok", el: all.at(-1) as Element, note: t("noteCount", { n: all.length }) } : { role, found: "missing", el: null, note: t("noteNotOnPage") };
  };
  const busy = one("busy", layout.busy?.at);
  if (busy.el) busy.note = busyNow(layout.busy) ? t("noteBusyNow") : t("noteIdleNow");
  const newChat = (): RoleResult => {
    const el = newChatButton(layout, messagesOf(layout, list));
    if (el) return { role: "newChat", found: "ok", el, note: !isShown(el) ? t("noteNotShown") : el === resolve(layout.newChat?.at) ? undefined : t("noteByName") };
    return { role: "newChat", found: "without", el: null, note: t(layout.newChat ? "noteNotOnPage" : "noteNoNewChat") };
  };
  const all = [one("input", layout.input), one("send", layout.send), busy, one("list", layout.list), kind("mine", layout.mine), kind("reply", layout.reply), kind("code", layout.code), newChat()];
  for (const r of all) if (layout.picked?.includes(r.role)) r.note = r.note ? `${r.note} · ${t("notePicked")}` : t("notePicked");
  return all;
}

/** The layout with `role` set from an element the user picked on the page; or why it cannot be. */
export function withPicked(layout: Layout | null, role: Role, el: Element): { layout: Layout } | { error: string } {
  const l: Layout = layout ? { ...layout } : { v: 1, at: Date.now() };
  const list = resolve(l.list) ?? document.body;
  switch (role) {
    case "input": {
      // a box around the input box is fine too: the box one can write in inside it
      const ed = editableOf(el) ?? [...deepElements(el)].map((x) => editableOf(x)).find((x) => x) ?? null;
      if (!ed) return { error: t("pickNotEditable") };
      l.input = locatorOf(ed);
      break;
    }
    case "send":
      l.send = locatorOf(pressable(el));
      break;
    case "busy":
      l.busy = { at: locatorOf(el), idle: nameOnly(lookOf(el)) };
      break;
    case "list":
      l.list = locatorOf(el);
      break;
    case "newChat":
      l.newChat = newChatPart(buttonAt(el));
      break;
    default: {
      // not the other kinds, nor the elements around it (one message must not be matched twice)
      const others = role === "mine" ? findAll(l.reply, list) : role === "reply" ? findAll(l.mine, list) : [...findAll(l.mine, list), ...findAll(l.reply, list)];
      const p = patternOf(el, [...chain(el).slice(1), ...others.filter((o) => o !== el && !contains(o, el))]);
      if (!p) return { error: t("pickNoPattern") };
      l[role] = p;
    }
  }
  l.at = Date.now();
  l.picked = [...new Set([...(l.picked ?? []), role])];
  return { layout: l };
}

/** What to outline on the page for a layout: each role's element, and every element of each kind. */
export function outlineItems(layout: Layout): { role: Role; el: Element }[] {
  const out: { role: Role; el: Element }[] = [];
  for (const role of ["list", "input", "send"] as const) {
    const el = resolve(layout[role]);
    if (el) out.push({ role, el });
  }
  const busy = resolve(layout.busy?.at);
  if (busy && !out.some((o) => o.el === busy)) out.push({ role: "busy", el: busy });
  const list = resolve(layout.list) ?? document.body;
  const newChat = newChatButton(layout, messagesOf(layout, list));
  if (newChat) out.push({ role: "newChat", el: newChat });
  // the last ones (the newest messages, where the test message is): a long conversation has more than are outlined
  const mine = findAll(layout.mine, list).slice(-50);
  const replies = findAll(layout.reply, list).slice(-50);
  for (const el of mine) out.push({ role: "mine", el });
  for (const el of replies) out.push({ role: "reply", el });
  for (const r of replies) for (const el of findAll(layout.code, r).slice(0, 20)) out.push({ role: "code", el });
  return out;
}
