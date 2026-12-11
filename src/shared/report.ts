// Every problem of the extension goes to the console as an error, with the extension's name in front: in the
// DevTools console of the chat page (the page script), of the service worker (chrome://extensions, also under
// "Errors" there), or of the options page.
//
// Its details are written into the text of the line, not passed along as objects: "Errors" in chrome://extensions,
// and a line copied from the console, show an object as [object Object]. An element of the page is passed along as
// well, for DevTools to point at it.

const said = new Set<string>();

/** A string of a detail longer than this shows as its start and its end, with how much is cut between. */
const STRING_CHARS = 4000;
/** One detail as text at most. */
const DETAIL_CHARS = 20_000;

const isElement = (v: unknown): v is Element => typeof Element !== "undefined" && v instanceof Element;

/** An element as a selector shows it: its tag, id and classes. */
function elementText(el: Element): string {
  const classes = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 4) : [];
  return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${classes.map((c) => `.${c}`).join("")}>`;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max / 2)}…(${(s.length - max).toLocaleString("en-US")} characters cut)…${s.slice(-max / 2)}` : s);

/** An error with what it carries: its name and message, its own fields (the kind of an McpError, a status), its cause and where it happened. */
function errorText(e: Error, depth = 0): string {
  const own = Object.entries(e).filter(([k]) => k !== "stack" && k !== "message" && k !== "cause");
  const fields = own.length ? ` ${JSON.stringify(Object.fromEntries(own))}` : "";
  const cause = e.cause !== undefined && depth < 3 ? `\n  cause: ${e.cause instanceof Error ? errorText(e.cause, depth + 1) : detailText(e.cause)}` : "";
  // the first lines of the stack: where it happened, not the whole way there
  const stack = e.stack ? `\n${e.stack.split("\n").slice(1, 6).join("\n")}` : "";
  return `${e.name}: ${e.message}${fields}${cause}${stack}`;
}

/** A detail of a problem as text: a string as it is, an error with its cause and stack, anything else as JSON. */
export function detailText(v: unknown): string {
  if (typeof v === "string") return cut(v, DETAIL_CHARS);
  if (v instanceof Error) return errorText(v);
  if (isElement(v)) return elementText(v);
  if (v === undefined || typeof v === "function" || typeof v === "symbol") return String(v);
  try {
    const json = JSON.stringify(v, (_k, x: unknown) => {
      if (typeof x === "string") return cut(x, STRING_CHARS);
      if (x instanceof Error) return errorText(x);
      if (isElement(x)) return elementText(x);
      return x;
    });
    return cut(json ?? "", DETAIL_CHARS);
  } catch {
    return "(a value that refers to itself)";
  }
}

/** A problem: always in the console, as an error, its details written out on the lines after it. */
export function problem(what: string, ...details: unknown[]): void {
  const text = details.map((d) => `\n${detailText(d)}`).join("");
  console.error(`[MCP Bridge] ${what}${text}`, ...details.filter(isElement));
}

/** A problem that may come up again and again (on each frame, each tick): in the console once per text. */
export function problemOnce(what: string, ...details: unknown[]): void {
  if (said.has(what)) return;
  if (said.size >= 500) said.clear();
  said.add(what);
  problem(what, ...details);
}

/** For a promise's catch: the problem with what went wrong. */
export const failed =
  (what: string) =>
  (e: unknown): void =>
    problem(what, e);
