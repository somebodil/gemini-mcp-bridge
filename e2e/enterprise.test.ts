// A page built the way public code that works with Gemini Enterprise describes it (mock-enterprise.html), served at
// its address: every part in open shadow roots of its own, a ProseMirror-like box two roots down whose Submit button
// is there only while it holds text, a list of chats titled by their first message (the instructions) that is not a
// <nav>, a new chat that is a home page of another build at the same address for every new chat, becoming a
// conversation with its own address. Learned and not learned, with each way the page may go: the address gets its
// session when the message goes out or when the answer is written, the old conversation stays in the page hidden,
// the home page shows the chats' titles as cards.
//
// In each: a call goes round from the home page; later messages carry nothing; a new chat (by the list's button)
// carries the instructions again, a call goes round there too, and the next message carries nothing.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import { MARK } from "../src/shared/protocol.ts";
import { auto, startHarness, type Harness } from "./harness.ts";
import { enterpriseEditor, learnEnterprise } from "./learning.ts";

const MOCK = readFileSync(join(import.meta.dirname, "mock-enterprise.html"), "utf8");
const SITE = "https://vertexaisearch.cloud.google.com";
const HOME = "/home/cid/8f3e2d1a";
const call = (tool: string, args: Record<string, unknown>) => `I will look.\n\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool, arguments: args } }, null, 2)}\n\`\`\``;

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
  sessionAt?: "submit" | "answer";
  keepOld?: boolean;
  recent?: boolean;
}

type MockWindow = { __sent: string[]; __newChat: () => void };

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
  await page.goto(`${SITE}${HOME}`);
  assert.equal(await h.toggle(page), true);
  await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
  return { page, logs };
}

const sent = (page: Page) => page.evaluate(() => (window as unknown as MockWindow).__sent);

/** Waits for the `n`th message; when it does not come, says what the extension wrote meanwhile. */
async function waitSent(c: Chat, n: number, timeout = 30_000): Promise<void> {
  try {
    await c.page.waitForFunction((k) => (window as unknown as MockWindow).__sent.length >= k, n, { timeout });
  } catch {
    throw new Error(`message ${n} did not go out; the extension wrote:\n${c.logs.join("\n")}`);
  }
}

async function waitLog(c: Chat, pattern: RegExp, times: number, timeout = 30_000): Promise<void> {
  const end = Date.now() + timeout;
  while (c.logs.filter((l) => pattern.test(l)).length < times) {
    if (Date.now() > end) throw new Error(`no log ${pattern} x${times}; got:\n${c.logs.join("\n")}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function say(page: Page, text: string): Promise<void> {
  await enterpriseEditor(page).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

const FOLDER = "What is in my folder?";
const FOLDER2 = "And what is in it now?";

async function scenario(opts: Opts, learned: boolean): Promise<void> {
  const list = call("list_directory", { path: h.dir });
  const c = await open(opts, [list, "There is a-file.txt.", "Hi.", "Hey.", list, "Still a-file.txt.", "Fine."]);
  try {
    const first = learned ? 1 : 0;
    if (learned) {
      await learnEnterprise(c.page);
      // the test message made a conversation: back to a new one, as the user starts
      await c.page.evaluate(() => (window as unknown as MockWindow).__newChat());
    }
    const at = async (i: number) => (await sent(c.page))[first + i];
    let answers = 0;
    // a call goes round from the home page
    await say(c.page, FOLDER);
    await waitSent(c, first + 1);
    const q = await at(0);
    assert.ok(q.startsWith(MARK.instructions) && q.endsWith(FOLDER), `first message: ${q.slice(0, 60)}`);
    await waitSent(c, first + 2);
    assert.match(await at(1), /^\[MCP Bridge · results\]\n#1 list_directory → ok/);
    await waitLog(c, /answer without calls/, ++answers);
    assert.match(new URL(c.page.url()).pathname, /\/r\/session\/\d+$/);
    // later messages carry nothing
    for (const [i, text] of ["the second question here", "the third question here"].entries()) {
      await say(c.page, text);
      await waitSent(c, first + 3 + i);
      assert.equal(await at(2 + i), text, "nothing goes along again");
      await waitLog(c, /answer without calls/, ++answers);
    }
    // a new chat: the instructions again, and a call goes round there too
    await c.page.locator("ucs-nav-panel button.new-chat").click();
    await c.page.waitForTimeout(800);
    await say(c.page, FOLDER2);
    await waitSent(c, first + 5);
    const q2 = await at(4);
    assert.ok(q2.startsWith(MARK.instructions) && q2.endsWith(FOLDER2), `new chat, first message: ${q2.slice(0, 60)}`);
    await waitSent(c, first + 6);
    assert.match(await at(5), /^\[MCP Bridge · results\]\n#1 list_directory → ok/);
    assert.deepEqual(h.calls, ["list_directory", "list_directory"]);
    await waitLog(c, /answer without calls/, ++answers);
    await say(c.page, "the last question here");
    await waitSent(c, first + 7);
    assert.equal(await at(6), "the last question here", "new chat: nothing goes along again");
  } finally {
    await c.page.close();
  }
}

const CASES: { name: string; opts: Opts }[] = [
  { name: "the address gets its session when the message goes out", opts: {} },
  { name: "the address gets its session only when the answer is written", opts: { sessionAt: "answer" } },
  { name: "a new chat leaves the old conversation in the page, hidden", opts: { keepOld: true } },
  { name: "the home page shows the chats' titles (their first message) as cards", opts: { recent: true } },
];

/** Calls that cannot be read: two errors go back, the third waits for Continue, and the call written right runs. */
async function unreadable(learned: boolean): Promise<void> {
  const broken = '```json\n{"mcp_call": {"tool": "list_directory", "arguments": {"path": "a\nb"}}}\n```';
  const braces = '```json\n{"mcp_call": {"tool": "list_directory", "arguments": {"path": "<<END"}}}\na\nEND}}}\n```';
  const c = await open({}, [broken, braces, broken, call("list_directory", { path: h.dir }), "There is a-file.txt."]);
  try {
    const first = learned ? 1 : 0;
    if (learned) {
      await learnEnterprise(c.page);
      await c.page.evaluate(() => (window as unknown as MockWindow).__newChat());
    }
    await say(c.page, FOLDER);
    const box = c.page.locator("gmb-status .notice", { hasText: "Stopped: 3 replies in a row" });
    await box.waitFor({ timeout: 60_000 });
    // longer than an unreadable call takes to be read
    await c.page.waitForTimeout(8000);
    const s = await sent(c.page);
    assert.equal(s.length, first + 3);
    assert.match(s[first + 1], /The value of "path" has a line break as it is, after `a` and before `b/);
    assert.match(s[first + 2], /has no line that is only END: `END}}}` has `}}}` after it/);
    await box.getByRole("button", { name: "Continue", exact: true }).click();
    await waitSent(c, first + 5);
    assert.match((await sent(c.page))[first + 4], /#1 list_directory → ok/);
    assert.deepEqual(h.calls, ["list_directory"]);
  } finally {
    await c.page.close();
  }
}

describe("calls that cannot be read, on an Enterprise-like page", () => {
  it("learned: stops after the third in a row, and goes on with Continue", () => unreadable(true));
  it("not learned: the same", () => unreadable(false));
});

describe("an Enterprise-like page, learned", () => {
  for (const k of CASES) it(k.name, () => scenario(k.opts, true));
});

describe("an Enterprise-like page, not learned", () => {
  for (const k of CASES) it(k.name, () => scenario(k.opts, false));
});
