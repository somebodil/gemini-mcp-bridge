// A program that stops its message (src/content/programs.ts, halt), and an answer that does not get to the server at
// once, against the mock pages: the test plays the program and the server's endpoint for answers (asking.ts).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import type { Settings } from "../src/shared/config.ts";
import { Asking } from "./asking.ts";
import { auto, killWorker, startHarness, type Harness } from "./harness.ts";
import { closeResults, learn } from "./learning.ts";

const page = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");
const SITE = "https://chat.example.test";
const call = (command: string) => `Let me check.\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool: "run_command", arguments: { command } } })}\n\`\`\``;
const LONG = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");

let h: Harness;
let asking: Asking;

before(async () => {
  asking = new Asking();
  h = await startHarness({ asking });
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: page("mock-gemini.html") }));
  await h.context.route(`${SITE}/**`, (route) => route.fulfill({ contentType: "text/html", body: page("mock-chat.html") }));
});
after(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.setSettings({});
  await h.worker.evaluate(() => chrome.storage.local.remove(["given", "layouts"]));
  h.calls.length = 0;
  asking.states.length = 0;
});

type MockWindow = { __replies: string[]; __sent: string[]; __delay?: number; __stream?: boolean; __opts?: object };
const editor = (p: Page) => p.locator("rich-textarea .ql-editor");
const sent = (p: Page) => p.evaluate(() => (window as unknown as MockWindow).__sent);
const waitSent = (p: Page, n: number) => p.waitForFunction((k) => (window as unknown as MockWindow).__sent.length >= k, n, { timeout: 15_000 });
const writing = (p: Page) => p.evaluate(() => document.querySelector(".send-button.stop") !== null);

async function until(what: string, ok: () => boolean, timeout = 15_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`never: ${what}; the states told: ${asking.states.join(", ")}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}
const told = (state: string) => until(state, () => asking.states.some((s) => s.startsWith(state)));

async function letPrograms(p: Page): Promise<void> {
  await p.locator("gmb-status .pill").click();
  await p.locator("gmb-status input[data-switch=programs]").click();
  await p.locator("gmb-status button.programs").waitFor();
  await p.locator("gmb-status .pill").click();
  await until("ready", () => asking.states.at(-1) === "ready");
}

async function withChat(replies: string[], fn: (p: Page) => Promise<void>, opts: { delay?: number; settings?: Partial<Settings>; opts?: object } = {}): Promise<void> {
  if (opts.settings) await h.setSettings(opts.settings);
  const p = await h.context.newPage();
  try {
    await p.addInitScript((o) => Object.assign(window, o), { __replies: replies, __delay: opts.delay ?? 500, __stream: true, __opts: opts.opts });
    await p.goto("https://gemini.google.com/app");
    assert.equal(await h.toggle(p), true);
    await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
    await letPrograms(p);
    await fn(p);
  } finally {
    await p.close();
  }
}

describe("a program stops its message", () => {
  it("while the AI writes: the page stops, what was written comes back, and the next message goes at once", () =>
    withChat(
      [LONG, "The next."],
      async (p) => {
        const answer = asking.ask("Write.");
        await waitSent(p, 1);
        await p.waitForTimeout(1500);
        asking.stop();
        const r = await answer;
        assert.ok(r.stopped && r.inChat && !r.isError && r.text.startsWith("word0 word1") && r.text.length < LONG.length, JSON.stringify(r).slice(0, 200));
        assert.equal(await writing(p), false);
        await p.evaluate(() => ((window as unknown as MockWindow).__delay = 300));
        const began = Date.now();
        assert.deepEqual(await asking.ask("Next?"), { text: "The next.", isError: false });
        assert.ok(Date.now() - began < 9000);
        assert.equal((await sent(p)).length, 2);
      },
      { delay: 20_000 },
    ));

  it("while a tool runs: its result does not go into the chat", () =>
    withChat(
      [call("sleep 3; echo hi"), "The next."],
      async (p) => {
        const answer = asking.ask("Run it.");
        await told("running");
        asking.stop();
        const r = await answer;
        assert.ok(r.stopped && r.inChat && r.note === "The tool its AI had called was stopped too.", JSON.stringify(r));
        await p.waitForTimeout(4000);
        assert.equal((await sent(p)).length, 1);
        assert.equal((await editor(p).innerText()).trim(), "");
        assert.deepEqual(await asking.ask("Next?"), { text: "The next.", isError: false });
      },
      { settings: auto("run_command") },
    ));

  it("while a call waits for Run, which says so: it does not run", () =>
    withChat([call("echo hi"), "The next."], async (p) => {
      const answer = asking.ask("Run it.");
      await told("running m");
      await until("waits for the user", () => /^running m\d+ for user$/.test(asking.states.at(-1) ?? ""));
      asking.stop();
      const r = await answer;
      assert.ok(r.stopped && r.note === undefined, JSON.stringify(r));
      assert.equal(await p.locator("gmb-card").getByRole("button", { name: "Run", exact: true }).count(), 0);
      assert.deepEqual(h.calls, []);
      assert.deepEqual(await asking.ask("Next?"), { text: "The next.", isError: false });
    }));

  it("while the user writes: it does not go in, and their text stays", () =>
    withChat(["For you."], async (p) => {
      await editor(p).click();
      await p.keyboard.type("my own words");
      const answer = asking.ask("May I?");
      await until("held for the user", () => /^held m\d+ for user$/.test(asking.states.at(-1) ?? ""));
      asking.stop();
      assert.deepEqual(await answer, { text: "", isError: false, stopped: true, inChat: false });
      assert.equal((await editor(p).innerText()).trim(), "my own words");
      await p.keyboard.press("Enter");
      await waitSent(p, 1);
      await p.waitForTimeout(5000);
      assert.equal((await sent(p)).length, 1);
    }));

  it("while the AI answers the user: that goes on", () =>
    withChat(
      [LONG],
      async (p) => {
        await editor(p).click();
        await p.keyboard.type("hello");
        await p.keyboard.press("Enter");
        await waitSent(p, 1);
        const answer = asking.ask("And I?");
        await until("held for the AI", () => /^held m\d+ for ai$/.test(asking.states.at(-1) ?? ""));
        asking.stop();
        assert.equal((await answer).inChat, false);
        assert.equal(await writing(p), true);
        await p.waitForFunction(() => document.querySelector(".send-button.stop") === null, null, { timeout: 15_000 });
        assert.ok((await p.locator("model-response").last().innerText()).endsWith("word399"));
      },
      { delay: 8000 },
    ));

  it("on the way to a new chat: nothing is sent", () =>
    withChat(
      ["One."],
      async (p) => {
        await asking.ask("First");
        const answer = asking.ask("Second", "Claude Code", true);
        await told("opening");
        asking.stop();
        assert.deepEqual(await answer, { text: "", isError: false, stopped: true, inChat: false });
        await p.waitForTimeout(3000);
        assert.equal((await sent(p)).length, 1);
      },
      { opts: { newChat: "dead" } },
    ));

  it("while the page does not take the message: it goes out of the input box at once", () =>
    withChat(
      ["One.", "Three."],
      async (p) => {
        await asking.ask("First");
        // the page's send button does nothing
        await p.evaluate(() => document.querySelector(".send-button")?.addEventListener("click", (e) => (window as unknown as { __dead: boolean }).__dead && e.stopImmediatePropagation(), true));
        await p.evaluate(() => ((window as unknown as { __dead: boolean }).__dead = true));
        const answer = asking.ask("Second");
        await p.waitForFunction(() => document.querySelector(".ql-editor")!.textContent.includes("Second"));
        await p.waitForTimeout(1500);
        const from = Date.now();
        asking.stop();
        assert.deepEqual(await answer, { text: "", isError: false, stopped: true, inChat: false });
        assert.ok(Date.now() - from < 6000, `${Date.now() - from} ms`);
        await p.evaluate(() => ((window as unknown as { __dead: boolean }).__dead = false));
        assert.equal((await asking.ask("Third")).text, "Three.");
        assert.equal((await sent(p)).length, 2);
      },
    ));

  it("on the way to a new chat that opens all the same: the next message is not taken for one of the chat before", () =>
    withChat(
      ["One.", "Three."],
      async (p) => {
        await asking.ask("First");
        const answer = asking.ask("Second", "Claude Code", true);
        await told("opening");
        asking.stop();
        assert.deepEqual(await answer, { text: "", isError: false, stopped: true, inChat: false });
        assert.equal((await asking.ask("Third")).text, "Three.");
        assert.equal((await sent(p)).length, 2);
      },
      { opts: { newChat: "slow" } },
    ));

  it("while a result waits for the user, who writes: the result is dropped, their text stays", () =>
    withChat(
      [call("sleep 2; echo hi"), "For you."],
      async (p) => {
        const answer = asking.ask("Run it.");
        await told("running");
        await editor(p).click();
        await p.keyboard.type("my words");
        await until("waits for the user", () => /^answering m\d+ for user$/.test(asking.states.at(-1) ?? ""));
        asking.stop();
        assert.equal((await answer).stopped, true);
        assert.equal((await editor(p).innerText()).trim(), "my words");
        await p.keyboard.press("Enter");
        await waitSent(p, 2);
        assert.equal((await sent(p))[1], "my words");
      },
      { settings: auto("run_command") },
    ));

  it("while a result is in the input box for the user to send: it goes out of it; sent by the user, the program gets the answer, and the next goes in", () =>
    withChat(
      [call("echo hi"), call("echo two"), "It said two.", "The next."],
      async (p) => {
        let answer = asking.ask("Run it.");
        await until("waits for the user", () => /^answering m\d+ for user$/.test(asking.states.at(-1) ?? ""));
        assert.match(await editor(p).innerText(), /hi/);
        asking.stop();
        assert.equal((await answer).stopped, true);
        assert.equal((await editor(p).innerText()).trim(), "");
        answer = asking.ask("Again.");
        await until("waits for the user", () => /^answering m2 for user$/.test(asking.states.at(-1)?.replace(/m\d+/, "m2") ?? "") && asking.states.length > 5);
        await editor(p).click();
        await p.keyboard.press("Enter");
        assert.deepEqual(await answer, { text: "It said two.", isError: false });
        assert.deepEqual(await asking.ask("Next?"), { text: "The next.", isError: false });
      },
      { settings: { ...auto("run_command"), autoSend: false } },
    ));

  it("after the user wrote in the chat themselves: only the tool is stopped, their answer goes on", () =>
    withChat(
      [call("sleep 6; echo hi"), LONG],
      async (p) => {
        const answer = asking.ask("Run it.");
        await told("running");
        await p.evaluate(() => ((window as unknown as MockWindow).__delay = 6000));
        await editor(p).click();
        await p.keyboard.type("never mind that, tell me words");
        await p.keyboard.press("Enter");
        await waitSent(p, 2);
        await p.waitForTimeout(500);
        asking.stop();
        const r = await answer;
        assert.ok(r.stopped && /The user has written in the chat since.*the tool it ran was stopped/.test(r.note ?? ""), JSON.stringify(r));
        assert.equal(await writing(p), true);
        await p.waitForFunction(() => document.querySelector(".send-button.stop") === null, null, { timeout: 15_000 });
        await p.waitForTimeout(3000);
        assert.equal((await sent(p)).length, 2);
        assert.ok((await p.locator("model-response").last().innerText()).endsWith("word399"));
      },
      { settings: auto("run_command") },
    ));

  it("a stop in the moment the answer is finished gives all of it, as an answer", () =>
    withChat(["All of it."], async (p) => {
      const answer = asking.ask("Short.");
      await p.waitForFunction(() => document.querySelector("message-content")?.textContent === "All of it." && !document.querySelector(".send-button.stop"));
      asking.stop();
      assert.deepEqual(await answer, { text: "All of it.", isError: false });
    }));

  it("an answer the server does not take at once is given again, also after the extension's worker was ended", () =>
    withChat(["One.", "Two."], async () => {
      asking.refuse = 3;
      assert.deepEqual(await asking.ask("First"), { text: "One.", isError: false });
      assert.equal(asking.refuse, 0);
      asking.refuse = 2;
      const answer = asking.ask("Second");
      await until("refused once", () => asking.refuse < 2);
      await killWorker(h.context);
      assert.deepEqual(await answer, { text: "Two.", isError: false });
      await until("ready", () => asking.states.at(-1) === "ready");
    }));

  it("the worker is ended while a message is stopped: it is stopped all the same", () =>
    withChat(
      [LONG, "The next."],
      async (p) => {
        const answer = asking.ask("Write.");
        await waitSent(p, 1);
        await p.waitForTimeout(800);
        asking.stop();
        await killWorker(h.context);
        assert.equal((await answer).stopped, true);
        assert.equal(await writing(p), false);
        assert.equal((await sent(p)).length, 1);
      },
      { delay: 20_000 },
    ));
});

describe("a program stops its message on a learned page", () => {
  for (const unnamed of [false, true])
    it(unnamed ? "whose stop button has no name to tell it by" : "whose stop button is called so", async () => {
      const p = await h.context.newPage();
      try {
        await p.addInitScript((o) => Object.assign(window, o), { __replies: [LONG, "The next."], __stepMs: 200, __unnamed: unnamed });
        await p.goto(`${SITE}/`);
        assert.equal(await h.toggle(p), true);
        await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
        await learn(p);
        await closeResults(p);
        await letPrograms(p);
        await p.evaluate(() => Object.assign(window, { __steps: 100 }));
        const answer = asking.ask("Write.");
        await p.waitForTimeout(6000);
        asking.stop();
        const r = await answer;
        assert.ok(r.stopped && !r.note && r.text.startsWith("word0") && r.text.length < LONG.length, JSON.stringify(r).slice(0, 300));
        await p.evaluate(() => Object.assign(window, { __steps: 3 }));
        assert.deepEqual(await asking.ask("Next?"), { text: "The next.", isError: false });
      } finally {
        await p.close();
      }
    });
});
