// Chrome opens six connections to a server at most (HTTP/1.1), for all tabs together; what is asked beyond that
// stands behind them, with its time limit running. Two kinds of requests hold a connection for long: the calls of
// tools, for as long as the tool runs, and the waits of the tabs where programs may write (answer.ts), one per tab.
// So each takes its turn here: the calls first, up to five; the waits get what the calls leave, one connection at
// least. While there are more tabs than that, they wait in turns, each for a part of a second, and come round often
// enough that the server never takes one for closed. What is short (lists, answers, cancels) needs no turn: a
// connection for it is always free, or soon.

import { McpError } from "./mcp-client.ts";

const MAX_CALLS = 5;
const MAX_WAITS = 3;
/**
 * Every tab waits once in about this long while they take turns. A server takes a page whose wait broke off for closed
 * after two seconds, and one whose wait ended after ten.
 */
const ROUND_MS = 1500;
/** A wait its own page broke off, to tell of another state: its place is kept for the next one, which comes at once. */
const KEEP_MS = 1000;
/** A tab that has not waited for this long (closed, asleep) is not counted. */
const GONE_MS = 30_000;
/** The server ends a wait itself, in time; one that it does not is broken off this much later. */
const SLACK_MS = 100;

export interface WaitTurn {
  /** How long the wait may last. */
  ms: number;
  /** Fires when its place is needed. */
  signal: AbortSignal;
  /** To be called when the wait is over. */
  done(): void;
}

interface Tab {
  /** Its wait that has a place now. `ends`: it was broken off for others. */
  held?: { since: number; most: number; ctrl: AbortController; ends: boolean };
  /** Its place is kept, till this runs out. */
  kept?: ReturnType<typeof setTimeout>;
  /** Its wait that has none yet: `start` gives it one. */
  queued?: { most: number; signal?: AbortSignal; start(turn: WaitTurn): void };
  /** Its last wait was broken off for others: it is the next. */
  first: boolean;
  /** When it last waited. */
  seen: number;
}

/** The turns at one server. */
export class Turns {
  private readonly round: number;
  private calls = 0;
  private readonly queue: (() => void)[] = [];
  private readonly tabs = new Map<string, Tab>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(roundMs = ROUND_MS) {
    this.round = roundMs;
  }

  /** Resolves when a call may be sent, with what is to be called when it is over; rejects when `signal` fires before. */
  call(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new McpError("network", "Cancelled."));
      const begin = () => {
        signal.removeEventListener("abort", cancel);
        this.calls++;
        let over = false;
        resolve(() => {
          if (over) return;
          over = true;
          this.calls--;
          if (this.calls < MAX_CALLS) this.queue.shift()?.();
          this.settle();
        });
        this.settle();
      };
      const cancel = () => {
        const i = this.queue.indexOf(begin);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new McpError("network", "Cancelled."));
      };
      if (this.calls < MAX_CALLS) return begin();
      this.queue.push(begin);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  /** The turn of a tab to wait, `mostMs` at most; rejects when `signal`, the page's, fires before it comes. */
  wait(id: string, mostMs: number, signal?: AbortSignal): Promise<WaitTurn> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new McpError("network", "Cancelled."));
      const tab: Tab = this.tabs.get(id) ?? { first: false, seen: 0 };
      this.tabs.set(id, tab);
      const cancel = () => {
        if (tab.queued === queued) tab.queued = undefined;
        reject(new McpError("network", "Cancelled."));
        this.settle();
      };
      const queued = {
        most: mostMs,
        signal,
        start: (turn: WaitTurn) => {
          signal?.removeEventListener("abort", cancel);
          resolve(turn);
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      tab.queued = queued;
      // the place of the wait before, which the page broke off, or which is of the page that was in the tab before
      if (tab.kept || tab.held) {
        tab.held?.ctrl.abort();
        this.give(tab);
      }
      this.settle();
    });
  }

  /** The tab does not wait any more. */
  leave(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    clearTimeout(tab.kept);
    this.tabs.delete(id);
    this.settle();
  }

  private get places(): number {
    return Math.min(MAX_WAITS, Math.max(1, MAX_CALLS - this.calls));
  }

  /** How long a wait may last now that would last `most`. */
  private length(most: number): number {
    // with every other connection at a call, what is short goes between two waits
    if (this.tabs.size <= this.places && this.calls < MAX_CALLS) return most;
    return Math.min(most, (this.round * this.places) / this.tabs.size);
  }

  private give(tab: Tab): void {
    const { queued } = tab;
    if (!queued) return;
    clearTimeout(tab.kept);
    tab.kept = undefined;
    tab.queued = undefined;
    tab.first = false;
    const held = { since: Date.now(), most: queued.most, ctrl: new AbortController(), ends: false };
    tab.held = held;
    tab.seen = held.since;
    queued.start({
      ms: this.length(queued.most),
      signal: held.ctrl.signal,
      done: () => {
        if (tab.held !== held) return;
        tab.held = undefined;
        tab.seen = Date.now();
        tab.first = held.ends;
        if (queued.signal?.aborted && !held.ends)
          tab.kept = setTimeout(() => {
            tab.kept = undefined;
            this.settle();
          }, KEEP_MS);
        this.settle();
      },
    });
  }

  /** Gives the free places away, and takes back those that are needed. */
  private settle(): void {
    clearTimeout(this.timer);
    const now = Date.now();
    for (const [id, t] of this.tabs) if (!t.held && !t.queued && !t.kept && now - t.seen > GONE_MS) this.tabs.delete(id);
    const tabs = [...this.tabs.values()];
    const taken = tabs.filter((t) => t.held ?? t.kept).length;
    const waiting = tabs.filter((t) => t.queued).sort((a, b) => Number(b.first) - Number(a.first) || a.seen - b.seen);
    for (const t of waiting.slice(0, Math.max(0, this.places - taken))) this.give(t);

    const held = tabs.flatMap((t) => (t.held && !t.held.ends ? [t.held] : [])).sort((a, b) => a.since - b.since);
    let next = Infinity;
    held.forEach((h, i) => {
      const left = h.since + this.length(h.most) + SLACK_MS - now;
      if (i < held.length - this.places || left <= 0) {
        h.ends = true;
        h.ctrl.abort();
      } else next = Math.min(next, left);
    });
    if (next < Infinity) this.timer = setTimeout(() => this.settle(), next);
  }
}
