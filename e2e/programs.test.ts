// Programs on the computer that ask the AI of a chat (src/content/programs.ts), against the mock pages: the test plays
// the program and the server's endpoint for answers (asking.ts), the extension does the rest.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import type { Settings } from "../src/shared/config.ts";
import { MARK } from "../src/shared/protocol.ts";
import { Asking } from "./asking.ts";
import { auto, startHarness, type Harness } from "./harness.ts";
import { closeResults, learn } from "./learning.ts";

const page = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");
const SITE = "https://chat.example.test";
const call = (tool: string, args: Record<string, unknown>) => `Let me check.\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool, arguments: args } })}\n\`\`\``;

let h: Harness;
let asking: Asking;

before(async () => {
  asking = new Asking();
  h = await startHarness({ asking });
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: page("mock-gemini.html") }));
  await h.context.route(`${SITE}/**`, (route) => route.fulfill({ contentType: "text/html", body: page("mock-chat.html") }));
  writeFileSync(join(h.dir, "a-file.txt"), "content of a file\n");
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

type MockWindow = { __replies: string[]; __sent: string[]; __delay?: number; __newChat(): void };

const chip = (p: Page) => p.locator("gmb-status button.programs");
const toggleSwitch = (p: Page) => p.locator("gmb-status input[data-switch=programs]");
const status = (p: Page) => p.locator("gmb-status .flow");
const editor = (p: Page) => p.locator("rich-textarea .ql-editor");
const sent = (p: Page) => p.evaluate(() => (window as unknown as MockWindow).__sent);
const waitSent = (p: Page, n: number) => p.waitForFunction((k) => (window as unknown as MockWindow).__sent.length >= k, n, { timeout: 15_000 });

async function until(what: string, ok: () => boolean, timeout = 15_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`never: ${what}; the states told: ${asking.states.join(", ")}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** The switch on the panel of the status button. */
async function letPrograms(p: Page): Promise<void> {
  await p.locator("gmb-status .pill").click();
  await toggleSwitch(p).click();
  await chip(p).waitFor();
  await p.locator("gmb-status .pill").click();
}

async function withChat(replies: string[], fn: (p: Page) => Promise<void>, opts: { delay?: number; on?: boolean; settings?: Partial<Settings> } = {}): Promise<void> {
  if (opts.settings) await h.setSettings(opts.settings);
  const p = await h.context.newPage();
  try {
    await p.addInitScript(
      ([r, d]) => {
        const w = window as unknown as MockWindow;
        w.__replies = r;
        w.__delay = d;
      },
      [replies, opts.delay ?? 500] as const,
    );
    await p.goto("https://gemini.google.com/app");
    assert.equal(await h.toggle(p), true);
    await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
    if (opts.on !== false) {
      await letPrograms(p);
      await until("ready", () => asking.states.at(-1) === "ready");
    }
    await fn(p);
  } finally {
    await p.close();
  }
}

describe("a program asks the chat", () => {
  it("is off until the user turns it on, and off again with a click on the mark beside the button", () =>
    withChat(
      [],
      async (p) => {
        const before = asking.waits;
        await p.waitForTimeout(1500);
        assert.equal(asking.waits, before);
        assert.equal(await chip(p).count(), 0);
        await letPrograms(p);
        await until("ready", () => asking.states.at(-1) === "ready");
        assert.equal(asking.last?.site, "gemini.google.com");
        assert.equal(asking.last?.title, "Mock Gemini");
        // Chrome does not throw the tab out of memory meanwhile
        const discardable = () => h.worker.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.includes("gemini.google.com"))?.autoDiscardable);
        assert.equal(await discardable(), false);
        await chip(p).click();
        await chip(p).waitFor({ state: "detached" });
        await until("left", () => asking.states.at(-1) === "left");
        assert.equal(await discardable(), true);
      },
      { on: false },
    ));

  it("puts the first message into an empty conversation with the instructions, says who asks, and gives the answer back; the next goes as it is", () =>
    withChat(["It is **42**, see\n```python\nprint(42)\n```", "Yes."], async (p) => {
      const first = await asking.ask("What is the answer?");
      assert.equal(first.isError, false);
      assert.match(first.text, /It is \*\*42\*\*, see\n\n```\nprint\(42\)\n```/);
      const second = await asking.ask("Are you sure?\nReally?", "Codex");
      assert.deepEqual(second, { text: "Yes.", isError: false });
      const s = await sent(p);
      assert.ok(s[0].startsWith(MARK.instructions) && s[0].endsWith("[Claude Code] What is the answer?"), s[0].slice(-80));
      assert.equal(s[1], "[Codex] Are you sure?\nReally?");
      assert.ok(asking.states.includes("answering m1"), asking.states.join());
    }));

  it("has the AI go on, once for each message, when it answers with nothing but an error of its own", () => {
    const error = "I encountered an error doing what you asked. Could you try again?";
    return withChat(
      [call("run_command", { command: "echo hi" }), `${error}\u0060`, "The command said hi.", error, error, error, "Yes."],
      async (p) => {
        assert.deepEqual(await asking.ask("Run it."), { text: "The command said hi.", isError: false });
        // no better the second time: the program is told what the AI says
        assert.deepEqual(await asking.ask("And now?"), { text: error, isError: false });
        const s = await sent(p);
        assert.deepEqual(s.map((x) => x.startsWith(MARK.goOn)), [false, false, true, false, true]);
        // the user's own message is theirs to send again; what comes of a call after that is not
        await p.evaluate((r) => (window as unknown as MockWindow).__replies.unshift(r[0], r[1], r[2]), [error, call("run_command", { command: "echo ho" }), error]);
        await editor(p).click();
        await p.keyboard.type("Mine");
        await p.keyboard.press("Enter");
        await waitSent(p, 6);
        await p.waitForTimeout(2500);
        assert.equal((await sent(p)).length, 6);
        await p.keyboard.type("Mine again");
        await p.keyboard.press("Enter");
        await waitSent(p, 9);
        assert.deepEqual((await sent(p)).slice(6).map((x) => (x === "Mine again" ? "mine" : x.slice(0, MARK.goOn.length))), ["mine", MARK.results, MARK.goOn].map((x) => x.slice(0, MARK.goOn.length)));
      },
      { settings: auto("run_command") },
    );
  });

  it("gives back the last answer when the AI used tools on the way, and says that a call runs", () =>
    withChat(
      [call("run_command", { command: "sleep 1; echo hi" }), "The command said hi."],
      async (p) => {
        const answer = asking.ask("Run it.");
        await p.locator("gmb-card").getByRole("button", { name: "Run", exact: true }).click({ timeout: 15_000 });
        assert.deepEqual(await answer, { text: "The command said hi.", isError: false });
        assert.deepEqual(h.calls, ["run_command"]);
        assert.ok(asking.states.some((s) => s.startsWith("running")), asking.states.join());
      },
      { settings: {} },
    ));

  it("waits while the user writes, leaves their text alone, and goes in once it is sent and answered", () =>
    withChat(["For you.", "For the program."], async (p) => {
      await editor(p).click();
      await p.keyboard.type("my own words");
      const answer = asking.ask("May I?");
      await until("held", () => asking.states.some((s) => s.startsWith("held")));
      await status(p).filter({ hasText: "Claude Code has a message" }).waitFor();
      await p.waitForTimeout(4000);
      assert.equal((await editor(p).innerText()).trim(), "my own words");
      assert.deepEqual(await sent(p), []);
      await p.keyboard.press("Enter");
      assert.deepEqual(await answer, { text: "For the program.", isError: false });
      const s = await sent(p);
      assert.ok(s[0].endsWith("my own words") && !s[0].includes("May I?"));
      assert.equal(s[1], "[Claude Code] May I?");
    }));

  it("waits until the AI has answered the user", () =>
    withChat(
      ["A long answer.", "For the program."],
      async (p) => {
        await editor(p).click();
        await p.keyboard.type("hello");
        await p.keyboard.press("Enter");
        await waitSent(p, 1);
        const answer = asking.ask("And I?");
        await p.waitForTimeout(3500);
        assert.equal((await sent(p)).length, 1);
        assert.equal((await answer).text, "For the program.");
      },
      { delay: 5000 },
    ));

  it("a message nobody waits for any more does not go in; one that is in the chat stays, and the next is answered", () =>
    withChat(["To nobody.", "To the next."], async (p) => {
      await editor(p).click();
      await p.keyboard.type("x");
      void asking.ask("Never mind");
      await until("held", () => asking.states.some((s) => s.startsWith("held")));
      asking.cancel();
      await until("ready again", () => asking.states.at(-1) === "ready");
      await p.keyboard.press("Backspace");
      await p.waitForTimeout(4000);
      assert.deepEqual(await sent(p), []);
      void asking.ask("Gone at once");
      await waitSent(p, 1);
      asking.cancel();
      assert.equal((await asking.ask("Still there?")).text, "To the next.");
      assert.equal((await sent(p)).length, 2);
    }));

  it("says so when the user stops the answer, opens another conversation, or turns it off", () =>
    withChat(
      ["one", "two", "three"],
      async (p) => {
        let answer = asking.ask("First");
        await waitSent(p, 1);
        await p.waitForTimeout(600);
        await p.locator(".send-button button").click();
        assert.deepEqual(await answer, { text: "The user stopped the answer.", isError: true });
        answer = asking.ask("Second");
        await waitSent(p, 2);
        await p.waitForTimeout(600);
        // the user does it: without a click or a key the page itself went back to a new chat
        await p.mouse.click(2, 2);
        await p.evaluate(() => (window as unknown as MockWindow).__newChat());
        const left = await answer;
        assert.ok(left.isError && /another conversation/.test(left.text), left.text);
        answer = asking.ask("Third");
        await waitSent(p, 3);
        await chip(p).click();
        const off = await answer;
        assert.ok(off.isError && /no longer lets programs write/.test(off.text), off.text);
      },
      { delay: 8000 },
    ));

  it("stops after the messages in a row the user allows, till they say to go on", () =>
    withChat(
      ["1", "2", "3", "4"],
      async (p) => {
        assert.equal((await asking.ask("a")).text, "1");
        assert.equal((await asking.ask("b")).text, "2");
        const no = await asking.ask("c");
        assert.ok(no.isError && /2 messages/.test(no.text), no.text);
        assert.equal((await sent(p)).length, 2);
        await p.locator("gmb-status button", { hasText: "Let it go on" }).click();
        assert.equal((await asking.ask("c")).text, "3");
      },
      { settings: { ...auto(), maxProgramMessages: 2 } },
    ));

  it("is told why when the AI writes only calls that cannot be read; nothing goes into that chat till Continue, but into a new one", () => {
    const broken = '```json\n{"mcp_call": {"tool": "run_command", "arguments": {"command": "a\nb"}}}\n```';
    return withChat([broken, broken, broken, broken, "Now I know.", "Hello.", broken, broken, broken, "In a new chat."], async (p) => {
      const box = p.locator("gmb-status .notice", { hasText: "Stopped: 3 replies in a row" });
      const no = await asking.ask("Do it.");
      assert.ok(no.isError && /^No answer: 3 replies in a row held only calls .*\(a line break or a tab inside the quotes\).* press "Continue" in the tab/.test(no.text), no.text);
      assert.equal((await sent(p)).length, 3);
      await box.waitFor();
      // the chat is stopped for programs too, and they hear of it at once
      const again = await asking.ask("And now?");
      assert.ok(again.isError && /^Not sent: the chat is stopped, .* A question with "new_chat" can be asked at once\.$/.test(again.text), again.text);
      assert.equal((await sent(p)).length, 3);
      await box.getByRole("button", { name: "Continue", exact: true }).click();
      await waitSent(p, 5);
      await until("ready", () => asking.states.at(-1) === "ready");
      assert.deepEqual(await asking.ask("Hello?"), { text: "Hello.", isError: false });
      assert.equal((await sent(p)).at(-1), "[Claude Code] Hello?");
      // the user's own exchange stops while a program's message waits: that is not held for good
      await p.waitForTimeout(3500);
      await editor(p).click();
      await p.keyboard.type("mine");
      const waiting = asking.ask("When you are done");
      await until("held", () => asking.states.some((s) => s.startsWith("held")));
      await p.keyboard.press("Enter");
      const refused = await waiting;
      assert.ok(refused.isError && /^Not sent: the chat is stopped/.test(refused.text), refused.text);
      await box.waitFor();
      const before = (await sent(p)).length;
      assert.deepEqual(await asking.ask("Somewhere else", "Claude Code", true), { text: "In a new chat.", isError: false });
      const s = await sent(p);
      assert.equal(s.length, before + 1);
      assert.ok(s[before].startsWith(MARK.instructions) && !s[before].includes("mcp_call → error"), s[before].slice(0, 80));
      assert.equal(await box.count(), 0);
    });
  });

  it("goes on after the page is loaded anew, and ends when the bridge is turned off in the tab", () =>
    withChat([], async (p) => {
      await p.reload();
      await chip(p).waitFor({ timeout: 15_000 });
      await until("ready", () => asking.states.at(-1) === "ready");
      assert.equal((await asking.ask("Still on?")).isError, false);
      assert.equal(await h.toggle(p), false);
      await until("left", () => asking.states.at(-1) === "left");
      assert.equal(await h.toggle(p), true);
      await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
      assert.equal(await chip(p).count(), 0);
    }));
});

describe("a program asks a learned page", () => {
  it("only once the page was learned; the answer is the learned reply", async () => {
    const p = await h.context.newPage();
    try {
      await p.addInitScript(() => Object.assign(window, { __replies: ["The reply."], __stepMs: 200 }));
      await p.goto(`${SITE}/`);
      assert.equal(await h.toggle(p), true);
      await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
      await p.locator("gmb-status .pill").click();
      assert.equal(await toggleSwitch(p).isDisabled(), true);
      await p.locator("gmb-status .panel", { hasText: "has to be learned first" }).waitFor();
      await p.locator("gmb-status .pill").click();
      await learn(p);
      await closeResults(p);
      await letPrograms(p);
      assert.deepEqual(await asking.ask("Hello?"), { text: "The reply.", isError: false });
    } finally {
      await p.close();
    }
  });
});

describe("with a server that takes no answers", () => {
  it("says which server it takes, and the switch cannot be turned on", async () => {
    const old = await startHarness();
    try {
      await old.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: page("mock-gemini.html") }));
      const p = await old.context.newPage();
      await p.goto("https://gemini.google.com/app");
      assert.equal(await old.toggle(p), true);
      await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
      await p.locator("gmb-status .pill").click();
      assert.equal(await toggleSwitch(p).isDisabled(), true);
      await p.locator("gmb-status .panel", { hasText: "0.17.0 or later" }).waitFor();
    } finally {
      await old.close();
    }
  });
});
