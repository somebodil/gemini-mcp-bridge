// Messages the other way: a program on the computer asks the AI of the chat in a tab where the user let programs
// write, and gets its answer (local-mcp-bridge-server's ask_web_chat). A server cannot call a browser, so the
// extension asks it: it calls wait_for_message again and again, and gives the answer with reply_to_message. Both are
// tools of an MCP endpoint of their own, which the server names in what it says of itself: they are not in the list
// the AI of the chat is told about.
//
// The page script opens a port per server (named ANSWER_PORT and the server's id), and the service worker makes the
// calls for it. The page starts each wait itself ("state"): a page the browser put to sleep then stops asking, and the
// server knows it is not there.

/** Under capabilities.experimental of a server that takes answers: {path}, its endpoint for them. */
export const ANSWER_CAPABILITY = "web-chat-answers";
export const ANSWER_PORT = "answer:";

/** What the chat is at, as the server's wait_for_message has it. */
export type ChatState = "ready" | "held" | "opening" | "answering" | "running";

export interface ProgramMessage {
  id: string;
  /** The program's name. */
  from: string;
  text: string;
  /** It is to be the first of a new chat. */
  newChat?: boolean;
  /** The page was loaded anew while it opened that chat (it said "opening"): it is not opened a second time. */
  opened?: boolean;
}

export type AnswerRequest =
  /** Wait for a message, or go on waiting with this new state; `workingOn`: the message the page has. */
  | { type: "state"; state: ChatState; title: string; workingOn?: string }
  | { type: "reply"; id: string; text: string; isError: boolean }
  /** Wake the page every PULSE_MS: Chrome lets the timers of a tab out of sight run once a minute only. */
  | { type: "pulse"; on: boolean };

export type AnswerEvent =
  | { type: "message"; message: ProgramMessage }
  /** Nobody waits for the answer to this message any more. */
  | { type: "cancelled"; id: string }
  /** The wait ended with nothing (or could not begin: `error`): the page says "state" again. */
  | { type: "again"; error?: string }
  | { type: "pulse" };

export const PULSE_MS = 400;

/**
 * The URL of a server's endpoint for answers, from what it says of itself; undefined where it has none, or names one
 * on another host (the server's token would go there).
 */
export function answerUrl(serverUrl: string, capabilities: { experimental?: Record<string, unknown> } | undefined): string | undefined {
  const path = (capabilities?.experimental?.[ANSWER_CAPABILITY] as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return undefined;
  try {
    const url = new URL(path, serverUrl);
    return url.origin === new URL(serverUrl).origin ? url.href : undefined;
  } catch {
    return undefined;
  }
}
