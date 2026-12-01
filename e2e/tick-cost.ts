// How long the extension's tick takes on a long conversation: on the mock of gemini.google.com and on the mock of
// another chat page (guessing, and learned), idle and while a reply is awaited. Read from the extension's own
// performance log (the test build writes a summary every 3 s).
//
//   node scripts/build.mjs --test && node e2e/tick-cost.ts [turns] [filler elements] [every nth filler a custom element] [ms between redraws]

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { auto, startHarness, type Harness } from "./harness.ts";

const TURNS = Number(process.argv[2] ?? 300);
const FILLER = Number(process.argv[3] ?? 15000);
/** Every how many of the filler elements is a custom element without a shadow root (as Angular pages have); 0: none. */
const CUSTOM = Number(process.argv[4] ?? 0);
/** The reply is drawn anew this often (the mock draws the whole list anew at each step). */
const STEP_MS = Number(process.argv[5] ?? 150);
const dir = import.meta.dirname;
const GEMINI = readFileSync(join(dir, "mock-gemini.html"), "utf8");
const CHAT = readFileSync(join(dir, "mock-chat.html"), "utf8");

const code = (i: number) => `\`\`\`python\nfor i in range(${i}):\n    print("line", i)\n    total += i\n\`\`\``;
const answer = (i: number) => `Here is part ${i} of the answer, with some words to read.\n${code(i)}\nAnd a few more words after the code block, as replies have.\n${code(i + 1)}\nDone.`;
const LONG = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of a long answer that is written bit by bit.`).join("\n");

/** What a real page has around its chat: a list of chats, toolbars, wrappers. */
async function addFiller(page: Page): Promise<void> {
  await page.evaluate(([n, custom]) => {
    const nav = document.createElement("nav");
    for (let i = 0; i < n / 5; i++) {
      const a = document.createElement("a");
      const s = document.createElement("span");
      s.textContent = `Chat number ${i}`;
      a.append(s);
      nav.append(a);
    }
    const side = document.createElement("div");
    side.style.cssText = "position:fixed;left:-9999px;top:0;width:300px";
    let at: Element = side;
    for (let i = 0; i < (n * 3) / 5; i++) {
      const d = document.createElement(custom && i % custom === 0 ? "x-wrap" : i % 3 ? "div" : "span");
      d.className = "wrap w" + (i % 7);
      if (i % 4 === 0) d.textContent = "x";
      (i % 9 ? at : side).append(d);
      at = i % 9 ? d : side;
      if (i % 5 === 0) at = side;
    }
    side.prepend(nav);
    document.body.append(side);
  }, [FILLER, CUSTOM] as const);
}

async function open(h: Harness, url: string, init: Record<string, unknown>): Promise<Page> {
  const page = await h.context.newPage();
  await page.addInitScript((v) => Object.assign(window, v), init);
  await page.goto(url);
  await addFiller(page);
  if (!(await h.toggle(page))) throw new Error("the bridge did not turn on");
  await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
  return page;
}

const lines = (h: Harness) => h.worker.evaluate(async () => ((await chrome.storage.session.get("perfLines")).perfLines as string[] | undefined) ?? []);
const clear = (h: Harness) => h.worker.evaluate(() => chrome.storage.session.remove("perfLines"));

/** The summaries of the next `secs` seconds, as "name: mean ms per run (max)" over all of them. */
async function measure(h: Harness, label: string, secs: number): Promise<void> {
  await clear(h);
  await new Promise((r) => setTimeout(r, secs * 1000));
  const sums = (await lines(h)).filter((l) => /last \d+ s: extension/.test(l));
  const by = new Map<string, { n: number; total: number; max: number }>();
  let own = 0;
  let span = 0;
  for (const l of sums) {
    const head = /last (\d+) s: extension (\d+) ms/.exec(l);
    if (head) {
      span += Number(head[1]);
      own += Number(head[2]);
    }
    for (const m of l.matchAll(/· ([\w.]+) ×(\d+) (\d+) ms(?:, max (\d+))?/g)) {
      const s = by.get(m[1]) ?? { n: 0, total: 0, max: 0 };
      s.n += Number(m[2]);
      s.total += Number(m[3]);
      s.max = Math.max(s.max, Number(m[4] ?? 0));
      by.set(m[1], s);
    }
  }
  const parts = [...by].sort((a, b) => b[1].total - a[1].total).map(([name, s]) => `${name} ${(s.total / s.n).toFixed(2)} ms ×${s.n}${s.max ? ` (max ${s.max})` : ""}`);
  console.log(`${label.padEnd(44)} extension ${span ? ((own / (span * 1000)) * 100).toFixed(2) : "?"} % of ${span} s · ${parts.join(" · ")}`);
}

async function elements(page: Page): Promise<number> {
  return page.evaluate(() => {
    let n = 0;
    const walk = (root: Document | ShadowRoot | Element) => {
      for (const el of root.querySelectorAll("*")) {
        n++;
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return n;
  });
}

const h = await startHarness();
try {
  await h.context.route("https://gemini.google.com/**", (route) => route.fulfill({ contentType: "text/html", body: GEMINI }));
  await h.context.route("https://chat.example.test/**", (route) => route.fulfill({ contentType: "text/html", body: CHAT }));
  await h.setSettings({ perfLog: true, ...auto("list_directory", "read_file") });

  // gemini.google.com (its mock): a long conversation there before, then a message whose reply takes 12 s
  {
    const page = await open(h, "https://gemini.google.com/app", { __replies: [LONG], __initial: Array.from({ length: TURNS }, (_, i) => answer(i)), __delay: 12_000 });
    console.log(`gemini mock: ${await elements(page)} elements`);
    await measure(h, "gemini · idle", 9);
    await page.locator(".ql-editor").click();
    await page.keyboard.type("What is in my Documents folder?");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1500);
    await measure(h, "gemini · awaiting the reply", 9);
    await page.close();
  }

  const initial = Array.from({ length: TURNS }, (_, i) => [
    { role: "user", text: `Question number ${i} of the conversation?` },
    { role: "model", text: answer(i) },
  ]).flat();

  // another chat page, guessed: the same, the reply written in 80 steps of 150 ms (the list drawn anew at each)
  for (const learned of [false, true]) {
    await h.worker.evaluate(
      (l) =>
        l
          ? chrome.storage.local.set({
              layouts: {
                "https://chat.example.test": { v: 1, at: 1, input: ["chat-app", "textarea"], send: ["chat-app", "icon-button"], list: ["chat-app", "div.log"], mine: "div.user", reply: "div.model", code: "pre" },
              },
            })
          : chrome.storage.local.remove("layouts"),
      learned,
    );
    await h.worker.evaluate(() => chrome.storage.local.remove("given"));
    const page = await open(h, "https://chat.example.test/", { __replies: [LONG], __initial: initial, __steps: Math.round(12_000 / STEP_MS), __stepMs: STEP_MS, __lingerMs: 500 });
    const name = learned ? "generic, learned" : "generic, guessing";
    console.log(`${name}: ${await elements(page)} elements`);
    await measure(h, `${name} · idle`, 9);
    await page.locator("textarea").click();
    await page.keyboard.type("What is in my Documents folder?");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(2500);
    await measure(h, `${name} · awaiting the reply`, 9);
    await page.waitForTimeout(4000);
    await measure(h, `${name} · after a reply without calls`, 9);
    await page.close();
  }
} finally {
  await h.close();
}
