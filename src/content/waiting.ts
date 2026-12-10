// How long a message's answer is waited for, and how long a send is tried: on gemini.google.com (gemini.ts) and
// on the pages the extension finds its way on (generic.ts, which also weighs the page's sign that it writes). The
// extension errs on the side of waiting: an answer may take many minutes to start (a model that thinks first), and
// a call in an answer that is no longer waited for does not run.

import { TEST_BUILD } from "../shared/dom.ts";

/**
 * A message is no longer waited for when nothing of its answer showed, and nothing told that the page still
 * writes, for this long. Counted from the last such sign, not from the send: an answer that takes long to come
 * is waited for as long as the page shows that it works on it.
 */
export const EXPECT_IDLE_MS = 10 * 60_000;
/** A sign of writing that stays while nothing else on the page changes counts as a sign of the answer this long at most. */
export const SIGN_MAX_MS = 60 * 60_000;

/**
 * When the answer last gave a sign of itself: the message went out, what is watched on the page changed, or the
 * page showed that it writes (`signAt`, 0 when it never did).
 */
export function lastSign(sentAt: number, changedAt: number, signAt: number): number {
  const changed = Math.max(sentAt, changedAt);
  return Math.max(changed, Math.min(signAt, changed + SIGN_MAX_MS));
}

/** Nothing of the answer for too long: the message is no longer waited for. */
export function waitedOut(now: number, sentAt: number, changedAt: number, signAt: number): boolean {
  return now - lastSign(sentAt, changedAt, signAt) > EXPECT_IDLE_MS;
}

// ---------------------------------------------------------------------------------------------------------
// The page's sign that it writes (a stop button, or what was learned as one): how long it holds a reply back.

/**
 * A sign that was shown before the message went out, and never went away since, is not the page's sign of this
 * answer (a wrong guess, or one the page never takes away): past this, it does not hold the reply back.
 */
export const UNPROVEN_SIGN_MS = 20_000;
/**
 * A sign that came up after the message went out is the page's own: while it shows, the reply is not finished.
 * It holds a reply whose call blocks stand still this long (the page may have left its sign up) ...
 */
export const HELD_CALLS_MS = TEST_BUILD ? 4000 : 2 * 60_000;
/** ... and the end of a reply without a call this long after the page last changed (a call that comes later is still taken). */
export const HELD_MS = 10 * 60_000;

export interface Sign {
  /** The page shows the sign now. */
  shown: boolean;
  /** It was seen off since the message was about to go out. */
  cameAfter: boolean;
  /** How long it has been shown without a break. */
  shownFor: number;
  /** How long what is watched of the answer has not changed. */
  still: number;
  /** The answer has call blocks. */
  calls: boolean;
}

/** The page writes the answer still, as far as its sign is to be believed. */
export function signHolds(s: Sign): boolean {
  if (!s.shown) return false;
  if (!s.cameAfter) return s.shownFor < UNPROVEN_SIGN_MS;
  return s.still < (s.calls ? HELD_CALLS_MS : HELD_MS);
}

// ---------------------------------------------------------------------------------------------------------
// Sending a message

/**
 * A page that still writes takes no message (its send button is its stop button then): a message that is ready
 * meanwhile (the results of a call the reply before made) waits this long for the page to stop writing.
 */
export const SEND_WAIT_MS = 10 * 60_000;
/** Once the page takes messages: this long for its send button or its keys to take the message. */
export const SEND_TRY_MS = 20_000;
