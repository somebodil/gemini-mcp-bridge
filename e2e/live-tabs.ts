// The long test against the real gemini.google.com (signed out) with several tabs at once: the built
// local-mcp-bridge-server, the extension in a Chromium of its own, and programs (MCP clients at /ask) that send, ask
// and read as an agent does, each with a tab of its own, or all with all tabs.
//
//   LMBS_CLI=../local-mcp-bridge-server/dist/cli.js LIVE_MIN=60 [LIVE_TABS=3] [LIVE_PROGRAMS=3] [LIVE_SEED=<n>] [LIVE_CALM=1] [LIVE_PAUSE=20] [LIVE_PAGE=new] node e2e/live-tabs.ts
//   (after: node scripts/build.mjs --test)
//
// Each question has a mark of its own that the answer has to hold, so an answer that is lost, cut or another
// question's is seen. All of it is in <LIVE_LOG>, a line of JSON for each question. LIVE_CALM: without what goes wrong
// around it (the page loaded anew, the worker ended, the server started again). It depends on Google's service, and
// asks little of it: LIVE_PAUSE seconds between two questions of a program, about.

import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Page, Request } from "playwright";
import { auto, killWorker, startHarness } from "./harness.ts";
import { Network } from "./network.ts";

const CLI = resolve(process.env.LMBS_CLI ?? "../local-mcp-bridge-server/dist/cli.js");
const MINUTES = Number(process.env.LIVE_MIN ?? 60);
const TABS = Number(process.env.LIVE_TABS ?? 3);
const PROGRAMS = Number(process.env.LIVE_PROGRAMS ?? 3);
const SEED = Number(process.env.LIVE_SEED ?? Math.floor(Math.random() * 1e9));
const CALM = process.env.LIVE_CALM === "1";
const PAUSE = Number(process.env.LIVE_PAUSE ?? 20);
/** Google gives some browsers another page of Gemini: "new" or "old", else as it comes. */
const PAGE = process.env.LIVE_PAGE;
const LOG = process.env.LIVE_LOG ?? "live-tabs.jsonl";

let s = SEED >>> 0;
function rnd(): number {
  s = (s + 0x6d2b79f5) >>> 0;
  let x = s;
  x = Math.imul(x ^ (x >>> 15), x | 1);
  x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
/** The children of `of` whose command holds `word`, with all below them. */
function processes(of: number, word = ""): number[] {
  const out = spawnSync("pgrep", ["-P", String(of), ...(word ? ["-f", word] : [])], { encoding: "utf8" }).stdout.trim();
  return out ? out.split("\n").flatMap((p) => [Number(p), ...processes(Number(p))]) : [];
}
const between = (a: number, b: number) => Math.round(a + rnd() * (b - a));
const oneOf = <T>(...of: T[]): T => of[Math.floor(rnd() * of.length)];
const chance = (p: number) => rnd() < p;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const began = Date.now();
const clock = () => `${((Date.now() - began) / 1000).toFixed(1).padStart(8)}s`;
const say = (line: string) => console.log(`${clock()} ${line}`);
const keep = (o: object) => appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`);
const counts = new Map<string, number>();
const count = (what: string) => counts.set(what, (counts.get(what) ?? 0) + 1);
let defects = 0;
function defect(what: string, more: object = {}): void {
  defects++;
  say(`DEFECT: ${what}`);
  keep({ defect: what, ...more });
}

// ---------------------------------------------------------------------------------------------------------
// The questions: each with a mark, and what the answer has to hold

interface Question {
  kind: string;
  mark: string;
  text: string;
  /** What is wrong with the answer, or nothing. */
  wrong(answer: string): string | undefined;
  /** More than the page's input box takes: the right end is that it was not sent, and why. */
  tooLong?: boolean;
}
let marks = 0;
/** Questions that were stopped: they stay in their chat, and its AI may answer one along with the next. */
const stoppedMarks = new Set<string>();
const flat = (t: string) => t.replace(/[\s\\`*_]+/g, "");
function question(dir: string): Question {
  const mark = `Q${String(++marks).padStart(4, "0")}${Math.floor(rnd() * 46656).toString(36).toUpperCase().padStart(3, "0")}`;
  const has = (...all: string[]) => (a: string) => {
    const f = flat(a);
    const missing = all.filter((x) => !f.includes(flat(x)));
    const other = (a.match(/Q\d{4}[0-9A-Z]{3}/g) ?? []).filter((m) => m !== mark && !stoppedMarks.has(m));
    if (other.length) return `holds the mark of another question: ${other[0]}`;
    return missing.length ? `lacks ${missing[0]}` : undefined;
  };
  const kind = oneOf("short", "short", "korean", "numbers", "code", "table", "essay", "file", "file", "steps", "long prompt");
  switch (kind) {
    case "korean":
      return { kind, mark, text: `한국어로 두 문장으로 바다를 설명하고, 마지막 줄에 ${mark} 라고만 써 줘. 도구는 쓰지 마.`, wrong: has(mark) };
    case "numbers": {
      const n = between(120, 400);
      return { kind, mark, text: `Without any tool: write the numbers from 1 to ${n}, each on its own line, nothing left out, then the word ${mark} on the last line.`, wrong: (a) => has(mark)(a) ?? (new RegExp(`(^|\\D)${n - 1}\\D+${n}\\D`).test(a) ? undefined : `ends before ${n}`) };
    }
    case "code":
      return { kind, mark, text: `Without any tool: write a Python function named f_${mark} that sorts a list with quicksort, in a python code block, with comments, and a second code block that calls it. Then the word DONE-${mark} on the last line.`, wrong: has(`def f_${mark}`, `DONE-${mark}`) };
    case "table":
      return { kind, mark, text: `Without any tool: a table with 8 rows of European countries, their capitals and populations. Then the word ${mark} on the last line.`, wrong: has(mark) };
    case "essay":
      return { kind, mark, text: `Without any tool: an essay of about 900 words on the history of lighthouses, with headings. On the last line only the word ${mark}.`, wrong: has(mark) };
    case "file": {
      const word = `word${mark}x${between(1000, 9999)}`;
      writeFileSync(join(dir, `note-${mark}.txt`), `The secret is ${word}.\n`);
      return { kind, mark, text: `Read the file note-${mark}.txt in your working folder on this computer with your tools and tell me the secret in it.`, wrong: has(word) };
    }
    case "steps": {
      const word = `end${mark}x${between(1000, 9999)}`;
      writeFileSync(join(dir, `a-${mark}.txt`), `The next file is b-${mark}.txt\n`);
      writeFileSync(join(dir, `b-${mark}.txt`), `Run the command: echo $((40+2)) && sleep ${between(1, 20)} && cat c-${mark}.txt\n`);
      writeFileSync(join(dir, `c-${mark}.txt`), `The last word is ${word}\n`);
      return { kind, mark, text: `On this computer, in your working folder: read a-${mark}.txt with your tools, do what it leads to, file by file, and tell me the last word you find.`, wrong: has(word) };
    }
    case "long prompt": {
      const tooLong = chance(0.15);
      const filler = Array.from({ length: tooLong ? between(600, 900) : between(100, 330) }, (_, i) => `Line ${i + 1}: the harbour log says that ship ${between(1, 999)} came in with ${between(1, 99)} crates.`).join("\n");
      return { kind, mark, text: `Without any tool. Here is a log:\n${filler}\n\nIn one sentence, say what kind of text this is, then the word ${mark}.`, wrong: has(mark), tooLong };
    }
    default:
      return { kind, mark, text: `Without any tool: what is ${between(10, 99)} + ${between(10, 99)}? Answer in one line, and end it with ${mark}.`, wrong: has(mark) };
  }
}

// ---------------------------------------------------------------------------------------------------------
// The server and the tabs

const network = new Network();
const h = await startHarness({ plain: true, args: await network.start() });
const config = join(h.dir, "server.json");
const port = await new Promise<number>((ok, no) => {
  const probe = createServer().once("error", no);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => ok(port));
  });
});
const token = execFileSync(process.execPath, [CLI, "token", "--config", config], { encoding: "utf8" }).match(/Token: +(\S+)/)![1];
let server: ChildProcess;
async function startServer(): Promise<void> {
  const p = spawn(process.execPath, [CLI, "--home", h.dir, "--instructions", "GEMINI.md", "--config", config, "--port", String(port)], { cwd: h.dir, stdio: ["ignore", "pipe", "pipe"] });
  server = p;
  await new Promise<void>((ok, no) => {
    const take = (c: Buffer) => {
      appendFileSync(`${LOG}.server`, c);
      if (c.toString().includes("Tools:")) ok();
    };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    p.on("exit", (code) => no(new Error(`the server exited with ${code}`)));
    setTimeout(() => no(new Error("the server did not start")), 15_000).unref();
  });
}
await startServer();
process.once("exit", () => server.kill("SIGKILL"));
await h.setSettings({ servers: [{ id: "local", name: "local", url: `http://127.0.0.1:${port}/mcp`, token, enabled: true }], maxProgramMessages: 1000, ...auto("run_command", "read_file", "list_directory", "edit_file") });

interface Tab {
  page: Page;
  chat: string;
}
/** A request of a page to Google: what for, when it began, when the answer to it began, and when it was over. */
interface Asked {
  what: string;
  began: number;
  answered: number;
  over: number;
  how: string;
}
/** Brings the answer: it is open till that is there. */
const STREAM = /\/(processSession|executeGraphqlStream)\?/;
/** The last ones of each page; those of STREAM as "processSession". */
const requests = new Map<Page, Asked[]>();
const streamsOf = (page: Page, since: number) => (requests.get(page) ?? []).filter((r) => r.what === "GET processSession" && (r.over || Infinity) > since);
const shown = (page: Page) => page.evaluate(() => document.querySelector("gmb-status")?.shadowRoot?.textContent ?? "").catch(() => "");
async function openTab(tries = 30): Promise<Page> {
  const page = await h.context.newPage();
  page.on("console", (m) => {
    if (/it was told to go on/.test(m.text())) count("Gemini was told to go on after an error of its own");
    if (/\[MCP Bridge\]|\[gmb\] (send|Gemini|a program asks)/.test(m.text())) keep({ console: m.text().slice(0, 600), url: page.url() });
  });
  const made = new Map<Request, Asked>();
  const all: Asked[] = [];
  requests.set(page, all);
  page.on("request", (r) => {
    // the answer comes from another address of Google's
    if (!STREAM.test(r.url()) && (!r.url().startsWith("https://gemini.google.com/") || !/^(fetch|xhr)$/.test(r.resourceType()))) return;
    const what = STREAM.test(r.url()) ? "processSession" : `${new URL(r.url()).pathname.split("/").at(-1)} ${new URL(r.url()).searchParams.get("rpcids") ?? ""}`.trim();
    const a = { what: `${r.method()} ${what}`, began: Date.now(), answered: 0, over: 0, how: "" };
    made.set(r, a);
    all.push(a);
    if (all.length > 60) all.shift();
  });
  page.on("response", (r) => Object.assign(made.get(r.request()) ?? {}, { answered: Date.now() }));
  const end = (r: Request, how: string) => {
    Object.assign(made.get(r) ?? {}, { over: Date.now(), how });
    made.delete(r);
  };
  page.on("requestfinished", (r) => end(r, "finished"));
  page.on("requestfailed", (r) => end(r, r.failure()?.errorText ?? "failed"));
  // when the page last changed something in a reply: how late the end of one is noticed
  await page.addInitScript(() => {
    localStorage.setItem("gmb-debug", "1");
    const w = window as unknown as { __changed: number };
    new MutationObserver((all) => {
      if (all.some((m) => m.type === "childList" && [...m.addedNodes, m.target].some((n) => (n instanceof Element ? n : n.parentElement)?.closest("message-content, [data-model-response-turn-id]")))) w.__changed = Date.now();
    }).observe(document, { subtree: true, childList: true });
    // how long the page stood still at the end of an answer before it said that it was over, and before it began one
    let writes = 0;
    new MutationObserver(() => {
      const now = document.querySelector(".send-button.stop, [data-test-id=stop-button]") !== null;
      if (now && !writes) writes = Date.now();
      if (now || !writes) return;
      const stood = Date.now() - Math.max(writes, w.__changed ?? 0);
      if (stood > 8000) console.log(`[MCP Bridge] test: stood still for ${stood} ms, of ${Date.now() - writes}, before the answer was over, hidden: ${document.hidden}`);
      writes = 0;
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
  });
  await page.goto("https://gemini.google.com/app").catch(() => undefined);
  try {
    await page.locator(":is(rich-textarea .ql-editor, [data-test-id=prompt-input])").waitFor({ timeout: 15_000 });
    const is = (await page.locator("[data-test-id=prompt-input]").count()) ? "new" : "old";
    count(`tab with the ${is} page`);
    if (PAGE && is !== PAGE) throw new Error(`not once the ${PAGE} page`);
  } catch (e) {
    await page.close();
    if (tries <= 1) throw e;
    // which page Google gives is kept in the browser
    await h.context.clearCookies();
    return openTab(tries - 1);
  }
  // not h.toggle(): all tabs are at the same address, and this is the one opened last
  await h.worker.evaluate(async () => {
    const all = (await chrome.tabs.query({})).filter((x) => x.url?.startsWith("https://gemini.google.com/"));
    await (globalThis as unknown as { gmbToggleTab(id: number): Promise<boolean> }).gmbToggleTab(Math.max(...all.map((x) => x.id ?? 0)));
  });
  await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 20_000 });
  await page.locator("gmb-status .pill").click();
  await page.locator("gmb-status input[data-switch=programs]").click();
  await page.locator("gmb-status button.programs").waitFor();
  await page.locator("gmb-status .pill").click();
  return page;
}
async function connect(name = "Claude Code"): Promise<Client> {
  const c = new Client({ name: "claude-code", title: name, version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/ask`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
interface Said {
  text: string;
  error: boolean;
  parts: string[];
}
class Program {
  readonly name: string;
  private client: Client | undefined;
  constructor(name: string) {
    this.name = name;
  }
  async call(tool: string, args: Record<string, unknown>): Promise<Said> {
    // where the server is killed, this client waits to the call's limit, and the program asks again (Claude Code is told
    // at once): time for three such calls, as the server may be killed again meanwhile
    const end = Date.now() + 250_000;
    for (;;) {
      try {
        this.client ??= await connect(this.name);
        const r = await this.client.callTool({ name: tool, arguments: args }, undefined, { timeout: 80_000 });
        const parts = (r.content as { text: string }[]).map((c) => c.text);
        return { text: parts.join("\n"), error: r.isError === true, parts };
      } catch (e) {
        this.client = undefined;
        if (/timed out/.test(String(e))) count("a call went to its time limit, asked again");
        if (Date.now() > end) throw e;
        await sleep(500);
      }
    }
  }
}

const watcher = new Program("Watcher");
const listed = async () => [...(await watcher.call("chat_status", {})).text.matchAll(/^Chat "([^"]+)"/gm)].map((m) => m[1]);
async function newTab(): Promise<Tab> {
  const before = await listed();
  const page = await openTab();
  for (let k = 0; k < 40; k++) {
    const chat = (await listed()).find((c) => !before.includes(c));
    if (chat) return { page, chat };
    await sleep(250);
  }
  throw new Error("the tab did not come up at the server");
}
const tabs: Tab[] = [];
for (let i = 0; i < TABS; i++) {
  tabs.push(await newTab());
  say(`tab ${i + 1}: ${tabs[i].chat}`);
}
const other = await h.context.newPage();
// the first messages go to pages nobody has looked at for a while: Chrome holds back more in those
await sleep(15_000);

// ---------------------------------------------------------------------------------------------------------
// What an agent does with a tab

const DISTURBED = new Map<string, number>();
/** Something was done to the tab (or to all) at that time: a message under way may fail for it. */
const disturbed = (chat: string, since: number) => Math.max(DISTURBED.get(chat) ?? 0, DISTURBED.get("all") ?? 0) >= since;
let asked = 0;
let answered = 0;
let ended = false;
const secs: number[] = [];
const lates: number[] = [];

/** Chats whose conversation takes no more messages, as the program was told: the next goes into a new one there, as it says. */
const dead = new Set<string>();
/** Chats where one message got no answer since the last that did. */
const quiet = new Set<string>();

async function ask(p: Program, of: Tab): Promise<void> {
  // the tab as it is now: closed meanwhile, another takes its place there
  const tab = { ...of };
  const q = question(h.dir);
  const newChat = dead.has(tab.chat) || chance(0.15);
  const start = Date.now();
  const steps: string[] = [];
  const step = (t: string) => steps.push(`${((Date.now() - start) / 1000).toFixed(1)} ${t.replace(/\s+/g, " ").slice(0, 220)}`);
  const send = () => p.call("chat_send", { chat: tab.chat, message: q.text, ...(newChat ? { new_chat: true } : {}) });
  let sent = await send();
  step(sent.text);
  if (/another program opened a new chat in that tab/.test(sent.text)) {
    count("told that another program opened a new chat there, sent again");
    sent = await send();
    step(sent.text);
  }
  const id = sent.text.match(/^Message (\w+)/)?.[1];
  if (!id) {
    if (/is not over/.test(sent.text)) count("refused, the chat was at another");
    else if (disturbed(tab.chat, start - 60_000)) count("refused after something was done to the tab");
    else defect(`the send was refused: ${sent.text.slice(0, 300)}`, { program: p.name, chat: tab.chat, q: q.mark });
    await sleep(2000);
    return;
  }
  asked++;
  const hidden = await tab.page.evaluate(() => document.hidden).catch(() => null);
  const stop = !CALM && chance(0.08) ? between(500, 15_000) : 0;
  let state = "";
  let text = "";
  const limit = start + 6 * 60_000;
  if (stop) {
    await sleep(stop);
    text = (await p.call("chat_stop", { id })).text;
    step(`stop: ${text}`);
    // a server just started: as it says, the chat tells it of the message in a moment, and then it can be stopped
    for (let i = 0; i < 12 && /was started \d+ s ago, and knows nothing/.test(text); i++) {
      await sleep(3000);
      text = (await p.call("chat_stop", { id })).text;
      step(`stop again: ${text}`);
    }
    state = "stopped";
    stoppedMarks.add(q.mark);
    if (!/stopped|over (already|before)/.test(text)) defect(`the stop said: ${text.slice(0, 300)}`, { chat: tab.chat, q: q.mark, steps });
    // what was written by then can be read, as far as the page has it
    const part = await p.call("chat_read", { id });
    const there = (await wholeReply(tab.page)) ?? "";
    if (/so is what its AI had written/.test(text) && !part.error && letters(part.parts[1] ?? "").length < letters(there).length * 0.8 - 100) defect(`${q.mark} (${q.kind}), stopped: ${part.parts[1]?.length} characters of ${there.length} on the page`, { chat: tab.chat, hidden, steps, got: part.parts[1]?.slice(0, 500), there: there.slice(0, 1500) });
  }
  while (!stop) {
    const r = await p.call("chat_status", { id, wait_seconds: 60 });
    text = r.text;
    state = r.text.match(/^state: (.+)/)?.[1] ?? "unknown";
    step(state);
    if (state === "waiting for the user") defect(`${q.mark} is said to wait for the user, and nobody is there`, { chat: tab.chat, steps, text });
    // a server just started: as it says, the chat tells it of the message in a moment
    if (/^This MCP server was started/.test(text)) {
      await sleep(3000);
      continue;
    }
    if (["finished", "failed", "stopped", "unknown"].includes(state)) break;
    if (Date.now() > limit) {
      defect(`no end after ${Math.round((Date.now() - start) / 1000)} s (${state})`, { program: p.name, chat: tab.chat, hidden, q: q.mark, kind: q.kind, steps, pill: await shown(tab.page), replies: await lastReply(tab.page) });
      await tab.page.screenshot({ path: `${LOG}.${q.mark}.png` }).catch(() => undefined);
      await p.call("chat_stop", { id });
      break;
    }
  }
  const endedAt = Date.now();
  // Gemini gives an answer up where the network is gone for long, and says so under what there is of it
  const gaveUp = await givenUp(tab.page);
  if (state === "finished" && gaveUp) defect(`${q.mark} (${q.kind}) is told as finished, and Gemini gave it up: ${gaveUp}`, { chat: tab.chat, hidden, steps, page: await lastReply(tab.page) });
  const sec = Math.round((endedAt - start) / 100) / 10;
  let answer = "";
  if (state === "finished") {
    quiet.delete(tab.chat);
    if (newChat) dead.delete(tab.chat);
    const r = await p.call("chat_read", { id });
    answer = r.parts[1] ?? "";
    const late = Math.round((endedAt - (await tab.page.evaluate(() => (window as unknown as { __changed: number }).__changed).catch(() => endedAt))) / 100) / 10;
    lates.push(late);
    if (late > 15 && !disturbed(tab.chat, start)) defect(`the end of ${q.mark} (${q.kind}) was noticed ${late} s after the page's last change`, { chat: tab.chat, hidden, steps });
    let wrong = r.error ? r.text : q.wrong(answer);
    answered++;
    secs.push(sec);
    // the server was ended while Gemini's tool ran, and Gemini says so
    if (wrong && !r.error && /^(file|steps)$/.test(q.kind) && disturbed(tab.chat, start) && /did not answer|not answering|did not run|not respond|could not (be )?(run|reach|read|connect)|unable to|connection|unavailable|no longer running/i.test(answer)) {
      count("Gemini told that its tool failed, as the server was ended");
      keep({ geminis: q.mark, kind: q.kind, wrong, steps, answer: answer.slice(0, 500) });
      wrong = undefined;
    }
    if (answer === "(an empty answer)") {
      defect(`the answer to ${q.mark} (${q.kind}) is empty`, { chat: tab.chat, hidden, steps, page: await lastReply(tab.page) });
      wrong = undefined;
    }
    if (wrong && !r.error && answer.length < 150 && /encounter\w* an error|hard time fulfilling|문제가 발생했습니다/.test(answer)) {
      count("Gemini answered that it had an error");
      keep({ geminis: q.mark, kind: q.kind, wrong, steps, answer });
      wrong = undefined;
    }
    if (wrong?.startsWith("lacks") || wrong?.startsWith("ends")) {
      // Gemini itself may say that it had an error, or not do all that was asked: then its page has no more either
      await sleep(4000);
      const all = await wholeReply(tab.page);
      const same = all !== null && q.wrong(all) !== undefined && Math.abs(flat(all).length - flat(answer).length) < 60 + flat(all).length * 0.05;
      const noTools = /(don't|do not|cannot|can't) (have|read|access|open)[^]*(tool|file)|no tool calls/i.test(answer.slice(0, 300));
      // a page that was loaded anew since has nothing to compare with: there a whole answer that says it has no tools is Gemini's
      if (same || (all === null && noTools && disturbed(tab.chat, start) && /[.)]\s*$/.test(answer))) {
        if (noTools) {
          count("Gemini says it has no tools");
          say(`NO TOOLS: ${q.mark} ${tab.chat}`);
          const on = await tab.page.evaluate(() => [...document.querySelectorAll(":is(user-query, [data-test-id=user-query]), :is(model-response, [data-test-id=model-response])")].map((e) => `${e.matches("user-query, [data-test-id=user-query]") ? "u" : "m"}${e.textContent?.length} ${/tool instructions:/.test(e.textContent ?? "") ? "INSTRUCTIONS" : /tools updated:/.test(e.textContent ?? "") ? "UPDATE" : ""} ${e.textContent?.trim().slice(-40)}`)).catch(() => []);
          keep({ noTools: q.mark, chat: tab.chat, on });
        } else count(/error|hard time/i.test(answer.slice(0, 200)) ? "Gemini answered that it had an error" : "Gemini's own answer lacks what was asked");
        keep({ geminis: q.mark, kind: q.kind, wrong, steps, answer: answer.slice(0, 500) });
        wrong = undefined;
      }
    }
    if (!wrong && !r.error) {
      const lost = await lostParts(tab.page, q.mark, answer);
      if (lost.length) defect(`the answer to ${q.mark} (${q.kind}) lacks a part of what the page has`, { program: p.name, chat: tab.chat, hidden, lost, answer });
    }
    if (wrong) defect(`the answer to ${q.mark} (${q.kind}) ${wrong.slice(0, 200)}`, { program: p.name, chat: tab.chat, hidden, newChat, steps, answer: `${answer.slice(0, 500)} ... ${answer.slice(-500)}`, page: await lastReply(tab.page) });
    if (chance(0.1)) {
      await sleep(between(1000, 20_000));
      const again = await p.call("chat_read", { id });
      if (again.parts[1] !== answer && !/There is no message|^This MCP server was started/.test(again.text)) defect(`${q.mark} read again is another text`, { first: answer, again: again.text });
    }
  } else if (state === "stopped" && !stop) {
    if (/broke off in the middle/.test(text)) count("Gemini gave the answer up in the middle, and the program was told");
    else defect(`${q.mark} (${q.kind}) was stopped by nobody: ${text.slice(0, 400)}`, { chat: tab.chat, hidden, steps, page: await lastReply(tab.page) });
  } else if (state === "failed" || state === "unknown") {
    if (/gave no answer\. The page says/.test(text)) count("Gemini gave up before the answer began, and the program was told");
    else if (/too long for the chat's input box/.test(text) && Number(text.match(/it has ([\d,]+)/)?.[1].replace(/,/g, "")) > 32_000) count("too long for the input box, and said so");
    else if (!newChat && /takes no more messages/.test(text) && !(await tab.page.evaluate((m) => [...document.querySelectorAll(":is(model-response, [data-test-id=model-response])")].some((r) => r.textContent?.includes(m)), q.mark).catch(() => false))) {
      const dropped = /dropped it/.test(text);
      count(`Gemini ${dropped ? "dropped the message" : "gave no answer"}, and the program was told`);
      if (dropped || quiet.has(tab.chat)) dead.add(tab.chat);
      quiet.add(tab.chat);
      keep({ unanswered: q.mark, kind: q.kind, dropped, sec, steps });
    } else if (disturbed(tab.chat, start)) {
      count(`${state} after something was done to the tab`);
      keep({ failed: q.mark, kind: q.kind, text: text.slice(0, 400), steps });
      // what is told as not sent must not go out by itself later
      if (/could not be put into the chat/.test(text)) {
        await sleep(30_000);
        if (await tab.page.evaluate((m) => [...document.querySelectorAll(":is(user-query, [data-test-id=user-query])")].some((r) => r.textContent?.includes(m)), q.mark).catch(() => false)) defect(`${q.mark} was told as not sent, and went out later`, { chat: tab.chat, hidden, steps });
      }
    } else if (/stood still/.test(text) && silent(tab.page, start, endedAt)) {
      count("Google's server gave no answer, and the program was told");
      keep({ silent: q.mark, kind: q.kind, sec, steps, asked: askedFor(tab.page, start) });
    } else {
      defect(`${q.mark} (${q.kind}) ${state}: ${text.slice(0, 400)}`, { asked: askedFor(tab.page, start), program: p.name, chat: tab.chat, hidden, newChat, steps, page: await lastReply(tab.page), over: await over(tab.page) });
      await tab.page.screenshot({ path: `${LOG}.${q.mark}.png` }).catch(() => undefined);
    }
  }
  count(`${q.kind}: ${state}`);
  keep({ q: q.mark, kind: q.kind, program: p.name, chat: tab.chat, hidden, newChat, state, sec, steps, chars: answer.length });
  say(`${p.name} ${tab.chat} ${q.mark} ${q.kind}${newChat ? ", new chat" : ""}${hidden ? ", hidden" : ""}: ${state} after ${sec} s, ${answer.length} characters`);
}
const letters = (t: string) => t.replace(/[^\p{L}\p{N}]+/gu, "");
/** Paragraphs, items and cells of the last reply whose words are not all in the answer: their HTML. */
async function lostParts(page: Page, mark: string, answer: string): Promise<string[]> {
  const parts = await page
    .evaluate((mark) => {
      // another program may have asked there since: the last reply is the answer to that one then
      const asked = [...document.querySelectorAll(":is(user-query, [data-test-id=user-query])")].flatMap((q) => q.textContent?.match(/Q\d{4}[0-9A-Z]{3}/g) ?? []).at(-1);
      if (asked && asked !== mark) return [];
      const BLOCK = "p, li, td, th, h1, h2, h3, h4, h5, h6, pre";
      const APART = ".hide-from-message-actions, .follow-up-button-container, button, [data-math], source-footnote, sources-carousel-inline";
      const last = [...document.querySelectorAll<HTMLElement>(":is(model-response, [data-test-id=model-response]) :is(message-content, [data-model-response-turn-id])")].at(-1);
      return [...(last?.querySelectorAll<HTMLElement>(BLOCK) ?? [])].filter((e) => !e.querySelector(BLOCK) && !e.closest(APART)).map((e) => {
        // the page's own buttons in a sentence (a source) are no part of the answer
        const words = e.cloneNode(true) as HTMLElement;
        for (const x of words.querySelectorAll("source-footnote, sources-carousel-inline, [data-hide-from-message-actions]")) x.remove();
        return [words.textContent ?? "", e.outerHTML.slice(0, 4000)];
      });
    }, mark)
    .catch(() => []);
  // the address of a link stands between the words in the answer, and not on the page (but for one written out in code)
  const all = [answer, answer.replace(/\]\(https?:[^\s)]*\)/g, "]")].map(letters);
  return parts.filter(([text]) => !all.some((a) => a.includes(letters(text)))).map(([, html]) => html);
}
/** What lies over the page, where a message did not go out. */
const over = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".cdk-overlay-container > *, [role=dialog], [role=alert], [role=status]")].map((e) => `${e.localName}.${e.className}: ${e.innerText.slice(0, 300)}`).filter((x) => x.length > 20)).catch(String);
/** All that the last reply has, shown or not, without the words on the buttons of a JSON tree. */
const wholeReply = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(":is(model-response, [data-test-id=model-response]) :is(message-content, [data-model-response-turn-id])")].at(-1)?.textContent?.replace(/content_copy|Copy path|keyboard_arrow_down/g, "") ?? null).catch(() => null);
/**
 * The page asked for the answer soon after the message, and went on asking till it was stopped: it is not to blame that
 * none came. Google's server ends such a request after a while, and the page asks again.
 */
const silent = (page: Page, from: number, to: number) => {
  let at = from + 15_000;
  for (const r of streamsOf(page, from)) {
    if (r.began > at) return false;
    at = (r.over || to) + 5000;
  }
  return to - from > 30_000 && at >= to && streamsOf(page, from).length > 0;
};
/** The requests since the message, for the log: seconds after it. */
const askedFor = (page: Page, from: number) => {
  const sec = (t: number) => (t ? Math.round((t - from) / 100) / 10 : null);
  return (requests.get(page) ?? []).filter((r) => r.began >= from - 1000 || !r.over).map((r) => `${r.what}: ${sec(r.began)} - ${sec(r.over)} (answer began ${sec(r.answered)}) ${r.how}`);
};
const givenUp = (page: Page) => page.evaluate(() => [...document.querySelectorAll(":is(model-response, [data-test-id=model-response])")].at(-1)?.querySelector("response-failure-notice .failure-message, [data-test-id=response-failure-inline-message]")?.textContent?.trim() ?? "").catch(() => "");
const lastReply = (page: Page) => page.evaluate(() => ({ url: location.href, replies: document.querySelectorAll(":is(model-response, [data-test-id=model-response])").length, last: [...document.querySelectorAll<HTMLElement>(":is(model-response, [data-test-id=model-response])")].at(-1)?.innerText.slice(-500), box: document.querySelector<HTMLElement>(":is(rich-textarea .ql-editor, [data-test-id=prompt-input])")?.innerText.slice(0, 200), send: (document.querySelector(".send-button") ?? document.querySelector("[data-test-id=send-button], [data-test-id=stop-button]"))?.outerHTML.slice(0, 200) })).catch((e: unknown) => String(e));

async function agent(i: number): Promise<void> {
  const p = new Program(`Claude ${i + 1}`);
  // the first half of the time with a tab of its own (one program: all of them at once), then any
  while (!ended) {
    const own = Date.now() - began < (MINUTES / 2) * 60_000 && PROGRAMS > 1;
    const tab = own ? tabs[i % tabs.length] : oneOf(...tabs);
    try {
      await ask(p, tab);
    } catch (e) {
      defect(`a call broke off: ${e instanceof Error ? e.stack : String(e)}`);
    }
    // an agent often goes on at once
    if (!chance(0.25)) await sleep(between(PAUSE * 300, PAUSE * 1700));
  }
}
/** One program that asks all tabs at the same moment, as an agent with several calls in one turn. */
async function fan(): Promise<void> {
  const p = new Program("Claude of all");
  while (!ended) {
    await Promise.all(tabs.map((t) => ask(p, t).catch((e: unknown) => defect(`a call broke off: ${String(e)}`))));
    await sleep(between(PAUSE * 300, PAUSE * 1700));
  }
}

async function around(): Promise<void> {
  while (!ended) {
    await sleep(between(20_000, 90_000));
    if (ended) return;
    const tab = oneOf(...tabs);
    // for a while the user looks at one of the tabs, or at none
    const what = CALM ? oneOf("look", "away") : oneOf("look", "look", "away", "away long", "worker", "server", "server killed", "reload", "close", "offline", "asleep", "user's new chat");
    count(what);
    say(`--- ${what}${/look|reload|close|user/.test(what) ? ` ${tab.chat}` : ""}`);
    if (what === "look") await tab.page.bringToFront();
    else if (what.startsWith("away")) {
      await other.bringToFront();
      if (what === "away long") await sleep(Math.min(between(6, 35) * 60_000, Math.max(0, MINUTES * 60_000 - (Date.now() - began))));
    } else if (what === "worker") await killWorker(h.context).catch(() => undefined);
    else if (what === "close") {
      DISTURBED.set(tab.chat, Date.now());
      await tab.page.close();
      const fresh = await newTab();
      DISTURBED.set(fresh.chat, Date.now());
      // in its place at once: who asks takes the tab from here
      Object.assign(tab, fresh);
      await other.bringToFront();
    } else if (what === "offline") {
      // for all tabs, as where the Wi-Fi goes
      DISTURBED.set("all", Date.now());
      const how = oneOf<"cut" | "still">("cut", "still");
      const ms = between(1000, 60_000);
      say(`    the network is ${how} for ${ms} ms`);
      network.down(how);
      await sleep(ms);
      network.up();
      DISTURBED.set("all", Date.now() + 20_000);
    } else if (what === "asleep") {
      // as when the lid is closed: nothing runs, and the connections are gone when it goes on
      DISTURBED.set("all", Date.now());
      const ms = between(5000, 60_000);
      say(`    for ${ms} ms`);
      const those = [...processes(process.pid, "user-data-dir"), ...(server.pid ? [server.pid] : [])];
      const signal = (s: NodeJS.Signals) => {
        for (const p of those)
          try {
            process.kill(p, s);
          } catch {
            // it ended meanwhile
          }
      };
      signal("SIGSTOP");
      network.down("cut");
      await sleep(ms);
      signal("SIGCONT");
      await sleep(between(500, 8000));
      network.up();
      DISTURBED.set("all", Date.now() + 60_000);
    } else if (what === "user's new chat") {
      DISTURBED.set(tab.chat, Date.now());
      await tab.page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find((a) => a.pathname === "/app" && a.checkVisibility())?.click()).catch(() => undefined);
      await sleep(1000);
      await tab.page.evaluate(() => document.querySelector<HTMLElement>("reset-chat-signed-out-dialog [data-test-id='confirm-button'] button, [data-test-id=reset-chat-signed-out-dialog]:not([data-closed]) [data-test-id=confirm-button]")?.click()).catch(() => undefined);
      DISTURBED.set(tab.chat, Date.now() + 5000);
    } else if (what.startsWith("server")) {
      DISTURBED.set("all", Date.now());
      const gone = new Promise((r) => server.once("exit", r));
      server.kill(what === "server" ? "SIGTERM" : "SIGKILL");
      await gone;
      await sleep(between(0, 5000));
      await startServer();
      DISTURBED.set("all", Date.now());
    } else {
      DISTURBED.set(tab.chat, Date.now());
      await tab.page.reload().catch(() => undefined);
      DISTURBED.set(tab.chat, Date.now() + 5000);
    }
  }
}
setTimeout(() => (ended = true), MINUTES * 60_000);

say(`seed ${SEED}, ${MINUTES} min, ${TABS} tabs, ${PROGRAMS} programs${CALM ? ", calm" : ""}, log ${LOG}`);
await Promise.all([...(PROGRAMS === 1 ? [fan()] : Array.from({ length: PROGRAMS }, (_, i) => agent(i))), Promise.race([around(), new Promise<void>((r) => setTimeout(r, MINUTES * 60_000))])]);
secs.sort((a, b) => a - b);
lates.sort((a, b) => a - b);
say(`seed ${SEED}: ${asked} asked, ${answered} answered (half within ${secs[Math.floor(secs.length / 2)]} s, the longest ${secs.at(-1)} s; the end noticed within ${lates[Math.floor(lates.length / 2)]} s of the page's last change, at most ${lates.at(-1)} s), defects ${defects}`);
console.log([...counts].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${v} ${k}`).join("\n"));
await h.close();
process.exit(defects ? 1 : 0);
