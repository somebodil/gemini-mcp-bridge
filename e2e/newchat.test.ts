// New chats on chat pages made to trip the extension up (mock-hostile.html), learned and not learned: a list of the
// chats shows each old chat's last message (in a nav, in plain divs, in a web component of its own, or as cards on
// the new chat's home page), the new chat keeps the address or goes to / at once and gets its own address with its
// first reply, the old turns stay in the page hidden or are taken away late, a greeting stands where the list was,
// the list keeps only the last turns or is drawn anew all the time, everything is in a closed shadow root.
//
// In each: the first message of the old chat carries the instructions, the next ones do not (also when the first
// one is no longer on the page); the first message of the new chat carries them again, a call in its answer goes
// round, and the next message carries nothing again. One page cannot be told from the old chat without learning it
// (looksOld below): there the test holds what the README says of it, that the new chat gets no instructions.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { ElementHandle, Page } from "playwright";
import { MARK } from "../src/shared/protocol.ts";
import { auto, startHarness, type Harness } from "./harness.ts";
import { box, button, closeResults, startLearning } from "./learning.ts";

const MOCK = readFileSync(join(import.meta.dirname, "mock-hostile.html"), "utf8");
const SITE = "https://newchat.example.test";
const call = (tool: string, args: Record<string, unknown>) => `Let me check.\n\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool, arguments: args } }, null, 2)}\n\`\`\``;

let h: Harness;

before(async () => {
  h = await startHarness();
  await h.context.route(`${SITE}/**`, (route) => route.fulfill({ contentType: "text/html", body: MOCK }));
  writeFileSync(join(h.dir, "a-file.txt"), "content of a file\n");
});
after(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.setSettings(auto("list_directory"));
  await h.worker.evaluate(() => chrome.storage.local.remove(["given", "layouts"]));
  h.calls.length = 0;
});

interface Opts {
  chats?: "nav" | "div" | "shadow" | "cards";
  address?: boolean;
  virtual?: number;
  redraw?: number;
  closedShadow?: boolean;
}

interface NewChat {
  address: "same" | "home";
  view: "clear" | "keep" | "landing";
  lateMs?: number;
}

type MockWindow = { __sent: string[]; __root: ShadowRoot | HTMLElement; __newChat: (n: NewChat) => void };

interface Chat {
  page: Page;
  logs: string[];
}

async function open(opts: Opts, replies: string[]): Promise<Chat> {
  const page = await h.context.newPage();
  const logs: string[] = [];
  page.on("console", (msg) => {
    if (msg.text().startsWith("[gmb]")) logs.push(msg.text());
  });
  await page.addInitScript(
    ([o, r]) => {
      localStorage.setItem("gmb-debug", "1");
      Object.assign(window, { __opts: o, __replies: r, __stepMs: 150 });
    },
    [opts, replies] as const,
  );
  await page.goto(`${SITE}/`);
  assert.equal(await h.toggle(page), true);
  await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
  return { page, logs };
}

/** An element of the mock, also inside its closed shadow root. */
async function el(page: Page, sel: string): Promise<ElementHandle<Element>> {
  const handle = await page.evaluateHandle((s) => (window as unknown as MockWindow).__root.querySelector(s), sel);
  const e = handle.asElement();
  assert.ok(e, sel);
  return e;
}

const sent = (page: Page) => page.evaluate(() => (window as unknown as MockWindow).__sent);
const waitSent = (page: Page, n: number, timeout = 30_000) => page.waitForFunction((k) => (window as unknown as MockWindow).__sent.length >= k, n, { timeout });

async function waitLog(c: Chat, pattern: RegExp, times: number, timeout = 30_000): Promise<void> {
  const end = Date.now() + timeout;
  while (c.logs.filter((l) => pattern.test(l)).length < times) {
    if (Date.now() > end) throw new Error(`no log ${pattern} x${times}; got:\n${c.logs.join("\n")}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function learn(page: Page): Promise<void> {
  await startLearning(page);
  await (await el(page, ".editor")).click();
  await page.waitForFunction(() => (window as unknown as MockWindow).__root.querySelector<HTMLElement>(".editor")?.innerText.includes("gmb_test"));
  await (await el(page, ".send")).click();
  await box(page).filter({ hasText: "Everything seen" }).waitFor({ timeout: 30_000 });
  await button(page, "Stop learning").click();
  await box(page).filter({ hasText: "What the extension learned" }).waitFor();
  await closeResults(page);
}

async function say(page: Page, text: string): Promise<void> {
  await (await el(page, ".editor")).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

const FOLDER = "What is in my folder?";

async function scenario(opts: Opts, nc: NewChat, learned: boolean, looksOld = false): Promise<void> {
  const c = await open(opts, ["Hello.", "Hi.", "Hey.", call("list_directory", { path: h.dir }), "There is a-file.txt.", "Fine."]);
  try {
    const first = learned ? 1 : 0;
    if (learned) await learn(c.page);
    const at = async (i: number) => (await sent(c.page))[first + i];
    let answers = 0;
    // the old chat: the instructions once, also when the page no longer shows them
    for (const [i, text] of ["the first question here", "the second question here", "the third question here"].entries()) {
      await say(c.page, text);
      await waitSent(c.page, first + i + 1);
      const s = await at(i);
      if (i === 0) assert.ok(s.startsWith(MARK.instructions) && s.endsWith(text), `old chat, first message: ${s.slice(0, 60)}`);
      else assert.equal(s, text, "old chat: nothing goes along again");
      await waitLog(c, /answer without calls/, ++answers);
    }
    await c.page.evaluate((n) => (window as unknown as MockWindow).__newChat(n), nc);
    // the page draws the new chat (late, when it does so)
    await c.page.waitForTimeout((nc.lateMs ?? 0) + 800);
    // the new chat: the instructions again, and a call goes round
    await say(c.page, FOLDER);
    await waitSent(c.page, first + 4);
    const q = await at(3);
    if (looksOld) {
      assert.equal(q, FOLDER, "new chat, taken for the old one: no instructions");
      return;
    }
    assert.ok(q.startsWith(MARK.instructions), `new chat, first message: ${q.slice(0, 60)}`);
    assert.ok(q.endsWith(FOLDER), q.slice(-60));
    await waitSent(c.page, first + 5);
    assert.match(await at(4), /^\[MCP Bridge · results\]\n#1 list_directory → ok/);
    assert.deepEqual(h.calls, ["list_directory"]);
    await waitLog(c, /answer without calls/, ++answers);
    // and not again
    await say(c.page, "the last question here");
    await waitSent(c.page, first + 6);
    assert.equal(await at(5), "the last question here", "new chat: nothing goes along again");
  } finally {
    await c.page.close();
  }
}

const CASES: { name: string; opts: Opts; nc: NewChat; looksOld?: boolean }[] = [
  { name: "a list of chats in plain divs shows the last message, the address stays", opts: { chats: "div", address: true }, nc: { address: "same", view: "clear" } },
  {
    name: "a list of chats in a web component of its own, the new chat goes to / and gets its address with its answer",
    opts: { chats: "shadow", address: true },
    nc: { address: "home", view: "clear" },
  },
  {
    name: "the new chat's home page shows the old chats as cards, where the list was",
    opts: { chats: "cards", address: true },
    nc: { address: "same", view: "landing" },
    // not learned, a card that shows the old chat's last message in the middle of a new chat at the same address
    // cannot be told from that message in the conversation
    looksOld: true,
  },
  {
    name: "the old turns stay in the page, hidden, before the new chat's list of the same kind",
    opts: { chats: "div", address: true },
    nc: { address: "same", view: "keep" },
  },
  { name: "the address changes at once, the old turns are taken away 1.5 s later", opts: { chats: "nav", address: true }, nc: { address: "home", view: "clear", lateMs: 1500 } },
  { name: "a virtual list that keeps the last two turns", opts: { chats: "div", address: true, virtual: 2 }, nc: { address: "same", view: "clear" } },
  {
    name: "everything in a closed shadow root, drawn anew every 300 ms",
    opts: { chats: "shadow", address: true, closedShadow: true, redraw: 300 },
    nc: { address: "same", view: "clear" },
  },
];

describe("new chats on hostile pages, learned", () => {
  for (const k of CASES) it(k.name, () => scenario(k.opts, k.nc, true));
});

describe("new chats on hostile pages, not learned", () => {
  for (const k of CASES) it(k.looksOld ? `${k.name}: taken for the old chat` : k.name, () => scenario(k.opts, k.nc, false, k.looksOld));
});
