// The page of gemini.google.com that Google gives some browsers since the end of 2026, against a mock of it: the same
// parts with other names, and some that go otherwise (mock-gemini-new.html).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Page } from "playwright";
import { Asking } from "./asking.ts";
import { auto, startHarness, type Harness } from "./harness.ts";

let h: Harness;
const asking = new Asking();
const MOCK = readFileSync(join(import.meta.dirname, "mock-gemini-new.html"), "utf8");

before(async () => {
  h = await startHarness({ asking });
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: MOCK }));
  await h.setSettings(auto("run_command"));
});
after(async () => {
  await h?.close();
});

const sent = (p: Page) => p.evaluate(() => (window as unknown as { __sent: string[] }).__sent);
const call = (word: string) => `\`\`\`json\n${JSON.stringify({ mcp_call: { tool: "run_command", arguments: { command: `echo ${word}` } } })}\n\`\`\``;

async function withPage(opts: object, replies: string[], fn: (p: Page) => Promise<void>, programs = true): Promise<void> {
  const p = await h.context.newPage();
  try {
    await p.addInitScript(([o, r]) => Object.assign(window, { __opts: o, __replies: r }), [opts, replies] as const);
    await p.goto("https://gemini.google.com/app");
    await h.toggle(p);
    await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
    if (programs) {
      await p.locator("gmb-status .pill").click();
      await p.locator("gmb-status input[data-switch=programs]").click();
      await p.locator("gmb-status button.programs").waitFor();
    }
    await fn(p);
  } finally {
    await p.close();
  }
}

describe("Gemini's new page", () => {
  it("gives the user's message its instructions, line by line, and runs what the answer calls", () =>
    withPage({}, [`I look.\n\n${call("out-one")}`, "Done."], async (p) => {
      await p.locator("[data-test-id=prompt-input]").click();
      await p.keyboard.type("Look at it");
      await p.keyboard.press("Enter");
      await p.getByText("Done.").waitFor();
      const s = await sent(p);
      assert.equal(s.length, 2);
      assert.match(s[0], /^\[MCP Bridge · tool instructions[^\n]*\n[^]*\n- run_command:[^]*\nLook at it$/);
      assert.match(s[1], /out-one/);
      assert.equal(await p.locator(".gmb-chip").count(), 2);
      assert.equal(await p.locator("gmb-card").count(), 1);
    }, false));

  it("gives a program all of an answer that is said to be over while the page still shows it part by part", () =>
    withPage({}, ["One.\n\n1. first\n2. second\n\n```python\nprint(1)\n```\n\nThe end."], async () => {
      assert.deepEqual(await asking.ask("Go on"), { text: "One.\n\n1. first\n2. second\n\n```python\nprint(1)\n```\n\nThe end.", isError: false });
    }));

  it("reads JSON, which the page draws as a tree, as it was written: in calls and in an answer", () =>
    withPage({}, [call("out-two"), 'So it is:\n\n```json\n{"a": "x, {y}"}\n```'], async (p) => {
      assert.deepEqual(await asking.ask("Look"), { text: 'So it is:\n\n```json\n{"a": "x, {y}"}\n```', isError: false });
      assert.match((await sent(p))[1], /out-two/);
    }));

  it("sends a program's message where the page asks to sign in first, in a tab nobody looks at", () =>
    withPage({ asks: true, unseen: true }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      const from = Date.now();
      assert.deepEqual(await asking.ask("Two"), { text: "Second.", isError: false });
      assert.ok(Date.now() - from < 15_000, `${Date.now() - from} ms`);
      assert.equal((await sent(p)).length, 2);
    }));

  it("opens a new chat, and takes the dialog that stays there closed for none", () =>
    withPage({ unseen: true }, ["First.", "Second.", "Third."], async (p) => {
      await asking.ask("One");
      assert.equal((await asking.ask("Two", "Claude Code", true)).text, "Second.");
      assert.match((await sent(p))[1], /tool instructions[^]*Two$/);
      assert.equal(await p.locator("[data-test-id=user-query]").count(), 1);
      assert.equal((await asking.ask("Three")).text, "Third.");
    }));

  it("tells the program that the page lost the conversation, and goes on in the page loaded anew", () =>
    withPage({}, ["(lost)"], async (p) => {
      const r = await asking.ask("One");
      assert.ok(r.isError && /lost the conversation.*loaded anew.*Send the message again/.test(r.text), JSON.stringify(r));
      await p.evaluate(() => sessionStorage.setItem("again", "1"));
      const answer = asking.ask("One again");
      await p.waitForFunction(() => (window as unknown as { __sent: string[] }).__sent.some((x) => x.endsWith("One again")));
      assert.equal(await p.locator("[role=alert]").count(), 1, "the page that comes has the same reply");
      assert.match((await answer).text, /lost the conversation/);
    }));

  it("tells of an answer that the page gave up that it is none, or not whole, and gives the instructions of its message again", () =>
    withPage({}, ["(gives up)", "(gives up) One.", "Three."], async (p) => {
      const none = await asking.ask("One");
      assert.ok(none.isError && /gave no answer. The page says: "Can't reach Gemini\."/.test(none.text), JSON.stringify(none));
      const part = await asking.ask("Two");
      assert.equal(part.text, "One.");
      assert.ok(part.stopped && /broke off.*"Can't complete this request\. Try again later\."/.test(part.note ?? ""), JSON.stringify(part));
      assert.equal((await asking.ask("Three")).text, "Three.");
      const s = await sent(p);
      assert.ok(s.slice(0, 3).every((m) => m.includes("tool instructions")), JSON.stringify(s.map((m) => m.slice(0, 60))));
    }));

  it("stops an answer, and gives what there was of it", () =>
    withPage({}, ["A start.\n\nThe rest."], async (p) => {
      await p.evaluate(() => void ((window as unknown as { __delay: number }).__delay = 60_000));
      const answer = asking.ask("Write");
      await p.getByText("A start.").waitFor();
      asking.stop();
      const r = await answer;
      assert.equal(r.stopped, true);
      assert.match(r.text, /^A start\./);
    }));
});
