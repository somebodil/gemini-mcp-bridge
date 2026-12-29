// A program on the computer that asks in a new chat (src/content/new-chat.ts), against the mock pages: the test plays
// the program and the server's endpoint for answers (asking.ts). Nothing of it may ever get into the conversation there
// was, whatever the page does with its New chat button.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import type { Settings } from "../src/shared/config.ts";
import type { Layout } from "../src/shared/layouts.ts";
import { MARK } from "../src/shared/protocol.ts";
import { Asking } from "./asking.ts";
import { auto, startHarness, type Harness } from "./harness.ts";
import { box, closeResults, enterpriseEditor, learnEnterprise } from "./learning.ts";

const page = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");
const SITE = "https://vertexaisearch.cloud.google.com";
const HOME = "/home/cid/8f3e2d1a";

let h: Harness;
let asking: Asking;

before(async () => {
  asking = new Asking();
  h = await startHarness({ asking });
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: page("mock-gemini.html") }));
  await h.context.route(`${SITE}/**`, (route) => route.fulfill({ contentType: "text/html", body: page("mock-enterprise.html") }));
});
after(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.setSettings({});
  await h.worker.evaluate(() => chrome.storage.local.remove(["given", "layouts"]));
  asking.states.length = 0;
});

type MockWindow = { __sent: string[]; __pressed?: number; __fold(on: boolean): void; __mark?: boolean };

const chip = (p: Page) => p.locator("gmb-status button.programs");
const status = (p: Page) => p.locator("gmb-status .flow");
const statusButton = (p: Page, text: string) => status(p).locator("button", { hasText: text });
const editor = (p: Page) => p.locator("rich-textarea .ql-editor");
const sent = (p: Page) => p.evaluate(() => (window as unknown as MockWindow).__sent);
const pressed = (p: Page) => p.evaluate(() => (window as unknown as MockWindow).__pressed ?? 0);
const queries = (p: Page) => p.locator("user-query").count();
const askNew = (text: string) => asking.ask(text, "Claude Code", true);

async function until(what: string, ok: () => boolean, timeout = 15_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`never: ${what}; the states told: ${asking.states.join(", ")}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function open(url: string, opts: object, replies: string[]): Promise<Page> {
  const p = await h.context.newPage();
  await p.addInitScript(([o, r]) => Object.assign(window, { __opts: o, __replies: r, __stepMs: 60 }), [opts, replies] as const);
  await p.goto(url);
  assert.equal(await h.toggle(p), true);
  await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
  return p;
}

/** The switch on the panel of the status button. */
async function letPrograms(p: Page): Promise<void> {
  await p.locator("gmb-status .pill").click();
  await p.locator("gmb-status input[data-switch=programs]").click();
  await chip(p).waitFor();
  await p.locator("gmb-status .pill").click();
  await until("ready", () => asking.states.at(-1) === "ready");
}

/** A chat of the mock Gemini where a program asked once already. */
async function withChat(opts: { newChat?: string; at?: string; settings?: Partial<Settings> }, replies: string[], fn: (p: Page) => Promise<void>): Promise<void> {
  if (opts.settings) await h.setSettings(opts.settings);
  const p = await open(`https://gemini.google.com${opts.at ?? "/app"}`, opts, ["The old answer.", ...replies]);
  try {
    await letPrograms(p);
    // tells whether the page was loaded anew
    await p.evaluate(() => ((window as unknown as MockWindow).__mark = true));
    assert.equal((await asking.ask("The old question")).text, "The old answer.");
    await fn(p);
  } finally {
    await p.close();
  }
}

const isFirst = (message: string, text: string) => assert.ok(message.startsWith(MARK.instructions) && message.endsWith(`[Claude Code] ${text}`), `${message.slice(0, 60)} ... ${message.slice(-60)}`);
const reloaded = (p: Page) => p.evaluate(() => !(window as unknown as MockWindow).__mark);

describe("a program asks Gemini in a new chat", () => {
  it("opens one by the page's link, with the instructions again; programs may go on writing, and the next message goes into the same chat", () =>
    withChat({}, ["The new answer.", "And on."], async (p) => {
      const old = p.url();
      assert.deepEqual(await askNew("A new question"), { text: "The new answer.", isError: false });
      const s = await sent(p);
      assert.equal(s.length, 2);
      isFirst(s[1], "A new question");
      assert.equal(await queries(p), 1, "the old conversation is not in it");
      assert.notEqual(p.url(), old);
      assert.ok(asking.states.some((x) => x.startsWith("opening")), asking.states.join());
      assert.equal(await chip(p).count(), 1);
      assert.equal((await asking.ask("More")).text, "And on.");
      assert.deepEqual((await sent(p)).slice(2), ["[Claude Code] More"]);
      assert.equal(await pressed(p), 1);
      assert.equal(await reloaded(p), false);
      assert.equal(asking.last?.new_chat, true, "the server knows that this extension opens new chats");
    }));

  it("presses nothing where the chat is empty already", async () => {
    const p = await open("https://gemini.google.com/app", {}, ["Hello."]);
    try {
      await letPrograms(p);
      assert.equal((await askNew("Hi")).text, "Hello.");
      assert.equal(await pressed(p), 0);
      isFirst((await sent(p))[0], "Hi");
    } finally {
      await p.close();
    }
  });

  for (const [newChat, what] of [["none", "there is no link"], ["dead", "the link does nothing"]] as const)
    it(`opens the address where ${what}: the page is loaded anew, programs may still write, and the message goes on there`, () =>
      withChat({ newChat }, [], async (p) => {
        // the page loaded anew has the first of the replies again
        assert.deepEqual(await askNew("A new question"), { text: "The old answer.", isError: false });
        assert.equal(await reloaded(p), true);
        const s = await sent(p);
        assert.equal(s.length, 1);
        isFirst(s[0], "A new question");
        await chip(p).waitFor();
        assert.equal((await asking.ask("Still on?")).isError, false);
      }));

  it("says yes to the question of the page whether the chat may be cleared (signed out)", () =>
    withChat({ newChat: "asks" }, ["The new answer."], async (p) => {
      assert.equal((await askNew("A new question")).text, "The new answer.");
      isFirst((await sent(p))[1], "A new question");
      assert.equal(await queries(p), 1);
    }));

  it("in a Gem's chat, opens one of the same Gem", () =>
    withChat({ at: "/gem/my-gem" }, ["The new answer."], async (p) => {
      assert.match(p.url(), /\/gem\/my-gem\/[0-9a-f]+$/);
      assert.equal((await askNew("A new question")).text, "The new answer.");
      assert.match(p.url(), /\/gem\/my-gem\/[0-9a-f]+$/);
      assert.equal(await queries(p), 1);
    }));

  it("sends nothing where no empty chat comes, and says so on both sides", () =>
    withChat({ newChat: "old" }, [], async (p) => {
      const r = await askNew("A new question");
      assert.equal(r.isError, true);
      assert.match(r.text, /^Not sent: .*did not show an empty one/);
      assert.equal(await reloaded(p), true, "the address was tried too");
      assert.deepEqual(await sent(p), []);
      await status(p).filter({ hasText: "no empty chat came up" }).waitFor();
      assert.equal(await statusButton(p, "Show the New chat button").count(), 0, "nothing to show on a page the extension knows");
      await statusButton(p, "Close").click();
      await status(p).waitFor({ state: "detached" });
    }));

  it("waits while the user writes: their draft stays, and the new chat is opened once it is sent and answered", () =>
    withChat({}, ["For you.", "For the program."], async (p) => {
      await editor(p).click();
      await p.keyboard.type("my own words");
      const answer = askNew("A new question");
      await until("held", () => asking.states.some((s) => s.startsWith("held")));
      await p.waitForTimeout(4000);
      assert.equal((await editor(p).innerText()).trim(), "my own words");
      assert.equal(await pressed(p), 0);
      await p.keyboard.press("Enter");
      assert.equal((await answer).text, "For the program.");
      const s = await sent(p);
      assert.equal(s[1], "my own words");
      isFirst(s[2], "A new question");
      assert.equal(await queries(p), 1);
    }));

  it("counts on: a new chat does not begin the messages in a row anew", () =>
    withChat({ settings: { ...auto(), maxProgramMessages: 2 } }, ["2"], async (p) => {
      assert.equal((await askNew("b")).text, "2");
      const no = await askNew("c");
      assert.ok(no.isError && /2 messages/.test(no.text), no.text);
      assert.equal((await sent(p)).length, 2);
      assert.equal(await pressed(p), 1);
    }));

  it("does not go on for a message nobody waits for any more", () =>
    withChat({ newChat: "old" }, ["For the next."], async (p) => {
      void askNew("Never mind");
      await until("opening", () => asking.states.some((s) => s.startsWith("opening")));
      asking.cancel();
      await until("ready again", () => asking.states.at(-1) === "ready");
      assert.equal((await asking.ask("The next")).text, "For the next.");
      const s = await sent(p);
      assert.equal(s.length, 2);
      assert.ok(s[1].endsWith("[Claude Code] The next") && !s[1].includes("Never mind"));
      assert.equal(await reloaded(p), false);
    }));
});

type Stored = { layouts: Record<string, Layout> };
const layout = () => h.worker.evaluate(async (site) => (await chrome.storage.local.get<Stored>("layouts")).layouts[site], SITE);
/** As earlier versions learned the page: without the New chat button. */
const forgetNewChat = () =>
  h.worker.evaluate(async (site) => {
    const { layouts } = await chrome.storage.local.get<Stored>("layouts");
    delete layouts[site].newChat;
    await chrome.storage.local.set({ layouts });
  }, SITE);

/** An Enterprise-like page that was learned: the test message made a conversation. */
async function withLearned(opts: object, replies: string[], fn: (p: Page) => Promise<void>): Promise<void> {
  const p = await open(`${SITE}${HOME}`, opts, replies);
  try {
    await learnEnterprise(p);
    await letPrograms(p);
    await fn(p);
  } finally {
    await p.close();
  }
}

const turns = (p: Page) => p.locator("ucs-conversation .turn").count();

describe("a program asks a learned page in a new chat", () => {
  it("by the button learning found by its name", () =>
    withLearned({}, ["The new answer.", "And on."], async (p) => {
      assert.equal((await layout()).newChat?.name, "New chat");
      assert.equal((await askNew("A new question")).text, "The new answer.");
      isFirst((await sent(p))[1], "A new question");
      assert.equal(await turns(p), 1);
      assert.equal(await chip(p).count(), 1);
      assert.equal((await asking.ask("More")).text, "And on.");
      assert.equal((await sent(p))[2], "[Claude Code] More");
      assert.equal(await turns(p), 2);
    }));

  it("by its name on a page learned before this was", () =>
    withLearned({ keepOld: true }, ["The new answer."], async (p) => {
      await forgetNewChat();
      assert.equal((await askNew("A new question")).text, "The new answer.");
      isFirst((await sent(p))[1], "A new question");
    }));

  it("on a page the button loads anew", () =>
    withLearned({ loads: true }, ["After the load."], async (p) => {
      assert.equal((await askNew("A new question")).text, "After the load.");
      const s = await sent(p);
      assert.equal(s.length, 1);
      isFirst(s[0], "A new question");
      await chip(p).waitFor();
    }));

  it("on the first page the site opens with, where nothing learned is to be seen yet", () =>
    withLearned({}, ["The first answer."], async (p) => {
      await p.goto(`${SITE}${HOME}`);
      await chip(p).waitFor({ timeout: 15_000 });
      assert.equal((await askNew("A new question")).text, "The first answer.");
      isFirst((await sent(p))[0], "A new question");
    }));

  it("asks for a button it does not know, takes the one the user shows, and leaves the rest of what was learned as it is", () =>
    withLearned({ button: "✎" }, ["The new answer."], async (p) => {
      const before = await layout();
      assert.equal(before.newChat, undefined);
      const r = await askNew("A new question");
      assert.equal(r.isError, true);
      assert.match(r.text, /^Not sent: .*does not know the New chat button.*"Show the New chat button"/);
      assert.equal((await sent(p)).length, 1);
      await status(p).filter({ hasText: "New chat button is not known yet" }).waitFor();
      await statusButton(p, "Show the New chat button").click();
      const b = await p.locator("button.pencil").boundingBox();
      assert.ok(b);
      await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      await box(p).filter({ hasText: "What the extension learned" }).waitFor();
      const row = p.locator("gmb-status .learn li[data-role=newChat]");
      assert.equal(await row.getAttribute("data-found"), "ok");
      // its row of the table is in sight, the last one
      await row.getByRole("button", { name: "What to pick" }).hover();
      const help = await p.locator("gmb-status .help tr.this").boundingBox();
      assert.ok(help && help.y >= 0 && help.y + help.height <= 900, JSON.stringify(help));
      const table = await p.locator("gmb-status .help").boundingBox();
      assert.ok(table && help.y >= table.y && help.y + help.height <= table.y + table.height, JSON.stringify([help, table]));
      await p.mouse.move(10, 700);
      await closeResults(p);
      const now = await layout();
      assert.equal(now.newChat?.name, "✎");
      assert.deepEqual(now, { ...before, at: now.at, newChat: now.newChat, picked: ["newChat"] });
      assert.equal(await status(p).count(), 0);
      assert.equal((await askNew("A new question")).text, "The new answer.");
      isFirst((await sent(p))[1], "A new question");
    }));

  it("without the button known, messages into the same chat go as ever", () =>
    withLearned({ button: "✎" }, ["Here."], async (p) => {
      assert.equal((await asking.ask("Hello?")).text, "Here.");
      assert.equal((await sent(p)).length, 2);
    }));

  it("sends nothing while the side bar with the button is folded, and does not unfold it", () =>
    withLearned({}, ["The new answer."], async (p) => {
      await p.evaluate(() => (window as unknown as MockWindow).__fold(true));
      const r = await askNew("A new question");
      assert.equal(r.isError, true);
      assert.match(r.text, /^Not sent: .*side bar/);
      assert.equal((await sent(p)).length, 1);
      await status(p).filter({ hasText: "Open the side bar" }).waitFor();
      assert.equal(await p.locator("mat-sidenav").isVisible(), false);
      await p.evaluate(() => (window as unknown as MockWindow).__fold(false));
      assert.equal((await askNew("A new question")).text, "The new answer.");
      assert.equal(await turns(p), 1);
    }));

  it("sends nothing where the button opens no empty chat", () =>
    withLearned({ dead: true }, [], async (p) => {
      const r = await askNew("A new question");
      assert.equal(r.isError, true);
      assert.match(r.text, /did not show an empty one/);
      assert.equal((await sent(p)).length, 1);
      assert.equal(await turns(p), 1);
      assert.equal((await enterpriseEditor(p).innerText()).trim(), "");
      await statusButton(p, "Show the New chat button").waitFor();
    }));
});
