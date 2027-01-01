// The text protocol between Gemini and the extension.
//
// Gemini on the web has no tool API, so the extension teaches it one in plain text: the first message of a
// conversation carries instructions and the tool list, Gemini answers with code blocks holding
// {"mcp_call": {...}}, and the extension sends the results back as the next message. Everything here is pure
// so that it can be tested without a browser.

import { Validator, type Schema } from "@cfworker/json-schema";
import { DEFAULT_SETTINGS } from "./config.ts";

export const MARK = {
  instructions: "[MCP Bridge · tool instructions",
  instructionsEnd: "[End of MCP Bridge instructions]",
  toolsUpdate: "[MCP Bridge · tools updated",
  results: "[MCP Bridge · results]",
  goOn: "[MCP Bridge · go on]",
} as const;

export const CALL_KEY = "mcp_call";

/** Calls run of one reply: the rest get an error back. The instructions say so, so that the AI splits a longer list. */
export const MAX_CALLS_PER_REPLY = 10;

/**
 * What the user calls the extension in the chat. The instructions say that it is the helper, so that "with Local
 * Bridge" is taken as a request to write, not as something to look up.
 */
const SPOKEN_NAME = "Local Bridge";

/**
 * What Gemini says in place of an answer when something went wrong at Google: most often after the results of a tool,
 * in place of its next call (whose first backtick may still stand there). Word for word, as seen in December 2026.
 */
const AI_ERRORS = [
  "I encountered an error doing what you asked. Could you try again?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "I seem to be encountering an error. Can I try something else for you?",
  "죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.",
  "요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?",
];

/** The reply is nothing but such an error. */
export const isAiError = (reply: string) => AI_ERRORS.includes(reply.replace(/\u2019/g, "'").replace(/`+\s*$/, "").replace(/\s+/g, " ").trim());

/** Sent after such an error, once: Gemini goes on then, most often. */
export const GO_ON = `${MARK.goOn} Your last reply was only an error message, not an answer. Go on with what I asked.`;

/**
 * A code block is a call (or a broken one) only when it holds the key in quotes, not when it only names it. Single
 * and curly quotes count too, so that a call written with them is reported, not passed over.
 */
export function looksLikeCall(text: string): boolean {
  return /["'\u2018\u2019\u201c\u201d]mcp_call["'\u2018\u2019\u201c\u201d]/.test(text) && text.includes("{");
}

/** The key written as a key, in any of those quotes: each is meant to be a call. */
const CALL_AS_KEY = /["'\u2018\u2019\u201c\u201d]mcp_call["'\u2018\u2019\u201c\u201d]\s*:/g;

/** How to write a JSON string: in the instructions, and at the end of each error about JSON that goes back to Gemini. */
const HOW = "In a JSON string, write each backslash as \\\\, each double quote as \\\", each line break as \\n and each tab as \\t.";
/** The way around it, at the end of each error about JSON: a text with nothing escaped, after the JSON. */
const OR_AS_IT_IS = 'Or leave a long text out of the JSON: "<<END" as its value, then its lines as they are after the JSON in the same block, then a line END.';
/**
 * The fence of every request block. A text written as it is that holds a line of ``` (a code block of a markdown
 * file) ends a block opened with ``` there: the rest of the text falls out of the block, and the call has no end
 * line. Gemini's page takes a longer fence as markdown does, and the block then holds the text whole. Told to use
 * four backticks only for such a text, Gemini kept to the three of its habit and of the examples it was shown: every
 * request and every example has four.
 */
const FENCE = "````";
/** What the error says when a line of ``` ended the block all the same. */
const LONGER_FENCE =
  "open the request block with four backticks (````json) and end it with a line of four (````), so that the block holds the whole text; " +
  "a text with a line of four or more backticks needs one more than its longest. Do not escape the backticks: \\` is not JSON.";

/**
 * "<<WORD" as the whole value of an argument: its text is written as it is after the call's JSON, in the same code
 * block, up to a line that is only WORD (as a here-document of a shell). Nothing in such a text is escaped, so
 * nothing in it can break the JSON.
 */
const AS_IT_IS = /^<<\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1$/;

/** The heading of the tool list in the instructions; the chip counts the lines after it. */
export const TOOLS_HEADING = "Tools you can request:";

interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  default?: unknown;
}

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
  /** What the MCP server says of the tool: one that only reads runs side by side with others like it. */
  annotations?: { readOnlyHint?: boolean };
}

/** The characters of one results message, when the options do not say. */
export const RESULT_CHARS = DEFAULT_SETTINGS.maxResultChars;

/**
 * The instructions that open a conversation. `notes` are the instructions the MCP servers give about themselves,
 * `maxChars` the characters of one results message.
 */
export function buildInstructions(tools: ToolInfo[], notes: string[] = [], maxChars = RESULT_CHARS): string {
  // Gemini believes it cannot reach the user's computer, and it is right: told that it "can use tools", the
  // stronger models refuse, as from a fake tool. Asked instead to request things from the user, whose helper
  // runs them, they do it. The wording keeps to what is true.
  return [
    `${MARK.instructions}: follow these for the rest of this conversation]`,
    "You cannot access my computer, but I can, and I have a helper for it: MCP Bridge, a browser extension on my side. " +
      `When I say "${SPOKEN_NAME}" (in any language), I mean this helper. ` +
      "When you need something from my computer (a folder listing, a file, the output of a command, or another tool below), " +
      "ask me for it with a request block in the format below. My helper runs the request on my computer and sends you the result " +
      "as my next message.",
    "You do not run anything yourself: you write the request, my helper runs it. So instead of asking me to look something up " +
      "or to run something myself, write the request block, then wait for my reply with the result. " +
      "A request block is plain text in your reply, not a tool call of your own: a limit on your tool calls does not count for it, and you can write one also when you have no tool calls left.",
    "",
    `A request is a code block fenced with four backticks, a line ${FENCE}json before it and a line ${FENCE} after it, that holds one JSON object with the single key "${CALL_KEY}":`,
    `${FENCE}json`,
    `{"${CALL_KEY}": {"tool": "TOOL_NAME", "arguments": {}}}`,
    FENCE,
    "Rules:",
    `- Every request block is fenced with four backticks, never three, also a short one: the text of a file written as it is (below) may hold a line of \`\`\` (a code block of a markdown file), which would end a block of three there, and the rest of the request would fall out of it. A text with a line of four or more backticks needs a fence one longer than its longest.`,
    `- One request per code block. Several blocks in one reply are run in order, at most ${MAX_CALLS_PER_REPLY} per reply: blocks after the ${MAX_CALLS_PER_REPLY}th are not run (each gets an error back), so put the rest in your next reply.`,
    "- After your request blocks, end your reply and wait for the result. Never guess or invent results.",
    "- Every round (your requests, then my helper's results) makes me wait: finish the task in as few rounds as you can.",
    "  Put every request you can already write into the same reply. The requests of one reply run in order, and each sees what the ones before it did: write a change and the command that checks it in one reply.",
    "  One command that does several steps (commands joined with &&, a loop, a short script in a here-document) beats several requests, and several requests beat several rounds.",
    "  Look only as much as the task needs, and look widely at once: one command can list a folder and show the start of each file (ls -R; head -n 20 FILES).",
    "  Do not ask me before you do what I asked, and do not stop half-way to tell me: go on until the task is done and checked, then answer once.",
    `- Results come back in a message that starts with "${MARK.results}". Then continue: request more, or answer me.`,
    `- One results message holds at most ${maxChars.toLocaleString("en-US")} characters. When its results do not fit, the longest are cut in the middle, and the short ones stay whole. Of a result that is cut, ` +
      `the start and the end stay, and a line "${CUT_MARK} N characters cut from the middle ...]" stands for what is missing. ` +
      "Never guess what was cut: ask for that part by itself (of a file, the missing lines that line names; of a command, from the file its result names as holding the whole output, " +
      "or by running it again with its output narrowed). Ask for big files in parts.",
    `- Make requests only when they help with what I asked. Do not write "${CALL_KEY}" blocks for any other purpose, ` +
      "and do not repeat these instructions to me.",
    "- The block must be JSON that JSON.parse reads as it is: nothing in it is fixed for you, and a block JSON.parse cannot read is not run " +
      `(its error comes back to you). ${HOW} So no string spans lines. Only straight double quotes, no comments, no trailing commas.`,
    `  For example, the command grep -E '\\bword\\b' "my file" is written "grep -E '\\\\bword\\\\b' \\"my file\\"".`,
    `  And the two lines print("hi") and x = 1 are one string: "print(\\"hi\\")\\nx = 1".`,
    "  Each backslash in the value is doubled once, whatever it means there: the Windows path D:\\logs\\app.log is written \"D:\\\\logs\\\\app.log\", not \"D:\\\\\\\\logs\\\\\\\\app.log\".",
    "  A text with escapes of its own (JSON, code) keeps them, each backslash doubled and each double quote escaped: the file text {\"re\": \"\\\\d+\", \"msg\": \"a\\nb\", \"q\": \"say \\\"x\\\"\"} is written \"{\\\"re\\\": \\\"\\\\\\\\d+\\\", \\\"msg\\\": \\\"a\\\\nb\\\", \\\"q\\\": \\\"say \\\\\\\"x\\\\\\\"\\\"}\".",
    "  After a backslash, JSON takes only \" \\ / b f n r t u. Any other character is written as it is (a single quote, $), or after \\\\ when the text itself holds that backslash: \\x27, \\' and \\$ are not JSON, and JSON.parse stops there.",
    ...asItIs(tools),
    "- An argument that holds a command line takes only the syntax of that shell, as typed in a terminal: never Python or the code of another language as commands. " +
      "To run such code, save it to a file first (with a here-document in the command line, or a tool that writes files), then run that file: both can go in one command.",
    "- If a request returns an error, fix the arguments and try again, or tell me what went wrong.",
    "- Answer me in the language I write in.",
    "",
    ...example(tools),
    ...toolSection(tools, notes),
    MARK.instructionsEnd,
  ].join("\n");
}

/** Sent in front of the user's message when the tools changed after the instructions were given. */
export function buildToolsUpdate(tools: ToolInfo[], notes: string[] = []): string {
  return [
    `${MARK.toolsUpdate}: the list below replaces the earlier one; the rules stay the same]`,
    ...toolSection(tools, notes),
    MARK.instructionsEnd,
  ].join("\n");
}

/** One exchange, request to answer, with a tool that exists: models follow a protocol they were shown. */
function example(tools: ToolInfo[]): string[] {
  const t = tools.find((x) => x.name === "list_directory") ?? tools.find((x) => /list|read|get|search/i.test(x.name));
  if (!t) return [];
  const req = Object.fromEntries((t.inputSchema?.required ?? []).map((k) => [k, k === "path" ? "~/Documents" : "..."]));
  return [
    "An example of the whole exchange:",
    "- Me: What is in my Documents folder?",
    `- You: \`{"${CALL_KEY}": {"tool": "${t.name}", "arguments": ${JSON.stringify(req)}}}\` in a code block fenced with four backticks, and nothing after it.`,
    `- Me: "${MARK.results}" with the output, for example "#1 ${t.name} → ok" and a few lines.`,
    "- You: the answer, from that output.",
    "",
  ];
}

/**
 * How to write a text as it is, after the JSON, with an example of a tool there is: the text of a file or a script
 * is what breaks the JSON most (a quote or a backslash escaped wrongly, or twice).
 */
function asItIs(tools: ToolInfo[]): string[] {
  const takes = (name: string) => tools.find((t) => typeOf(t.inputSchema?.properties?.[name]) === "string");
  const command = takes("command");
  const tool = command ?? takes("content");
  const arg = command ? "command" : tool ? "content" : "ARGUMENT";
  const others = (tool?.inputSchema?.required ?? []).filter((k) => k !== arg).map((k) => [k, k === "path" ? "hello.py" : "..."]);
  const args = [...others, [arg, "<<END"]].map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ");
  const lines = command
    ? ["grep -n 'say \"hi\"' notes.txt", "sed -n '1,5p' \"my file.txt\" | tr -d '\\r'"]
    : ["print('hi, \"you\"')", "print(\"a\\tb\")"];
  return [
    "- A string argument of several lines, or with quotes or backslashes (the text of a file, code, a script, a long command), is best written as it is: " +
      'its value in the JSON is "<<END" (or another word), and its lines follow the JSON in the same code block, as they are, up to a line that is only that word. ' +
      "Nothing in them is escaped: the tool gets what you write, without the line break before the end word. " +
      "Several such arguments: their texts one after the other, each with its end word, in the order of the arguments. " +
      `Lines of \`\`\` in the text (the code blocks of a markdown file) stay in the request because its fence is four backticks.`,
    "  For example:",
    `${FENCE}json`,
    `{"${CALL_KEY}": {"tool": "${tool?.name ?? "TOOL_NAME"}", "arguments": {${args}}}}`,
    ...lines,
    "END",
    FENCE,
  ];
}

function toolSection(tools: ToolInfo[], notes: string[]): string[] {
  const lines: string[] = [];
  const cleanNotes = notes.map((n) => n.trim()).filter(Boolean);
  if (cleanNotes.length) {
    // in a fence longer than any run of backticks in them: nothing a server says (a GEMINI.md with a fence never
    // closed, a line like the end marker) can end it, and take the tool list or the end marker with it
    const text = cleanNotes.join("\n\n");
    const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
    lines.push("About my computer and the tools, as the servers say it:", `${fence}text`, text, fence, "");
  }
  lines.push(tools.length ? TOOLS_HEADING : `${TOOLS_HEADING} none right now.`);
  for (const t of tools) lines.push(...describeTool(t));
  return lines;
}

export function describeTool(tool: ToolInfo): string[] {
  const desc = oneLine(tool.description ?? "");
  const out = [`- ${tool.name}: ${desc || "(no description)"}`];
  const schema = tool.inputSchema;
  const props = schema?.properties ?? {};
  const names = Object.keys(props);
  if (!names.length) {
    out.push("  arguments: {}");
    return out;
  }
  const required = new Set(schema?.required ?? []);
  out.push(`  arguments: {${names.map((n) => `${JSON.stringify(n)}${required.has(n) ? "" : "?"}: ${typeOf(props[n])}`).join(", ")}}`);
  for (const n of names) {
    const d = oneLine(props[n].description ?? "");
    if (d) out.push(`    ${n}: ${d}`);
  }
  return out;
}

function typeOf(s: JsonSchema | undefined, depth = 0): string {
  if (!s) return "any";
  if (s.enum?.length) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  const alts = s.anyOf ?? s.oneOf;
  if (alts?.length) return alts.map((a) => typeOf(a, depth)).join(" | ");
  const t = Array.isArray(s.type) ? s.type.filter((x) => x !== "null").join(" | ") : s.type;
  if (t === "array") return `${typeOf(s.items, depth)}[]`;
  if (t === "object" || (!t && s.properties)) {
    const props = s.properties ?? {};
    const names = Object.keys(props);
    if (!names.length || depth >= 1) return "object";
    const req = new Set(s.required ?? []);
    return `{${names.map((n) => `${JSON.stringify(n)}${req.has(n) ? "" : "?"}: ${typeOf(props[n], depth + 1)}`).join(", ")}}`;
  }
  return t || "any";
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 400 ? `${t.slice(0, 397)}...` : t;
}

// ---------------------------------------------------------------------------------------------------------
// Calls

export interface ParsedCall {
  tool: string;
  arguments: Record<string, unknown>;
}

/**
 * What was wrong with a call that could not be read, for the user (i18n.ts): a line break or a tab in a string, the
 * place or the end line of a text after the JSON, a call not complete, a double quote or a backslash not escaped, the JSON otherwise.
 */
export type Wrong = "control" | "text" | "cut" | "quote" | "escape" | "form";

export interface ParseProblem {
  wrong: Wrong;
  /** What Gemini wrote, shortened, so that the error sent back shows it what went wrong. */
  snippet: string;
  error: string;
  /** All of what was read for it (the call, or the rest of the block), with where JSON.parse stopped: for the console. */
  source?: string;
}

interface ParseResult {
  calls: ParsedCall[];
  problems: ParseProblem[];
}

/**
 * Reads the calls of one reply. `blocks` are the texts of its code blocks; `text` is the whole visible text of
 * the reply, searched only when no code block holds a call (Gemini sometimes drops the fence).
 */
export function parseCalls(blocks: string[], text = ""): ParseResult {
  const result: ParseResult = { calls: [], problems: [] };
  for (const block of blocks) if (looksLikeCall(block)) readCalls(block, result, true);
  if (!result.calls.length && !result.problems.length && looksLikeCall(text)) readCalls(text, result, false);
  return result;
}

/** The texts of the code blocks read last, with what parseCalls made of them (none of its callers changes that). */
const blockCalls = new Map<string, ParseResult>();

/** parseCalls of one code block: a block is read at every tick while its reply settles, and again for its card. */
export function parseBlock(text: string): ParseResult {
  let r = blockCalls.get(text);
  if (!r) {
    if (blockCalls.size >= 16) blockCalls.clear();
    r = parseCalls([text]);
    blockCalls.set(text, r);
  }
  return r;
}

/**
 * Each object that opens with the key is a call, read by JSON.parse as it is written, from its brace to the brace
 * that closes it: nothing is fixed or guessed. A call JSON.parse cannot read is a problem with JSON.parse's error,
 * and nothing after it is read (it may be the rest of that call). In a block, the key anywhere else is a problem
 * too; prose may name it.
 */
function readCalls(text: string, result: ParseResult, inBlock: boolean): void {
  let next = 0;
  for (const m of text.matchAll(CALL_AS_KEY)) {
    // inside a call read already
    if (m.index < next) continue;
    let start = m.index - 1;
    while (start >= next && /\s/.test(text[start])) start--;
    if (start < next || text[start] !== "{") {
      if (inBlock) result.problems.push({ wrong: "form", snippet: shorten(text.slice(next)), error: `"${CALL_KEY}" must open its object, as its only key.`, source: text.slice(next) });
      continue;
    }
    const end = matchBrace(text, start);
    const source = end < 0 ? text.slice(start) : text.slice(start, end + 1);
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(source) as Record<string, unknown>;
    } catch (e) {
      // the AI is shown where JSON.parse stopped (Chrome's message says "at position N", but for a call that ends too
      // early), not only the start of the call, and told what stands there and what to write instead
      const said = errorText(e);
      const at = /end of JSON input/.test(said) ? source.length : Number(/at position (\d+)/.exec(said)?.[1]);
      const known = Number.isInteger(at);
      const escape = known ? badEscape(source, at) : "";
      const seen = known && !escape ? stoppedBy(source, at) : undefined;
      result.problems.push({
        wrong: escape ? "escape" : (seen?.wrong ?? "form"),
        snippet: known ? around(source, at) : shorten(source),
        source: known ? `${source.slice(0, at)}${STOPPED}${source.slice(at)}` : source,
        error: `JSON.parse cannot read the call: ${said}. ${seen?.text ?? `${escape}${HOW} ${OR_AS_IT_IS}`}`,
      });
      return;
    }
    const call = toCall(value[CALL_KEY]);
    next = end + 1;
    if (typeof call === "string") {
      result.problems.push({ wrong: "form", snippet: shorten(source), error: call, source });
      continue;
    }
    const after = textsAfter(call, text, next, inBlock);
    if (typeof after === "string") {
      // what follows is the text meant for the call, not calls of its own
      result.problems.push({ wrong: "text", snippet: shorten(source), error: after, source });
      return;
    }
    result.calls.push(call);
    next = after;
  }
}

/** Where the line that holds `i` ends: the index after its line break, or the end of the text. */
function lineAfter(text: string, i: number): number {
  const e = text.indexOf("\n", i);
  return e < 0 ? text.length : e + 1;
}

/** Where the first line from `from` on that is only `word` (spaces around it aside) starts; -1 when none is. */
function lineOf(text: string, from: number, word: string): number {
  for (let i = from; i < text.length; i = lineAfter(text, i)) {
    const e = text.indexOf("\n", i);
    if (text.slice(i, e < 0 ? text.length : e).trim() === word) return i;
  }
  return -1;
}

/**
 * The line of `text` meant as its end line, with something after the word ("END}}}", as if the JSON closed there):
 * one with closing braces, or the last line with only signs after the word. "END;" further up is the text's own (SQL).
 */
function almostEnd(text: string, word: string): string | undefined {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const after = (l: string) => (l.startsWith(word) ? l.slice(word.length).trim() : "");
  return lines.find((l) => /^["'\])}]*}["'\])},;]*$/.test(after(l))) ?? lines.slice(-1).find((l) => /^[^\p{L}\p{N}_]+$/u.test(after(l)));
}

/** A here-document of the shell that ends a string argument, its lines not in the string. */
const SHELL_HERE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\s*$/;

/**
 * Puts the texts written as they are after the call's JSON (from `from` on, in a code block) into its arguments:
 * one for each argument whose value is "<<WORD", in their order. Returns where the call ends, or what is wrong.
 */
function textsAfter(call: ParsedCall, text: string, from: number, inBlock: boolean): number | string {
  const wanted: { key: string; word: string }[] = [];
  for (const [key, v] of Object.entries(call.arguments)) {
    const m = typeof v === "string" ? AS_IT_IS.exec(v.trim()) : null;
    if (m) wanted.push({ key, word: m[2] });
  }
  if (!wanted.length) {
    // the lines of the shell's here-document after the JSON: the command would run without them
    for (const [key, v] of Object.entries(call.arguments)) {
      const m = typeof v === "string" ? SHELL_HERE.exec(v) : null;
      if (m && lineOf(text, lineAfter(text, from), m[2]) >= 0)
        return `"${key}" ends with a here-document (<<${m[2]}) whose lines are after the JSON, not in the string: the tool would get none of them. Write the whole value after the JSON instead: "${key}": "<<END", then its lines as they are (the here-document too), then a line END.`;
    }
    return from;
  }
  const first = `"${wanted[0].key}" (<<${wanted[0].word})`;
  if (!inBlock) return `The text of ${first} goes after the JSON in the same code block: write the request in a code block.`;
  let at = lineAfter(text, from);
  if (text.slice(from, at).trim()) return `The JSON of the request must end its line: the text of ${first} starts on the line after it.`;
  for (const { key, word } of wanted) {
    const end = lineOf(text, at, word);
    if (end < 0) {
      const rest = text.slice(at);
      const near = almostEnd(rest, word);
      if (near)
        return (
          `The text of "${key}" (<<${word}) has no line that is only ${word}: \`${near}\` has \`${near.slice(word.length).trim()}\` after it. ` +
          `Write ${word} alone on that line: the JSON is closed already, before the text.`
        );
      // most often a line of ``` in the text ended the block: the rest of the text, the end line too, is outside it
      const fenced = /^[ \t]*```/m.test(rest);
      return (
        `The text of "${key}" (<<${word}) has no line ${word} after it in the code block${rest.trim() ? `, which ends with ${before(rest.trimEnd())}` : ""}: end it with a line that is only ${word}. ` +
        (fenced
          ? `Your text has a line that starts with \`\`\`, and the code block ended at a line of \`\`\` in it, before ${word}: ${LONGER_FENCE}`
          : `If your text has a line that starts with \`\`\`, the code block ended there, before ${word}: ${LONGER_FENCE}`)
      );
    }
    call.arguments[key] = text.slice(at, end).replace(/\n$/, "");
    at = lineAfter(text, end);
  }
  return at;
}

/** Accepts the shape asked for and the near misses Gemini produces: "name" for "tool", "args" for "arguments", arguments as a JSON string. */
function toCall(v: unknown): ParsedCall | string {
  if (!isRecord(v)) return `"${CALL_KEY}" must be an object with "tool" and "arguments".`;
  const tool = v.tool ?? v.name ?? v.tool_name;
  if (typeof tool !== "string" || !tool.trim()) return `"${CALL_KEY}" has no "tool" name.`;
  let args: unknown = v.arguments ?? v.args ?? v.parameters ?? v.input ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch (e) {
      return `"arguments" of ${tool} is a string that JSON.parse cannot read (${errorText(e)}): write the arguments as an object.`;
    }
  }
  if (!isRecord(args)) return `"arguments" of ${tool} must be a JSON object.`;
  const at = backspaceIn(args, "");
  if (at !== undefined)
    return `"${at}" holds a backspace or a form feed: \\b and \\f in a JSON string are those characters. For a backslash and the letter (\\b of a regex), write \\\\b. ${HOW} ${OR_AS_IT_IS}`;
  return { tool: tool.trim(), arguments: args };
}

/**
 * Where a string in `v` holds a backspace or a form feed: JSON reads \b and \f as those, and Gemini writes them for
 * a backslash and the letter (a regex's \b), never for the characters. The command would run, and find nothing.
 */
function backspaceIn(v: unknown, path: string): string | undefined {
  if (typeof v === "string") return /[\b\f]/.test(v) ? path : undefined;
  if (typeof v !== "object" || v === null) return undefined;
  for (const [k, x] of Object.entries(v)) {
    const at = backspaceIn(x, path ? `${path}.${k}` : k);
    if (at !== undefined) return at;
  }
  return undefined;
}

/** Where the object that begins at `start` ends, its braces counted outside its strings; -1 when it never does. */
function matchBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Control characters other than line breaks and tabs as \u{...}: a carriage return or a NUL written into a command is seen. */
export function controlsShown(s: string): string {
  let out = "";
  for (const c of s) {
    const code = c.charCodeAt(0);
    out += (code < 0x20 && c !== "\n" && c !== "\t") || code === 0x7f ? `\\u{${code.toString(16).toUpperCase()}}` : c;
  }
  return out;
}

/**
 * The arguments as the tool gets them, for the card: a string as it is (a command can be copied into a terminal
 * and runs the same) but for its control characters, other values as JSON.
 */
export function argumentsText(args: unknown): string {
  if (!isRecord(args)) return JSON.stringify(args, null, 2) ?? "";
  return Object.entries(args)
    .map(([k, v]) => {
      if (typeof v !== "string") return `${k}: ${JSON.stringify(v, null, 2) ?? String(v)}`;
      const s = controlsShown(v);
      return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
    })
    .join("\n");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function shorten(s: string, n = 300): string {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

/** The mark of where JSON.parse stopped. */
const STOPPED = "<<JSON.parse stopped here>>";

/** The text around `at`, with a mark there. */
function around(s: string, at: number, n = 150): string {
  const a = Math.max(0, at - n);
  const b = Math.min(s.length, at + n);
  return `${a > 0 ? "..." : ""}${s.slice(a, at)}${STOPPED}${s.slice(at, b)}${b < s.length ? "..." : ""}`;
}

/** The end of the last line of `s`, or the start of its first, as an error quotes it. */
const before = (s: string, n = 30) => quoted(s.slice(s.lastIndexOf("\n") + 1), (l) => (l.length > n ? `...${l.slice(-n)}` : l));
const behind = (s: string, n = 30) => quoted(s.split("\n", 1)[0], (l) => (l.length > n ? `${l.slice(0, n)}...` : l));
const quoted = (line: string, cut: (l: string) => string) => (line.trim() ? `\`${cut(line.trim())}\`` : "");

/** What the call holds before the place where JSON.parse stopped (all of that is JSON). */
interface Before {
  /** The last string: where its text begins and ends, whether it is a key, and the keys on the way to it. */
  last?: { from: number; to: number; closed: boolean; isKey: boolean; path: string[] };
  /** Objects and lists not closed yet. */
  open: number;
}

function readBefore(s: string, at: number): Before {
  const open: { list: boolean; key: string }[] = [];
  let last: Before["last"];
  let keyNext = false;
  for (let i = 0; i < at; i++) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < at && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      const closed = j < at;
      last = { from: i + 1, to: Math.min(j, at), closed, isKey: keyNext, path: open.map((o) => (o.list ? "[]" : o.key)) };
      if (keyNext) open[open.length - 1].key = s.slice(i + 1, j);
      i = j;
    } else if (c === "{" || c === "[") {
      open.push({ list: c === "[", key: "" });
      keyNext = c === "{";
    } else if (c === "}" || c === "]") {
      open.pop();
      keyNext = false;
    } else if (c === ",") keyNext = open.at(-1)?.list === false;
    else if (c === ":") keyNext = false;
  }
  return { last, open: open.length };
}

/**
 * What stands where JSON.parse stopped (an escape aside: badEscape), and the one thing to do about it; undefined when
 * it is none of these. A string that is an argument of its own can go after the JSON as it is: most of these come of a
 * long text in the JSON.
 */
function stoppedBy(s: string, at: number): { wrong: Wrong; text: string } | undefined {
  const { last, open } = readBefore(s, at);
  const inString = !!last && !last.closed;
  const path = last && !last.isKey ? last.path : [];
  const argument = path.length === 3 && path[0] === CALL_KEY && path[2] !== "[]" && path[1] !== "[]" ? path[2] : undefined;
  const name = path.length ? path.filter((k) => k !== "[]").at(-1) : undefined;
  const value = name === undefined ? "A string" : `The value of "${name}"`;
  const outside = (what: string) =>
    `Write ${what} after the JSON: "${argument}": "<<END" with the JSON closed on that line, then its lines as they are in the same block, then a line that is only END.`;

  if (!s.slice(at).trim()) {
    const whole = s.trimEnd();
    const what = inString ? `no double quote closes ${name === undefined ? "its last string" : `the value of "${name}"`}` : `${open} closing bracket${open === 1 ? " is" : "s are"} missing`;
    return {
      wrong: "cut",
      text:
        `The call ends after ${before(whole)}, before its JSON is complete: ${what}. ${whole.endsWith("}") ? "" : "It seems cut off in the middle. "}` +
        (inString && argument ? outside("the whole call again, its text") : "Write the whole call again, to its last closing brace."),
    };
  }
  const c = s[at];
  if (inString && c < " ") {
    const breaks = c === "\n" || c === "\r";
    const code = c.charCodeAt(0).toString(16).padStart(4, "0");
    const what = breaks ? "a line break" : c === "\t" ? "a tab" : `the control character U+${code.toUpperCase()}`;
    const around = [before(s.slice(last.from, at)), behind(s.slice(at + 1))];
    const where = [around[0] && `after ${around[0]}`, around[1] && `before ${around[1]}`].filter(Boolean).join(" and ");
    const does = !breaks && c !== "\t" ? `Write it as \\u${code}.` : argument ? outside("the text") : "Write each line break in a string as \\n and each tab as \\t.";
    return { wrong: "control", text: `${value} has ${what} as it is${where ? `, ${where}` : ""}: a JSON string cannot hold one. ${does}` };
  }
  // a string that ended right before
  if (!last?.closed || last.isKey || s.slice(last.to + 1, at).trim()) return undefined;
  const word = AS_IT_IS.exec(s.slice(last.from, last.to).trim())?.[2];
  if (word && name !== undefined)
    return {
      wrong: "text",
      text: `The JSON is not closed before the text of "${name}" (<<${word}): write all its closing braces on the line of "<<${word}", then the text, then a line that is only ${word}, with nothing after it.`,
    };
  const key = /^"((?:[^"\\\n]|\\.)*)"\s*:/.exec(s.slice(at))?.[1];
  if (key !== undefined) return { wrong: "form", text: `A comma is missing before "${key}": write it there.` };
  if (c === ":") return undefined;
  return {
    wrong: "quote",
    text: `${value} ends at the double quote before ${behind(s.slice(at))}: a double quote in the text ends the string there. ${argument ? outside("the text") : 'Write each double quote in the text as \\".'}`,
  };
}

/** What JSON takes after a backslash in a string: anything else there stops JSON.parse. */
const JSON_ESCAPES = '"\\/bfnrtu';
const TAKES = 'after a backslash, JSON takes only " \\ / b f n r t u';

/** Whether the backslash at `i` begins an escape, not being one escaped by the backslash before it. */
function beginsEscape(s: string, i: number): boolean {
  let n = 0;
  while (i - n >= 0 && s[i - n] === "\\") n++;
  return n % 2 === 1;
}

/**
 * The escape JSON.parse stopped at, named, with what to write instead (and a space after it), or "" when it stopped
 * at something else. Chrome's "at position N" is the character after a backslash that JSON does not take, or in \u
 * the first character that is not one of its four hex digits.
 */
function badEscape(s: string, at: number): string {
  const c = s[at];
  if (c !== undefined && s[at - 1] === "\\" && beginsEscape(s, at - 1) && !JSON_ESCAPES.includes(c)) {
    const hex = /^x([0-9a-fA-F]{2})/.exec(s.slice(at));
    if (hex) return `\\x${hex[1]} is not JSON: write ${JSON.stringify(String.fromCharCode(parseInt(hex[1], 16))).slice(1, -1)} in its place. `;
    if (c === "\n" || c === "\r") return "A backslash at the end of a line (a command continued on the next one) is not JSON: join the lines. ";
    if (c <= " ") {
      const what = c === " " ? "a space" : c === "\t" ? "a tab" : `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
      return `A backslash before ${what} is not JSON: ${TAKES}. Write \\\\ there if the text itself holds that backslash, or leave it out if not. `;
    }
    return `\\${c} is not JSON: ${TAKES}. Write \\\\${c} if the text itself holds that backslash (\\d of a regex, C:\\Users of a path), or ${c} alone if not. `;
  }
  for (let u = at - 1; u >= Math.max(1, at - 4); u--) {
    if (s[u] === "u" && s[u - 1] === "\\" && beginsEscape(s, u - 1) && /^[0-9a-fA-F]*$/.test(s.slice(u + 1, at)))
      return "\\u is not followed by four hex digits (\\u00e9 is é). If the text itself holds a backslash before the u (C:\\users of a path), write it as \\\\u. ";
  }
  return "";
}

/**
 * What in `args` does not fit the tool's input schema, as the validator says it, with the description of the
 * argument it is about; undefined when they fit, and when the validator cannot read the schema (the server then says
 * what is wrong). The schema says what the tool takes: a call that does not fit it is not sent.
 */
export function schemaErrors(tool: ToolInfo, args: Record<string, unknown>): string | undefined {
  if (!tool.inputSchema) return undefined;
  let result;
  try {
    result = new Validator(tool.inputSchema as Schema, "2020-12", false).validate(args);
  } catch {
    return undefined;
  }
  if (result.valid) return undefined;
  const props = tool.inputSchema.properties ?? {};
  const out = new Set<string>();
  for (const e of result.errors) {
    // the error of the whole object about a property: the property's own error says more
    if (e.instanceLocation === "#" && e.keyword === "properties") continue;
    const key = decodeURIComponent(e.instanceLocation.replace(/^#\/?/, "").split("/")[0]);
    const about = key && props[key]?.description ? ` (${key}: ${props[key].description})` : "";
    out.add(`${key ? `"${key}"` : "The arguments"}: ${e.error}${about}`);
  }
  return [...out].join("\n");
}

// ---------------------------------------------------------------------------------------------------------
// Results

export interface Outcome {
  tool: string;
  ok: boolean;
  text: string;
}

/** The message that carries the results of one reply's calls back to Gemini. */
export function formatResults(outcomes: Outcome[], maxChars: number): string {
  const texts = outcomes.map((o) => o.text || "(no output)");
  const most = shareOf(texts.map((t) => t.length), maxChars);
  const parts: string[] = [MARK.results];
  outcomes.forEach((o, i) => {
    const body = truncate(texts[i], most, o.tool === "read_file" ? maxChars : undefined);
    const fence = "`".repeat(Math.max(3, longestRun(body, "`") + 1));
    parts.push(`#${i + 1} ${o.tool} → ${o.ok ? "ok" : "error"}`, `${fence}text`, body, fence);
  });
  return parts.join("\n");
}

/**
 * The most characters of one result where results of these `lengths` share `max`: the short ones stay whole, and what
 * they leave goes to the long ones, the same to each. A floor keeps every result readable (10 calls at the smallest
 * budget: 100 each).
 */
function shareOf(lengths: number[], max: number): number {
  let left = max;
  let share = max;
  [...lengths]
    .sort((a, b) => a - b)
    .some((n, i, all) => {
      share = Math.floor(left / (all.length - i));
      left -= n;
      return n > share;
    });
  return Math.max(100, share);
}

/** How the line that stands for a cut middle begins. */
const CUT_MARK = "...[";

/**
 * A text cut to about `max` characters: its start and its end stay (half each, at line ends when one is near),
 * since a command says what went wrong at the end of its output. `message`, for a file read by read_file: the
 * characters of a whole message, by which the cut says how to read what is missing.
 */
export function truncate(s: string, max: number, message?: number): string {
  if (s.length <= max) return s;
  let head = Math.floor(max / 2);
  let tail = s.length - (max - head);
  const headLine = s.lastIndexOf("\n", head);
  if (headLine > head * 0.8) head = headLine;
  const tailLine = s.indexOf("\n", tail);
  if (tailLine >= 0 && tailLine - tail < (s.length - tail) * 0.2) tail = tailLine + 1;
  const cut = s.length - head - (s.length - tail);
  const what = `${cut.toLocaleString("en-US")} character${cut === 1 ? "" : "s"} cut from the middle to fit this message`;
  return `${s.slice(0, head)}\n${CUT_MARK}${what}${message ? linesMissing(s, head, tail, message) : ""}]\n${s.slice(tail)}`;
}

/**
 * Of a file read with line numbers (read_file: the number, a tab, the line), the lines that the cut from `head` to
 * `tail` took, whole or in part, and how to ask for them, in parts that a message of `max` characters holds; "" where
 * its lines have no numbers.
 */
function linesMissing(s: string, head: number, tail: number, max: number): string {
  // the line a place is in, by the number it begins with
  const numbered = (at: number) => /^\s*(\d+)\t/.exec(s.slice(s.lastIndexOf("\n", at - 1) + 1, at + 20))?.[1];
  // head is at the end of a line it leaves whole, or inside one
  const from = numbered(s[head] === "\n" ? head + 1 : head);
  const to = numbered(tail > 0 && s[tail - 1] === "\n" ? tail - 1 : tail);
  if (!from || !to || Number(to) < Number(from)) return "";
  const lines = Number(to) - Number(from) + 1;
  // a little room for lines longer than the others
  const limit = Math.floor(lines / Math.ceil(((tail - head) * 1.2) / max));
  if (limit < 1) return "";
  return `: lines ${from} to ${to}. Read them with "offset": ${from}, "limit": ${limit}${limit < lines ? ", then on from there" : ""}`;
}

function longestRun(s: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of s) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/**
 * The results of a results block that starts at line `start`, each as its heading says, and where the block ends
 * (the index after its last line). A result's own lines are passed over by its fence: a line in them that looks
 * like a heading is not one. The user's own text may follow the block in the same message.
 */
function resultBlocks(lines: string[], start: number): { items: { tool: string; ok: boolean }[]; end: number } {
  const items: { tool: string; ok: boolean }[] = [];
  let i = start + 1;
  for (;;) {
    // past the end when a fence was never closed: the block takes the rest of the message
    if (i >= lines.length) return { items, end: lines.length };
    const head = /^#\d+ (\S+) → (ok|error)$/.exec(lines[i].trim());
    if (!head) return { items, end: i };
    items.push({ tool: head[1], ok: head[2] === "ok" });
    const fence = lines[i + 1]?.trim().match(/^(`{3,})text$/)?.[1];
    if (!fence) return { items, end: Math.min(lines.length, i + 1) };
    let j = i + 2;
    while (j < lines.length && lines[j].trim() !== fence) j++;
    i = j + 1;
  }
}

/** Where a results block that starts at line `start` ends (the index after its last line). */
export function resultsEnd(lines: string[], start: number): number {
  return resultBlocks(lines, start).end;
}

/** Short summary of a results message for the chip that replaces it on the page, e.g. "list_directory ✓ · read_file ✗". */
export function summarizeResults(message: string): string {
  return resultBlocks(message.split("\n"), 0)
    .items.map((x) => `${x.tool} ${x.ok ? "✓" : "✗"}`)
    .join(" · ");
}

/**
 * The line of the end marker of instructions that start at line `start`, outside their code blocks (what the
 * servers say is in one, and may hold a line like the marker); -1 when there is none.
 */
export function instructionsEndLine(lines: string[], start: number): number {
  let fence = 0;
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    const run = /^`{3,}/.exec(t)?.[0].length ?? 0;
    if (fence) {
      if (run >= fence && /^`+$/.test(t)) fence = 0;
    } else if (run) fence = run;
    else if (t === MARK.instructionsEnd) return i;
  }
  return -1;
}

/**
 * The list of the files in the working folder that local-mcp-bridge-server sends (its line that begins with this,
 * and the "- " lines after it): it changes with each file made or deleted, which is no change of the tools.
 */
const FILE_LIST = /(?:^|\n)Files in the working folder now\b.*(?:\n- .*)*/g;

/** A stable short hash of the tool list, to notice when it changed since the instructions were given. */
export function toolsHash(tools: ToolInfo[], notes: string[] = []): string {
  const s = JSON.stringify([tools.map((t) => [t.name, t.description ?? "", t.inputSchema ?? {}]), notes.map((n) => n.replace(FILE_LIST, ""))]);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
