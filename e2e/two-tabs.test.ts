// The bridge on in two tabs at once: each has its own chat, its own messages of programs and its own cards, and what
// the user presses in one is for that one. And in eight: more than Chrome opens connections to a server.

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import type { Policy } from "../src/shared/config.ts";
import { AskingMany, type Asking } from "./asking.ts";
import { auto, killWorker, startHarness, TOKEN, type Harness } from "./harness.ts";
import { startTestServer } from "./test-server.ts";

let h: Harness;
const asking = new AskingMany();

before(async () => {
  h = await startHarness({ asking });
  const mock = readFileSync(join(import.meta.dirname, "mock-gemini.html"), "utf8");
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: mock }));
});
after(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.setSettings({ maxProgramMessages: 1000 });
  rmSync(join(h.dir, "runs.txt"), { force: true });
});

/** What a message of a test asks of the mock: an answer of `len` words written for `ms`, after a call of `tool` where it is named. */
interface Wish {
  n: number;
  ms?: number;
  len?: number;
  tool?: string;
  command?: string;
}

/** The mock's side, in the page: each answer names its message and its tab, and after a call what the tool gave. */
function inPage(tab: string): void {
  const w = window as unknown as { __tab: string; __stream: boolean; __delay: number; __heard: string[]; __answer(text: string): string };
  w.__tab = tab;
  w.__stream = true;
  w.__heard = [];
  let last: Wish = { n: 0 };
  w.__answer = (text) => {
    w.__heard.push(text);
    const asked = text.match(/WISH (\{.*\})/);
    if (asked) last = JSON.parse(asked[1]) as Wish;
    w.__delay = last.ms ?? 200;
    if (asked && last.tool) return `I run it.\n\`\`\`json\n${JSON.stringify({ mcp_call: { tool: last.tool, arguments: { command: last.command } } })}\n\`\`\``;
    const gave = asked ? "" : ` The tool: ${text.match(/out-\w+/)?.[0] ?? text.match(/declined|no tool named|another MCP server/)?.[0]}.`;
    return `Answer ${last.n} in ${tab}.${" word".repeat(last.len ?? 0)}${gave} End ${last.n}.`;
  };
}

interface Tab {
  name: string;
  p: Page;
  asking: Asking;
}

let n = 0;
/** Asks the chat of a tab, as a program. */
async function ask(t: Tab, wish: Omit<Wish, "n"> = {}, from?: string): Promise<{ n: number; text: string }> {
  const mine = ++n;
  const r = await t.asking.ask(`WISH ${JSON.stringify({ n: mine, ...wish })}`, from);
  return { n: mine, text: r.text };
}
const whole = (t: Tab, r: { n: number; text: string }, len = 0) => assert.equal(r.text, `Answer ${r.n} in ${t.name}.${" word".repeat(len)} End ${r.n}.`);
const gave = (t: Tab, r: { n: number; text: string }, what: string) => assert.equal(r.text, `Answer ${r.n} in ${t.name}. The tool: ${what}. End ${r.n}.`);
const run = (command: string) => ({ tool: "run_command", command: `echo ${command} | tee -a ${join(h.dir, "runs.txt")}` });
/** What the commands wrote, one line for each that ran. */
const ran = () => (existsSync(join(h.dir, "runs.txt")) ? readFileSync(join(h.dir, "runs.txt"), "utf8").trim().split("\n") : []);
const heard = (t: Tab) => t.p.evaluate(() => (window as unknown as { __heard: string[] }).__heard);
const button = (t: Tab, name: string) => t.p.locator("gmb-card").last().getByRole("button", { name, exact: true });
const bothAsk = (a: Tab, b: Tab) => Promise.all([a, b].map((t) => button(t, "Run").waitFor()));

/** A tab with the bridge on, and open to programs. */
async function open(name: string): Promise<Tab> {
  const p = await h.context.newPage();
  await p.addInitScript(inPage, name);
  // both have the same address once they are in a new chat, so the tab is found by this
  await p.goto(`https://gemini.google.com/app?tab=${name}`);
  await h.toggle(p);
  await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
  const before = new Set(asking.chats.keys());
  await p.locator("gmb-status .pill").click();
  await p.locator("gmb-status input[data-switch=programs]").click();
  await p.locator("gmb-status button.programs").waitFor();
  await p.locator("gmb-status .pill").click();
  for (let i = 0; i < 200; i++) {
    const id = [...asking.chats.keys()].find((k) => !before.has(k));
    if (id) return { name, p, asking: asking.chats.get(id)! };
    await p.waitForTimeout(30);
  }
  throw new Error("the tab never waited for messages");
}

/** The names are hexadecimal: they are in the address of a chat. */
async function withAll(names: string[], fn: (tabs: Tab[]) => Promise<void>): Promise<void> {
  const tabs: Tab[] = [];
  try {
    for (const name of names) tabs.push(await open(name));
    await fn(tabs);
  } finally {
    for (const t of tabs) await t.p.close();
  }
}
const withTabs = (fn: (a: Tab, b: Tab) => Promise<void>) => withAll(["a", "b"], ([a, b]) => fn(a, b));

/** The tool's policy, and a moment for the tabs to hear of it. */
async function policy(p: Policy, b: Tab): Promise<void> {
  await h.setSettings({ maxProgramMessages: 1000, policies: { run_command: p } });
  await b.p.waitForTimeout(300);
}

describe("programs ask the chats of two tabs at once", () => {
  it("gives each answer to the question of its own tab, long, short and with tools", () =>
    withTabs(async (a, b) => {
      await h.setSettings({ maxProgramMessages: 1000, ...auto("run_command") });
      await Promise.all(
        [a, b].map(async (t, k) => {
          for (let i = 0; i < 3; i++) {
            const len = k ? 5000 : 0;
            whole(t, await ask(t, { len, ms: k ? 900 : 100 }, `Agent ${t.name}`), len);
            gave(t, await ask(t, run(`out-${t.name}${i}`), `Agent ${t.name}`), `out-${t.name}${i}`);
          }
        }),
      );
      assert.deepEqual(ran().sort(), ["out-a0", "out-a1", "out-a2", "out-b0", "out-b1", "out-b2"]);
      for (const [t, other] of [[a, b], [b, a]]) assert.doesNotMatch((await heard(t)).join("\n"), new RegExp(`Agent ${other.name}|out-${other.name}`));
    }));

  it("goes on in one while the other is stopped, opens a new chat, is loaded anew and is closed", () =>
    withTabs(async (a, b) => {
      const long = () => ask(b, { len: 3000, ms: 2500 });
      let other = long();
      const stopped = a.asking.ask('WISH {"n":0,"len":3000,"ms":20000}');
      await a.p.locator("model-response").waitFor();
      a.asking.stop();
      assert.equal((await stopped).stopped, true);
      whole(b, await other, 3000);

      other = long();
      await a.asking.ask('WISH {"n":0}', "Codex", true);
      assert.equal(await a.p.locator("user-query").count(), 1);
      whole(b, await other, 3000);
      assert.equal(await b.p.locator("user-query").count(), 2);

      other = long();
      await a.p.reload();
      whole(b, await other, 3000);
      await a.p.locator("gmb-status button.programs").waitFor();
      whole(a, await ask(a));

      other = long();
      await a.p.close();
      whole(b, await other, 3000);
    }));
});

describe("cards of two tabs at once", () => {
  it("Run and Deny are for the call of their own tab, also when both want the same command", () =>
    withTabs(async (a, b) => {
      for (const [one, other] of [[a, b], [b, a]]) {
        const before = ran().length;
        const x = ask(one, run("out-same"));
        const y = ask(other, run("out-same"));
        await bothAsk(a, b);
        await button(one, "Run").click();
        gave(one, await x, "out-same");
        assert.equal(ran().length, before + 1);
        await button(other, "Deny").click();
        gave(other, await y, "declined");
        assert.equal(ran().length, before + 1);
      }
    }));

  it("Always allow in one leaves the card of the other waiting, and its next call runs without one", () =>
    withTabs(async (a, b) => {
      const x = ask(a, run("out-a"));
      const y = ask(b, run("out-b"));
      await bothAsk(a, b);
      await button(a, "Always allow").click();
      gave(a, await x, "out-a");
      await b.p.waitForTimeout(500);
      assert.deepEqual(ran(), ["out-a"]);
      await button(b, "Deny").click();
      gave(b, await y, "declined");
      gave(b, await ask(b, run("out-next")), "out-next");
    }));

  it("a tool set to Off or to Auto while the cards wait: Off runs nothing, whatever is pressed, and Auto presses nothing", () =>
    withTabs(async (a, b) => {
      let x = ask(a, run("out-a"));
      let y = ask(b, run("out-b"));
      await bothAsk(a, b);
      await policy("off", b);
      await button(a, "Run").click();
      await button(b, "Always allow").click();
      gave(a, await x, "no tool named");
      gave(b, await y, "no tool named");
      // Always allow did not turn it on again
      gave(a, await ask(a, run("out-a")), "no tool named");
      assert.deepEqual(ran(), []);

      await policy("ask", b);
      x = ask(a, run("out-a"));
      y = ask(b, run("out-b"));
      await bothAsk(a, b);
      await policy("auto", b);
      assert.deepEqual(ran(), []);
      await button(a, "Deny").click();
      await button(b, "Run").click();
      gave(a, await x, "declined");
      gave(b, await y, "out-b");
      assert.deepEqual(ran(), ["out-b"]);
    }));

  it("two servers with a tool of one name: what is pressed is for the server the card was about, also when the name goes to the other one", async () => {
    const second = await startTestServer({ token: TOKEN });
    const servers = [
      { id: "local", name: "local", url: h.url, token: TOKEN, enabled: true },
      { id: "second", name: "second", url: second.url, token: TOKEN, enabled: true },
    ];
    const set = (on: typeof servers) => h.setSettings({ maxProgramMessages: 1000, servers: on, policies: { local__run_command: "ask", second__run_command: "ask" } });
    try {
      await set(servers);
      await withTabs(async (a, b) => {
        h.calls.length = 0;
        const x = ask(a, { ...run("out-a"), tool: "local__run_command" });
        const y = ask(b, { ...run("out-b"), tool: "second__run_command" });
        await bothAsk(a, b);
        await button(a, "Always allow").click();
        gave(a, await x, "out-a");
        assert.deepEqual([h.calls, second.calls], [["run_command"], []]);
        await button(b, "Run").click();
        gave(b, await y, "out-b");
        assert.deepEqual([h.calls, second.calls], [["run_command"], ["run_command"]]);

        // the second still asks; its tool has the short name while the first server is off
        await set(servers.slice(0, 1));
        await a.p.waitForTimeout(300);
        void ask(a, run("out-swapped"));
        await button(a, "Run").waitFor();
        await set(servers.slice(1));
        await a.p.waitForTimeout(300);
        await button(a, "Run").click();
        await a.p.waitForFunction(() => (window as unknown as { __heard: string[] }).__heard.at(-1)?.includes("another MCP server"));
        assert.deepEqual([h.calls, second.calls], [["run_command"], ["run_command"]]);
      });
    } finally {
      second.close();
    }
  });
});

describe("eight tabs open to programs", () => {
  const eight = Array.from({ length: 8 }, (_, i) => `a${i}`);

  it("let in all at the same moment, each stays open to programs, also when the worker starts anew", () =>
    withAll(eight, async (tabs) => {
      const all = (what: (t: Tab) => Promise<unknown>) => Promise.all(tabs.map(what));
      const press = (t: Tab) => t.p.evaluate(() => document.querySelector("gmb-status")?.shadowRoot?.querySelector<HTMLElement>("input[data-switch=programs]")?.click());
      const allowed = () => h.worker.evaluate(async () => ((await chrome.storage.session.get("programTabs")).programTabs as number[]).length);
      const comes = async (n: number) => {
        for (let i = 0; (await allowed()) !== n && i < 50; i++) await tabs[0].p.waitForTimeout(30);
        assert.equal(await allowed(), n);
      };
      await all((t) => t.p.locator("gmb-status .pill").click());
      await all(press);
      await comes(0);
      await all(press);
      await comes(8);
      await killWorker(h.context);
      await all(async (t) => whole(t, await ask(t)));
    }));

  /** The server took none of them for closed. */
  const kept = (tabs: Tab[]) => assert.deepEqual(tabs.map((t) => t.asking.lost), tabs.map(() => 0));

  it("each waits again and again, and answers what it is asked, with and without tools", () =>
    withAll(eight, async (tabs) => {
      await h.setSettings({ maxProgramMessages: 1000, ...auto("run_command") });
      const began = Date.now();
      await Promise.all(
        tabs.map(async (t) => {
          whole(t, await ask(t));
          gave(t, await ask(t, run(`out-${t.name}`)), `out-${t.name}`);
        }),
      );
      const took = Date.now() - began;
      assert.ok(took < 15_000, `took ${took} ms`);
      assert.deepEqual(ran().sort(), eight.map((name) => `out-${name}`));
      const waits = tabs.map((t) => t.asking.waits);
      await tabs[0].p.waitForTimeout(4000);
      for (const [i, t] of tabs.entries()) assert.ok(t.asking.waits > waits[i], `${t.name} waits no more`);
      kept(tabs);
    }));

  it("six long tools at once hold up neither the others' answers nor their waits, and the sixth runs after one of them", () =>
    withAll(eight, async (tabs) => {
      await h.setSettings({ maxProgramMessages: 1000, ...auto("run_command") });
      h.server.running.most = 0;
      const long = tabs.slice(0, 6).map((t) => ask(t, { tool: "run_command", command: `sleep 8; echo out-${t.name}` }));
      for (let i = 0; h.server.running.now < 5 && i < 200; i++) await tabs[0].p.waitForTimeout(30);
      for (const t of tabs.slice(6)) {
        const began = Date.now();
        whole(t, await ask(t));
        assert.ok(Date.now() - began < 5000, `${t.name} answered after ${Date.now() - began} ms`);
      }
      for (const [i, r] of (await Promise.all(long)).entries()) gave(tabs[i], r, `out-${tabs[i].name}`);
      assert.equal(h.server.running.most, 5);
      kept(tabs);
    }));
});
