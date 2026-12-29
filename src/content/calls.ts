// The calls of one reply, run in the order the reply wrote them: at most MAX_CALLS_PER_REPLY, each after the one
// before, except calls in a row of tools that only read and run without asking, which run side by side. The
// results come out in reply order either way. Nothing here touches the page: what runs a call and what shows it
// are handed in.

import { MAX_CALLS_PER_REPLY, type Outcome, type ParsedCall, type ParseProblem, type Wrong } from "../shared/protocol.ts";

/** What shows a call on the page; here it is only told that the call was passed over. */
interface Shown {
  set(state: "skipped"): void;
}

/** One thing a reply wrote, in its place: a call with what shows it, or a block that could not be read. */
export type Step<R extends Shown> = { call: ParsedCall; row: R } | { problem: Outcome };

export interface Runner<R extends Shown> {
  /** Aborted when the user leaves the chat or turns the tools off: the calls not started yet are passed over. */
  signal: AbortSignal;
  /** The tool only reads and runs without asking: calls like it in a row run side by side. Asked when the call's turn comes (a tool allowed meanwhile counts). */
  sideBySide(tool: string): boolean;
  /** Runs call `i` of `n` (from 1). */
  run(call: ParsedCall, row: R, i: number, n: number): Promise<Outcome>;
}

/** What goes back to the AI for a block that could not be read as a call. */
export function unreadable(p: Pick<ParseProblem, "snippet" | "error">): Outcome {
  return {
    tool: "mcp_call",
    ok: false,
    text: `${p.error}\nYou wrote: ${p.snippet}\nWrite the call again as {"mcp_call": {"tool": "TOOL_NAME", "arguments": {...}}} in a code block fenced with four backticks.`,
  };
}

/**
 * Replies in a row that hold only calls that could not be read: the errors of the last one are not sent any more, till
 * the user says to go on. An AI that did not mend its call twice writes it a third time, and a hundredth.
 */
export const MAX_UNREADABLE_REPLIES = 3;

/** Counts them. A reply with a call that could be read, however the tool went, or with none begins anew. */
export class Unreadable {
  private readonly rounds: Wrong[] = [];

  /** A reply: what was wrong with its calls (one word for each that could not be read), and how many could be read. */
  reply(wrong: Wrong[], readable: number): void {
    if (readable || !wrong.length) this.reset();
    else this.rounds.push(...wrong.slice(0, 1));
  }

  reset(): void {
    this.rounds.length = 0;
  }

  /** What was wrong, each once, when it is time to stop; null otherwise. */
  get stop(): Wrong[] | null {
    return this.rounds.length >= MAX_UNREADABLE_REPLIES ? [...new Set(this.rounds)] : null;
  }
}

/**
 * Runs the steps and returns what goes back, in reply order. A call past the `max`th is not run and gets an error
 * back; a call whose turn comes after the signal was aborted is passed over without one (nothing goes back then).
 */
export async function runSteps<R extends Shown>(steps: Step<R>[], runner: Runner<R>, max = MAX_CALLS_PER_REPLY): Promise<Outcome[]> {
  const isCall = (s: Step<R> | undefined): s is { call: ParsedCall; row: R } => !!s && "call" in s;
  const total = Math.min(max, steps.filter(isCall).length);
  const outcomes: Outcome[] = [];
  let count = 0;
  for (let k = 0; k < steps.length; ) {
    const step = steps[k];
    if (!isCall(step)) {
      outcomes.push(step.problem);
      k++;
      continue;
    }
    if (runner.signal.aborted) {
      step.row.set("skipped");
      k++;
      continue;
    }
    if (count >= max) {
      step.row.set("skipped");
      outcomes.push({ tool: step.call.tool, ok: false, text: `Not run: at most ${max} calls per reply. Call it again in the next reply.` });
      k++;
      continue;
    }
    // the calls from here on that run side by side (in one block or in several), as far as the limit lets them
    let end = k;
    while (end < steps.length && count + (end - k) < max) {
      const next = steps[end];
      if (!isCall(next) || !runner.sideBySide(next.call.tool)) break;
      end++;
    }
    if (end - k > 1) {
      const first = count;
      const batch = steps.slice(k, end).filter(isCall);
      count += batch.length;
      outcomes.push(...(await Promise.all(batch.map((b, j) => runner.run(b.call, b.row, first + j + 1, total)))));
      k = end;
      continue;
    }
    outcomes.push(await runner.run(step.call, step.row, ++count, total));
    k++;
  }
  return outcomes;
}
