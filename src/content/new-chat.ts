// Opening a new chat for a program's message (programs.ts): the page's New chat button, by where it was learned or by
// its name, and the wait until the page shows an empty chat. How a page tells that is the page's (gemini.ts,
// generic.ts).

import { contains, resolve, type Layout } from "./layout.ts";
import { deepElements, isButtonish, NEW_CHAT, NEW_CHAT_ID, nameOf, parentOf, shadowOf, siteThere, sleep, usable } from "./page.ts";

/**
 * How it ended. "noButton": the page has no button known as New chat; "hidden": it has one, not shown now or not to be
 * pressed; "failed": no empty chat came; "offline": nor could the page's site be reached; "held": the user began to write, and nothing was pressed any more.
 */
export type NewChat = "open" | "held" | "noButton" | "hidden" | "failed" | "offline";

/** The page has to show an empty chat this long without a break: another conversation may be drawn a moment later. */
const STEADY_MS = 600;
/** For so long an empty chat is waited for ... */
const OPEN_MS = 15_000;
/** ... and where the page is being loaded anew, for the page that comes in its place. */
const RELOAD_MS = 30_000;
/** A page may need its site for a new chat (Gemini does): where that cannot be reached, it is waited for so long beside. */
const AWAY_MS = 60_000;
/** An empty chat that is not there by now: whether the site can be reached is looked at this often. */
const SITE_MS = 3000;
const LOOK_MS = 100;
/** The button was pressed, and nobody wants the new chat any more: the page may still go to it for so long, in the way of the next message. */
const SETTLE_MS = 2500;

/**
 * Waits until the page shows an empty chat; `look` is asked again and again, and told whether the chat is still wanted
 * (`may`); where it is not, only for as long as the page may still go there. A page that is about to be loaded anew is
 * not taken as one, however empty: the page that comes goes on (ProgramMessage.opened).
 */
export async function untilEmpty(look: (wanted: boolean) => boolean, may: () => boolean): Promise<"open" | "failed" | "offline"> {
  let leaving = false;
  const onLeave = () => {
    leaving = true;
  };
  window.addEventListener("beforeunload", onLeave);
  try {
    const start = Date.now();
    let since = 0;
    let unwantedAt = 0;
    let askedAt = start;
    let asking = false;
    let away = false;
    let from = start;
    while (Date.now() - from < (leaving ? RELOAD_MS : OPEN_MS)) {
      if (!asking && !leaving && Date.now() - askedAt > SITE_MS) {
        asking = true;
        void siteThere().then((there) => {
          asking = false;
          askedAt = Date.now();
          away = !there;
          if (away) from = Math.min(askedAt, start + AWAY_MS);
        });
      }
      const wanted = may();
      if (wanted) unwantedAt = 0;
      else unwantedAt ||= Date.now();
      if (!leaving && !wanted && Date.now() - unwantedAt > SETTLE_MS) return "failed";
      if (leaving || !look(wanted)) since = 0;
      else if (!since) since = Date.now();
      else if (Date.now() - since >= STEADY_MS) return "open";
      await sleep(LOOK_MS);
    }
    return away ? "offline" : "failed";
  } finally {
    window.removeEventListener("beforeunload", onLeave);
  }
}

// ---------------------------------------------------------------------------------------------------------
// The button, on a page the extension does not know

const NAMED_BY = ["aria-label", "title", "mattooltip"];
const IDS = ["data-testid", "data-test-id", "id", "class"];

/** Something to press: a button, or a link or an entry of a menu used as one. Not a link to another site or into a new tab. */
export function pressableKind(el: Element): boolean {
  if (el instanceof HTMLAnchorElement && el.hasAttribute("href")) return el.origin === location.origin && !/^_blank$/i.test(el.target);
  return isButtonish(el) || /^(link|menuitem)$/.test(el.getAttribute("role") ?? "");
}

/** A custom button element takes clicks on its inner <button>: that one is the one to press. */
export function pressable(b: Element): Element {
  return shadowOf(b)?.querySelector("button") ?? b;
}

/** It can be pressed now, and the user could too. */
export const canPress = (el: Element) => usable(el) && el.checkVisibility({ visibilityProperty: true });

/** Each text it is called by, one by one: an icon's name may be a text beside the button's own. */
function* namesOf(el: Element): Generator<string> {
  for (const a of NAMED_BY) yield el.getAttribute(a) ?? "";
  const text = el.textContent ?? "";
  // an entry with more text than a button's name is not looked through
  if (text.length > 80) return;
  yield text;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) yield (n as Text).data;
}

/**
 * The New chat button by its name, else by its id or class: the first in the page that can be pressed, else the first
 * there is. Not one in `messages`: what the AI writes is not the page's button.
 */
function byName(messages: Element[]): Element | null {
  const named: Element[] = [];
  const marked: Element[] = [];
  for (const el of deepElements(document.body ?? document.documentElement, undefined, (e) => messages.includes(e) || e.localName === "pre" || e.localName === "svg")) {
    if (messages.includes(el) || !pressableKind(el)) continue;
    if ([...namesOf(el)].some((n) => NEW_CHAT.test(n.trim()))) named.push(el);
    else if (IDS.some((a) => NEW_CHAT_ID.test(el.getAttribute(a) ?? ""))) marked.push(el);
  }
  const all = [...named, ...marked];
  return all.find(canPress) ?? all[0] ?? null;
}

/**
 * The New chat button of the page: the learned one while it is called what it was when it was learned (the place may
 * hold another button now), else the one found by its name. One that can be pressed goes first.
 */
export function newChatButton(layout: Layout | null, messages: Element[] = []): Element | null {
  const at = resolve(layout?.newChat?.at);
  const learned = at && nameOf(at) === layout?.newChat?.name ? at : null;
  if (learned && canPress(learned)) return learned;
  const named = byName(messages);
  return named && canPress(named) ? named : (learned ?? named);
}

/** What to press where the user picked `el`: the button or link around it, else the only one in it, else `el` itself. */
export function buttonAt(el: Element): Element {
  for (let cur: Element | null = el, i = 0; cur && i < 8; cur = parentOf(cur), i++) if (pressableKind(cur)) return pressable(cur);
  const inside = [...deepElements(el)].filter(pressableKind);
  const outer = inside.filter((b) => !inside.some((o) => o !== b && contains(o, b)));
  return outer.length === 1 ? pressable(outer[0]) : el;
}
