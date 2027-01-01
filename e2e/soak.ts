// The long test of the messages of programs: the built local-mcp-bridge-server, the extension in a Chromium and the
// mock of gemini.google.com, and a program (an MCP client at /ask) that sends, asks, reads and stops at random
// moments while other things happen: the user writes, the page is loaded anew, the extension's service worker is
// ended, the server is started again, the program's connection breaks off, nobody looks at the tab for minutes.
//
//   LMBS_CLI=../local-mcp-bridge-server/dist/cli.js SOAK_MIN=60 [SOAK_SEED=<n>] [SOAK_CALM=1] [SOAK_FROM=<minute>] node e2e/soak.ts
//   (after: node scripts/build.mjs --test)
//
// Each message has a number, and the mock's answer to it follows from that number alone, so an answer that is lost,
// cut or another message's is seen. Looked at: each answer is whole and the message's own, no message is in the chat
// twice or after it was stopped, no command runs twice or is left over after a stop, the next message goes after a
// stop, and the memory of the server and the page. SOAK_CALM: without what starts the server or the page anew, for
// the memory over a long life of both. The seed is printed: with it the same choices are made again (the moments
// they fall on differ a little each time). Exits with 1 after a defect.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Page } from "playwright";
import { auto, killWorker, startHarness } from "./harness.ts";

const CLI = resolve(process.env.LMBS_CLI ?? "../local-mcp-bridge-server/dist/cli.js");
const MINUTES = Number(process.env.SOAK_MIN ?? 60);
const SEED = Number(process.env.SOAK_SEED ?? Math.floor(Math.random() * 1e9));
const CALM = process.env.SOAK_CALM === "1";
/** The minute it begins with, as if it had run till then: 10 begins with the tab out of sight. */
const FROM = Number(process.env.SOAK_FROM ?? 0);
/** The tab is out of sight from the 10th to the 18th minute of each 20: Chrome slows its timers most after 5. */
const HIDDEN = (min: number) => min % 20 >= 10 && min % 20 < 18;
const MOST_DEFECTS = 5;
const TAG = `soak${SEED}`;

// ---------------------------------------------------------------------------------------------------------
// Chance, from the seed

let s = SEED >>> 0;
function rnd(): number {
  s = (s + 0x6d2b79f5) >>> 0;
  let x = s;
  x = Math.imul(x ^ (x >>> 15), x | 1);
  x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => Math.round(a + rnd() * (b - a));
const oneOf = <T>(...of: T[]): T => of[Math.floor(rnd() * of.length)];
const chance = (p: number) => rnd() < p;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------
// What is asked and answered

type Kind = "plain" | "korean" | "long" | "tool";
interface Ask {
  n: number;
  kind: Kind;
  /** How long the answer is written, and how many characters it has. */
  ms: number;
  len: number;
  /** How long the command runs, in seconds. */
  sec: number;
}

/** The whole answer to a message; also runs in the page, so it uses nothing from here. */
function answerOf(a: Ask): string {
  const words = a.kind === "korean" ? ["가나다라", "답은 이렇습니다", "한글 문장", "끝까지 읽어 주세요", "값은"] : ["the", "answer", "goes on", "with words", "and numbers"];
  const parts = [`Answer ${a.n} begins.`];
  let size = 0;
  for (let i = 0; size < a.len; i++) {
    const line = Array.from({ length: 12 }, (_, k) => `${words[(i * 7 + k * 3 + a.n) % words.length]} ${(i * 31 + k * 17 + a.n * 13) % 9973}`).join(" ");
    parts.push(line);
    size += line.length;
  }
  parts.push(`Answer ${a.n} ends.`);
  return parts.join(" ");
}
const bare = (t: string) => t.replace(/\s+/g, "");

/** What the mock heard, in order: a message, the results of a tool, a message of the user; and when it finished one. */
interface Heard {
  what: "ask" | "results" | "user" | "finished";
  n: number;
  at: number;
  /** Messages in the chat before it. */
  before: number;
}
const heard: Heard[] = [];
const times = (n: number, what: Heard["what"]) => heard.filter((h) => h.n === n && h.what === what);

/** The mock's side, in the page: what it answers, and timers that go on at their pace in a tab nobody looks at, as a real page's network does. */
function inPage(tag: string): void {
  const w = window as unknown as Record<string, unknown> & { __sent: string[]; __hear(h: object): void; answerOf(a: Ask): string };
  const clock = new Worker(URL.createObjectURL(new Blob(["onmessage = (e) => setTimeout(() => postMessage(e.data[0]), e.data[1])"])));
  const due = new Map<number, () => void>();
  let ids = 0;
  clock.onmessage = (e: MessageEvent<number>) => {
    const f = due.get(e.data);
    due.delete(e.data);
    f?.();
  };
  w.setTimeout = (f: () => void, ms = 0) => {
    due.set(++ids, f);
    clock.postMessage([ids, ms]);
    return ids;
  };
  w.clearTimeout = (id: number) => due.delete(id);
  w.__stream = true;
  let last: Ask | null = null;
  const tell = (what: string, n: number) => w.__hear({ what, n, before: document.querySelectorAll("user-query").length - 1 });
  w.__finished = () => last && tell("finished", last.n);
  w.__answer = (text: string) => {
    w.__sent.length = 0;
    const user = [...text.matchAll(/USER (\d+)/g)].at(-1);
    if (user) {
      last = null;
      w.__delay = 1500;
      tell("user", Number(user[1]));
      return `To the user ${user[1]}.`;
    }
    const asked = [...text.matchAll(/SOAK (\{.*?\})/g)].at(-1);
    if (asked) {
      last = JSON.parse(asked[1]) as Ask;
      tell("ask", last.n);
      w.__delay = last.kind === "tool" ? 400 : last.ms;
      if (last.kind !== "tool") return w.answerOf(last);
      const name = `${tag}-${last.n}`;
      // one child in the shell's group, one in a group of its own
      const command = `echo ${last.n} >> runs.txt; (exec -a ${name}-a sleep ${last.sec}) & perl -e 'setpgrp(0,0); exec {"sleep"} "${name}-b", "${last.sec}"' & wait; echo ran ${last.n}`;
      return `I run it.\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool: "run_command", arguments: { command } } })}\n\`\`\``;
    }
    if (!last) return "What?";
    tell("results", last.n);
    w.__delay = last.ms;
    return w.answerOf(last);
  };
}

// ---------------------------------------------------------------------------------------------------------
// The report

const began = Date.now();
const recent: string[] = [];
const counts = new Map<string, number>();
const count = (what: string) => counts.set(what, (counts.get(what) ?? 0) + 1);
let defects = 0;
const clockNow = () => `${((Date.now() - began) / 1000).toFixed(1).padStart(7)}s`;
function note(line: string): void {
  recent.push(`${clockNow()} ${line}`);
  if (recent.length > 60) recent.shift();
}
function defect(what: string): void {
  defects++;
  console.log(`${clockNow()} DEFECT: ${what}\n${recent.map((l) => `    ${l}`).join("\n")}\n  heard last: ${JSON.stringify(heard.slice(-8))}`);
  recent.length = 0;
}

// ---------------------------------------------------------------------------------------------------------
// The server, the page, the program

const h = await startHarness({ plain: true });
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
let serverLog: string[] = [];
let serverAt = 0;
async function startServer(): Promise<void> {
  const p = spawn(process.execPath, [CLI, "--home", h.dir, "--instructions", "GEMINI.md", "--config", config, "--port", String(port)], { cwd: h.dir, stdio: ["ignore", "pipe", "pipe"] });
  server = p;
  await new Promise<void>((ok, no) => {
    const take = (c: Buffer) => {
      const t = c.toString();
      serverLog.push(...t.split("\n").map((l) => l.slice(0, 200)));
      if (serverLog.length > 80) serverLog = serverLog.slice(-60);
      if (t.includes("Tools:")) ok();
    };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    p.on("exit", (code) => no(new Error(`the server exited with ${code}`)));
    setTimeout(() => no(new Error("the server did not start")), 15_000).unref();
  });
  serverAt = Date.now();
}
async function endServer(signal: NodeJS.Signals): Promise<void> {
  const p = server;
  const gone = new Promise((r) => p.once("exit", r));
  p.kill(signal);
  await gone;
}
await startServer();

const page: Page = await h.context.newPage();
const mock = readFileSync(join(import.meta.dirname, "mock-gemini.html"), "utf8");
await h.context.route("https://gemini.google.com/**", (r) => r.fulfill({ contentType: "text/html", body: mock }));
await page.exposeFunction("__hear", (e: Omit<Heard, "at">) => {
  heard.push({ ...e, at: Date.now() });
  note(`the chat: ${e.what} ${e.n}`);
});
await page.addInitScript({ content: `window.answerOf = ${answerOf.toString()}; (${inPage.toString()})(${JSON.stringify(TAG)});` });
page.on("pageerror", (e) => note(`page error: ${e.message}`));
await h.setSettings({ servers: [{ id: "local", name: "local", url: `http://127.0.0.1:${port}/mcp`, token, enabled: true }], maxProgramMessages: 1000, ...auto("run_command") });
await page.goto("https://gemini.google.com/app");
await h.toggle(page);
await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
await page.locator("gmb-status .pill").click();
await page.locator("gmb-status input[data-switch=programs]").click();
await page.locator("gmb-status button.programs").waitFor();
await page.locator("gmb-status .pill").click();
const other = await h.context.newPage();
await page.bringToFront();

interface Said {
  text: string;
  error: boolean;
  parts: string[];
}
let program: Client;
async function connect(): Promise<void> {
  const c = new Client({ name: "soak", title: "Soak", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/ask`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  program = c;
}
await connect();
/** A call of the program; throws when the connection broke off. */
async function call(name: string, args: Record<string, unknown>, signal?: AbortSignal, who = program): Promise<Said> {
  const r = await who.callTool({ name, arguments: args }, undefined, { signal, timeout: 330_000 });
  const parts = (r.content as { text: string }[]).map((c) => c.text);
  const said = { text: parts.join("\n"), error: r.isError === true, parts };
  note(`${name} ${JSON.stringify(args).slice(0, 90)} -> ${said.error ? "error: " : ""}${said.text.replace(/\n/g, " | ").slice(0, 160)}`);
  return said;
}
/** The same while the server may be away: tried again for a while. */
async function callThrough(name: string, args: Record<string, unknown>): Promise<Said> {
  const end = Date.now() + 30_000;
  for (;;) {
    try {
      return await call(name, args);
    } catch (e) {
      note(`${name}: ${String(e).slice(0, 100)}`);
      if (Date.now() > end) throw e;
      await sleep(300);
      await connect().catch(() => undefined);
    }
  }
}

const processes = (n: number) =>
  execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 1e8 })
    .split("\n")
    .filter((l) => l.includes(`${TAG}-${n}-`) && !l.includes("exec -a"));

// ---------------------------------------------------------------------------------------------------------
// A round: one message, from the send to its end

let n = 0;
let users = 0;
let hiddenNow = false;
/** Something happened after which the page may be a moment away: a refused send is tried again. */
let unsettled = true;
/** Asked, with what became of it: looked at again later, and at the end. */
const finished: { a: Ask; id: string }[] = [];
const stopped = new Map<number, { at: number; inChat: boolean }>();

function newAsk(): Ask {
  const kind = oneOf<Kind>("plain", "plain", "korean", "long", "tool", "tool");
  const len = kind === "long" ? oneOf(20_000, 60_000, 200_000, 600_000) : between(20, 3000);
  return { n: ++n, kind, ms: between(200, kind === "long" ? 6000 : 4000), len, sec: between(0, 5) };
}

async function send(a: Ask, newChat: boolean): Promise<string | null> {
  const args = { message: `SOAK ${JSON.stringify(a)}`, ...(newChat ? { new_chat: true } : {}) };
  const end = Date.now() + 40_000;
  for (;;) {
    const r = await callThrough("chat_send", args);
    if (!r.error) {
      const id = r.text.match(/^Message (\w+)/)?.[1];
      if (!id) defect(`chat_send returned no id: ${r.text.slice(0, 200)}`);
      return id ?? null;
    }
    if (!unsettled) {
      defect(`the message ${a.n} was refused, though nothing was under way: ${r.text.slice(0, 300)}`);
      unsettled = true;
    }
    if (Date.now() > end) {
      defect(`no message could be sent for 40 s: ${r.text.slice(0, 300)}`);
      return null;
    }
    await sleep(500);
  }
}

/** Also just after the server started, when the chat may still tell of the message. */
const notKnown = (r: Said) => /^(There is no message|This MCP server was started)/.test(r.text);
const stateOf = (r: Said) => r.text.match(/^state: (.+)/)?.[1] ?? (notKnown(r) ? "unknown" : `? ${r.text.slice(0, 80)}`);
const OVER = ["finished", "stopped", "failed"];

/** Waits till the message is over. "unknown": the server that had it is gone, and the page did not have it either. */
async function untilOver(id: string, a: Ask, userAtIt = false): Promise<{ state: string; text: string }> {
  const end = Date.now() + 90_000 + a.ms + a.sec * 1000;
  let unknown = 0;
  for (;;) {
    const r = await callThrough("chat_status", { id, wait_seconds: between(0, 8) });
    const state = stateOf(r);
    if (OVER.includes(state)) return { state, text: r.text };
    if (state === "unknown") {
      unknown ||= Date.now();
      if (Date.now() - unknown > 35_000) return { state, text: r.text };
      await sleep(500);
    } else unknown = 0;
    // the user sees that a part of what they typed on is still there, and sends it
    if (userAtIt && state === "waiting for the user" && Date.now() > end - 75_000 && (await page.locator("rich-textarea .ql-editor").innerText()).trim()) await pressEnter();
    if (Date.now() > end) {
      defect(`the message ${a.n} never ended: ${r.text}`);
      await callThrough("chat_stop", { id });
      unsettled = true;
      return { state: "never", text: r.text };
    }
    await sleep(between(0, 300));
  }
}

async function checkAnswer(id: string, a: Ask, again = false): Promise<void> {
  const r = await callThrough("chat_read", { id });
  if (again && notKnown(r)) return;
  if (r.error || r.parts.length !== 2 || bare(r.parts[1]) !== bare(answerOf(a)))
    defect(`the answer to ${a.n}${again ? ", read again," : ""} is not its own: ${r.parts.length > 1 ? `${r.parts[1].slice(0, 120)} ... ${r.parts[1].slice(-120)} (${r.parts[1].length} characters)` : r.text.slice(0, 300)}`);
  else count(again ? "read again" : "answers read");
}

interface Trouble {
  what: string;
  /** What the message may end as, besides being answered. */
  may: string[];
  at?: number;
  run(id: string, a: Ask): Promise<void>;
}
const TROUBLES: Trouble[] = [
  {
    what: "worker ended",
    may: [],
    run: async () => killWorker(h.context),
  },
  {
    what: "page loaded anew",
    may: ["failed"],
    run: async () => {
      await page.reload();
    },
  },
  {
    what: "server restarted",
    may: ["unknown"],
    run: async () => {
      await endServer(oneOf<NodeJS.Signals>("SIGTERM", "SIGINT", "SIGKILL"));
      await sleep(oneOf(0, 500, between(1000, 6000)));
      await startServer();
      await connect();
    },
  },
];

/** The program's connection breaks off while it waits; another one goes on with the id. */
async function breakOff(id: string): Promise<void> {
  const ctrl = new AbortController();
  const held = call("chat_status", { id, wait_seconds: 60 }, ctrl.signal).catch(() => undefined);
  await sleep(between(50, 2500));
  if (chance(0.5)) ctrl.abort();
  else await program.close();
  await held;
  await connect();
  count("connection broken off");
}

async function userWrites(sendsIt: boolean): Promise<void> {
  const ed = page.locator("rich-textarea .ql-editor");
  await ed.click();
  await page.keyboard.type(`USER ${++users}`, { delay: 15 });
  if (sendsIt) await pressEnter();
}

/** Enter, and again where text is still there: typed on in a message that was on its way, a part of it may stay. */
async function pressEnter(): Promise<void> {
  const ed = page.locator("rich-textarea .ql-editor");
  await ed.click();
  await page.keyboard.press("Enter");
  // now and then the next is typed at once
  if (chance(0.3)) return;
  for (let i = 0; i < 3; i++) {
    await sleep(1500);
    if (!(await ed.innerText()).trim()) return;
    count("text left after Enter, sent again");
    await page.keyboard.press("Enter");
  }
  defect("the user's text stays in the box after three times Enter");
}

async function stopIt(id: string, a: Ask): Promise<string> {
  const r = await callThrough("chat_stop", { id });
  const at = Date.now();
  if (r.text.startsWith("It was stopped before it went into the chat")) {
    stopped.set(a.n, { at, inChat: false });
    count("stopped before it went in");
  } else if (r.text.startsWith("It was stopped.")) {
    stopped.set(a.n, { at, inChat: true });
    count(a.kind === "tool" ? "stopped, a tool's message" : "stopped while writing");
    const got = await callThrough("chat_read", { id });
    const whole = bare(answerOf(a));
    if (!got.error && got.parts.length === 2) {
      const part = bare(got.parts[1]);
      if (part && !whole.startsWith(part) && !(a.kind === "tool" && part.startsWith("Irunit."))) defect(`what there was of ${a.n} when it was stopped is not its own: ${got.parts[1].slice(0, 200)}`);
    }
  } else if (/over (already|before)/.test(r.text)) count("stop came after the end");
  else {
    defect(`the stop of ${a.n} said: ${r.text.slice(0, 300)}`);
    unsettled = true;
  }
  if (a.kind === "tool") {
    let left = processes(a.n);
    for (let i = 0; left.length && i < 10; i++) {
      await sleep(100);
      left = processes(a.n);
    }
    if (left.length) defect(`processes left over after the stop of ${a.n}: ${left.join("; ")}`);
  }
  return r.text;
}

async function round(): Promise<void> {
  const a = newAsk();
  const plan = oneOf("answer", "answer", "answer", "stop", "stop", "stop at the end", "busy", "user", "trouble", "trouble", "break off", "lost send");
  const newChat = chance(0.3);
  const troubled = plan === "trouble" && !CALM ? oneOf(...TROUBLES) : null;
  note(`--- ${a.n}: ${plan}${troubled ? `, ${troubled.what}` : ""}${newChat ? ", new chat" : ""}${hiddenNow ? ", hidden" : ""} ${JSON.stringify(a)}`);

  if (plan === "user" && !hiddenNow) {
    // the user is writing, or has just sent something, when the message comes
    const sends = chance(0.6);
    await userWrites(sends);
    const id = await send(a, newChat);
    if (!id) return;
    await sleep(between(0, 2500));
    if (!sends) {
      if (times(a.n, "ask").length) defect(`the message ${a.n} went in while the user was writing`);
      if (chance(0.5)) {
        const said = await stopIt(id, a);
        if (!said.includes("before it went")) defect(`stopped while the user was writing: ${said}`);
        const box = (await page.locator("rich-textarea .ql-editor").innerText()).trim();
        if (box !== `USER ${users}`) defect(`the user's words are not there any more: ${JSON.stringify(box)}`);
        await pressEnter();
        count("user went first, stopped");
        return;
      }
      await pressEnter();
    }
    const r = await untilOver(id, a, true);
    if (r.state !== "finished") defect(`the message ${a.n} after the user's: ${r.text}`);
    else await done(id, a, newChat);
    if (times(users, "user").length !== 1) defect(`the user's message ${users} was sent ${times(users, "user").length} times`);
    count("user went first");
    return;
  }

  if (plan === "lost send") {
    // the connection breaks off while the message is handed over: it is in the list, or was never taken
    if (unsettled) await settle();
    const ctrl = new AbortController();
    const sending = call("chat_send", { message: `SOAK ${JSON.stringify(a)}`, ...(newChat ? { new_chat: true } : {}) }, ctrl.signal).catch(() => undefined);
    await sleep(between(0, 6));
    ctrl.abort();
    await sending;
    await connect();
    await sleep(200);
    const listed = await callThrough("chat_status", {});
    const id = listed.text.match(new RegExp(`- (\\w+) \\(Soak\\)[^\\n]*"SOAK \\{"n":${a.n},`))?.[1];
    count(id ? "send broken off, found in the list" : "send broken off, not taken");
    if (!id) return;
    const r = await untilOver(id, a);
    if (r.state !== "finished") defect(`the message ${a.n} whose send broke off: ${r.text}`);
    else await done(id, a, newChat);
    return;
  }

  const id = await send(a, newChat);
  if (!id) return;
  const inChat = async () => {
    for (let i = 0; i < 300 && !times(a.n, "ask").length; i++) await sleep(50);
  };

  if (plan === "stop" || plan === "stop at the end") {
    if (plan === "stop") await sleep(between(0, 1000 + a.ms + (a.kind === "tool" ? a.sec * 1000 : 0)));
    else {
      // in the moment the answer is finished, or the command ends
      await inChat();
      await sleep(Math.max(0, (a.kind === "tool" ? 400 + a.sec * 1000 + (chance(0.5) ? a.ms : 0) : a.ms) + between(-300, 900)));
    }
    const heldBack = chance(0.2) ? callThrough("chat_status", { id, wait_seconds: 30 }) : null;
    await stopIt(id, a);
    if (heldBack && !OVER.includes(stateOf(await heldBack))) defect(`a status that waited for ${a.n} did not end with the stop`);
    unsettled = false;
    const r = await callThrough("chat_status", { id });
    if (stateOf(r) === "finished") await done(id, a, newChat);
    return;
  }

  if (plan === "busy") {
    await sleep(between(0, 1500));
    const early = await callThrough("chat_read", { id });
    if (!early.error && !times(a.n, "finished").length) defect(`the answer to ${a.n} was read before there was one: ${early.text.slice(0, 200)}`);
    const second = await callThrough("chat_send", { message: `SOAK ${JSON.stringify({ ...a, n: -a.n })}` });
    if (!second.error && stateOf(await callThrough("chat_status", { id })) !== "finished") defect(`a second message was taken while ${a.n} was under way: ${second.text}`);
    if (!second.error) {
      await untilOver(second.text.match(/^Message (\w+)/)![1], a);
    } else count("refused while busy");
  }
  if (plan === "break off") await breakOff(id);
  let tookAt = 0;
  if (troubled) {
    await sleep(between(0, 1500 + a.ms + (a.kind === "tool" ? a.sec * 1000 : 0)));
    tookAt = Date.now();
    unsettled = true;
    await troubled.run(id, a);
    count(troubled.what);
  }
  const r = await untilOver(id, a);
  if (r.state === "finished") {
    await done(id, a, newChat);
    if (!troubled) unsettled = false;
  } else if (r.state !== "never") {
    if (!troubled?.may.includes(r.state)) defect(`the message ${a.n} ended as ${r.state}${troubled ? ` (${troubled.what})` : ""}: ${r.text}`);
    else if (r.state === "unknown") {
      const end = times(a.n, "finished").at(-1);
      // the server that had the answer is gone: only then may it be gone
      if (times(a.n, "ask").length && !(end && end.at < tookAt)) defect(`the answer to ${a.n} was lost with the server, though the page still had it`);
      count("gone with the server");
    } else count("failed as the page was loaded anew");
  }
}

/** What holds of each message that was answered. */
async function done(id: string, a: Ask, newChat: boolean): Promise<void> {
  await checkAnswer(id, a);
  const asked = times(a.n, "ask");
  if (asked.length !== 1) defect(`the message ${a.n} was answered, and went in ${asked.length} times`);
  if (newChat && asked[0]?.before !== 0) defect(`the message ${a.n} was to be the first of a new chat, and ${asked[0]?.before} were before it`);
  finished.push({ a, id });
  if (chance(0.3)) {
    const old = finished[Math.max(0, finished.length - between(1, 40))];
    await checkAnswer(old.id, old.a, true);
  }
}

/** Waits till the chat takes a message again. */
async function settle(): Promise<void> {
  for (let i = 0; i < 80; i++) {
    const r = await callThrough("chat_status", {});
    if (r.text.includes(": ready: ")) {
      unsettled = false;
      return;
    }
    await sleep(500);
  }
  defect("the chat was not ready again within 40 s");
}

// ---------------------------------------------------------------------------------------------------------
// Memory

const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;
const memory: { min: number; server: number; page: number; nodes: number; listeners: number; serverAge: number }[] = [];
async function measure(): Promise<void> {
  if (!hiddenNow) await page.evaluate(() => (window as unknown as { __newChat(): void }).__newChat());
  await sleep(1500);
  const cdp = await h.context.newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  const dom = await cdp.send("Memory.getDOMCounters");
  await cdp.detach();
  const rss = Number(execFileSync("ps", ["-o", "rss=", "-p", String(server.pid)], { encoding: "utf8" })) * 1024;
  const m = { min: Math.round((Date.now() - began) / 60_000), server: mb(rss), page: mb(heap.usedSize), nodes: dom.nodes, listeners: dom.jsEventListeners, serverAge: Math.round((Date.now() - serverAt) / 60_000) };
  memory.push(m);
  console.log(`${clockNow()} rounds ${n}, defects ${defects}; server ${m.server} MB (up ${m.serverAge} min), page ${m.page} MB, ${m.nodes} nodes, ${m.listeners} listeners${hiddenNow ? "; hidden" : ""}`);
}

console.log(`seed ${SEED}, ${MINUTES} min${CALM ? ", calm" : ""}, server ${execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" }).trim()}, load ${execFileSync("uptime", { encoding: "utf8" }).split("load averages: ")[1]?.trim()}`);
let measuredAt = 0;
while (Date.now() - began < MINUTES * 60_000 && defects < MOST_DEFECTS) {
  const min = FROM + (Date.now() - began) / 60_000;
  if (HIDDEN(min) !== hiddenNow) {
    hiddenNow = !hiddenNow;
    await (hiddenNow ? other : page).bringToFront();
    await sleep(300);
    const is = await page.evaluate(() => document.hidden);
    if (is !== hiddenNow) defect(`the tab says hidden: ${is}, and should say ${hiddenNow}`);
    if (hiddenNow) count("times hidden");
  }
  if (Date.now() - measuredAt > 120_000) {
    await settle();
    await measure();
    measuredAt = Date.now();
    unsettled = true;
  }
  try {
    await round();
  } catch (e) {
    defect(`the round failed: ${e instanceof Error ? e.stack : String(e)}\n  server: ${serverLog.slice(-15).join("\n    ")}`);
    unsettled = true;
    await connect().catch(() => undefined);
  }
  if (chance(0.2)) await sleep(between(0, 3000));
}

// ---------------------------------------------------------------------------------------------------------
// At the end: what may have come late

await sleep(3000);
for (const [k, st] of stopped) {
  const asks = times(k, "ask").length;
  if (asks > (st.inChat ? 1 : 0)) defect(`the message ${k} was stopped ${st.inChat ? "in the chat" : "before it went in"}, and went in ${asks} times`);
  const late = heard.filter((x) => x.n === k && x.what === "results" && x.at > st.at + 100);
  if (late.length) defect(`the results of ${k} went into the chat after its stop`);
}
for (let k = 1; k <= n; k++) if (times(k, "ask").length > 1) defect(`the message ${k} went in ${times(k, "ask").length} times`);
const runs = existsSync(join(h.dir, "runs.txt")) ? readFileSync(join(h.dir, "runs.txt"), "utf8").trim().split("\n") : [];
if (new Set(runs).size !== runs.length) defect(`commands ran more than once: ${runs.filter((r, i) => runs.indexOf(r) !== i).join(", ")}`);
await settle();
await measure();
await endServer("SIGTERM");
const left = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 1e8 })
  .split("\n")
  .filter((l) => l.includes(`${TAG}-`));
if (left.length) defect(`processes left over at the end: ${left.join("; ")}`);
await h.close();
console.log(`seed ${SEED}: ${((Date.now() - began) / 60_000).toFixed(1)} min, ${n} messages, ${runs.length} commands, defects ${defects}`);
console.log([...counts].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${v} ${k}`).join("\n"));
process.exit(defects ? 1 : 0);
