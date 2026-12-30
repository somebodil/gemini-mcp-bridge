// The input box of the Enterprise-like page (mock-enterprise.html), a real ProseMirror (real-prosemirror.ts): what the
// page sends is the box's document as markdown, where prose gets a backslash before _ * ~ ` [ ] \ and code none.
// What the tools gave must reach the AI as it is, with the instructions, with what the user writes meanwhile and from
// a program, learned and not learned; and a box without code blocks must still get the whole text.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Page } from "playwright";
import { buildInstructions, MARK } from "../src/shared/protocol.ts";
import { Asking } from "./asking.ts";
import { HOME, read, serveEnterprise, SITE } from "./enterprise-page.ts";
import { auto, startHarness, type Harness } from "./harness.ts";
import { enterpriseEditor, learnEnterprise } from "./learning.ts";
import type { RealOptions } from "./real-prosemirror.ts";

const call = (...paths: string[]) =>
  `I will look.\n\n${paths.map((path) => `\`\`\`json\n${JSON.stringify({ mcp_call: { tool: "read_file", arguments: { path } } })}\n\`\`\``).join("\n\n")}`;

/** All that markdown reads as a sign, and what an editor may lose: blank lines, tabs, spaces, tags. */
const HARD = [
  "보고서_인증_최종.txt  ~/a/b~  *star* **two** [x](y) [ ] `code` C:\\logs\\new \\_ \\\\",
  "# title",
  "- item",
  "1. one",
  "> quote",
  "",
  "",
  "\tindented\twith tabs",
  "    four spaces, two at the end  ",
  "<b>tag</b> &amp; &lt; \" '",
  "```js",
  "const a_b = `x`;",
  "```",
  "~~~",
  "---",
  "| a | b_c |",
  "마지막_줄_",
].join("\n");

let h: Harness;
let asking: Asking;

before(async () => {
  asking = new Asking();
  h = await startHarness({ asking });
  await serveEnterprise(h.context);
  writeFileSync(join(h.dir, "hard_file.txt"), HARD);
  writeFileSync(join(h.dir, "short.txt"), "ok");
  writeFileSync(join(h.dir, "big.txt"), Array.from({ length: 1500 }, (_, i) => `row_${i}_of the *big* file [${i}] ~ C:\\x\\${i}`).join("\n"));
});
after(async () => {
  await h?.close();
});
beforeEach(async () => {
  await h.setSettings(auto("read_file"));
  await h.worker.evaluate(() => chrome.storage.local.remove(["given", "layouts"]));
  asking.states.length = 0;
});

type MockWindow = { __sent: string[]; __newChat: () => void };

interface Chat {
  page: Page;
  logs: string[];
}

async function open(replies: string[], o: { learned?: boolean; real?: RealOptions } = {}): Promise<Chat> {
  const page = await h.context.newPage();
  const logs: string[] = [];
  page.on("console", (m) => logs.push(m.text()));
  page.on("pageerror", (e) => logs.push(`PAGE ERROR ${e.message}`));
  await page.addInitScript(
    ([r, real]) => {
      localStorage.setItem("gmb-debug", "1");
      Object.assign(window, { __replies: r, __stepMs: 60, __realOptions: real });
    },
    [replies, o.real ?? {}] as const,
  );
  await page.goto(SITE + HOME);
  assert.equal(await h.toggle(page), true);
  await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 10_000 });
  if (o.learned) {
    await learnEnterprise(page);
    await page.evaluate(() => {
      (window as unknown as MockWindow).__newChat();
      (window as unknown as MockWindow).__sent.length = 0;
    });
  }
  return { page, logs };
}

/** The `n`th message that went out (from 1). */
async function sent(c: Chat, n: number): Promise<string> {
  try {
    await c.page.waitForFunction((k) => (window as unknown as MockWindow).__sent.length >= k, n, { timeout: 30_000 });
  } catch {
    throw new Error(`message ${n} did not go out; the page's log:\n${c.logs.join("\n")}`);
  }
  return (await c.page.evaluate(() => (window as unknown as MockWindow).__sent))[n - 1];
}

async function say(c: Chat, text: string): Promise<void> {
  await enterpriseEditor(c.page).click();
  await c.page.keyboard.type(text);
  await c.page.keyboard.press("Enter");
}

const file = (name: string) => join(h.dir, name);

for (const learned of [true, false])
  describe(`a real ProseMirror box, ${learned ? "learned" : "not learned"}`, () => {
    it("the instructions and the results go out as they are, the user's text after them", async () => {
      const c = await open([call(file("hard_file.txt"), file("short.txt")), "Read.", call(file("short.txt")), "Read again."], { learned });
      try {
        await say(c, "What is in it?");
        const first = read(await sent(c, 1));
        assert.equal(first.codes.length, 1);
        const [instructions] = first.codes;
        assert.ok(instructions.startsWith(MARK.instructions) && instructions.endsWith(MARK.instructionsEnd));
        // word for word, but for the tools and the notes
        const rules = buildInstructions([{ name: "x" }]).split("An example of")[0].split("\n").filter((l) => /^(- |\s\s)/.test(l) && !l.includes('"tool"') && !l.includes("<<END"));
        assert.ok(rules.length > 15);
        for (const l of rules.slice(0, 15)) assert.ok(instructions.includes(l), l);
        assert.equal(first.text, "What is in it?");
        const results = read(await sent(c, 2));
        assert.deepEqual(results.codes, [HARD, "ok"]);
        assert.equal(results.text, `${MARK.results}\n#1 read_file → ok\n#2 read_file → ok`);
        // the answer to the results is found on the page, and a later message carries nothing
        await c.page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.querySelector(".pill") !== null);
        for (const end = Date.now() + 20_000; !c.logs.some((l) => l.includes("answer without calls")); ) {
          assert.ok(Date.now() < end, c.logs.join("\n"));
          await c.page.waitForTimeout(50);
        }
        await say(c, "And the short one?");
        assert.equal(await sent(c, 3), "And the short one?");
        assert.deepEqual(read(await sent(c, 4)).codes, ["ok"]);
        assert.equal(c.logs.filter((l) => /did not take the code|PAGE ERROR/.test(l)).length, 0, c.logs.join("\n"));
      } finally {
        await c.page.close();
      }
    });

    it("a result of 50,000 characters", async () => {
      await h.setSettings({ ...auto("read_file"), maxResultChars: 100_000 });
      const c = await open([call(file("big.txt")), "Read."], { learned });
      try {
        await say(c, "Read the big one");
        await sent(c, 1);
        assert.deepEqual(read(await sent(c, 2)).codes, [readFileSync(file("big.txt"), "utf8")]);
      } finally {
        await c.page.close();
      }
    });

    it("what the user writes meanwhile stays as they wrote it, behind the results", async () => {
      const c = await open([call(file("hard_file.txt")), "Read."], { learned });
      try {
        // the call waits for the user's click: the time to write
        await h.setSettings({ policies: { read_file: "ask" } });
        await say(c, "What is in it?");
        await sent(c, 1);
        const run = c.page.locator("gmb-card button", { hasText: "Run" }).first();
        await run.waitFor({ timeout: 20_000 });
        await enterpriseEditor(c.page).click();
        await c.page.keyboard.type("my own ");
        await c.page.keyboard.press("ControlOrMeta+b");
        await c.page.keyboard.type("words");
        await run.click();
        await c.page.locator("gmb-status .notice", { hasText: "results" }).waitFor({ timeout: 20_000 });
        await enterpriseEditor(c.page).click();
        await c.page.keyboard.press("Enter");
        const m = read(await sent(c, 2));
        assert.deepEqual(m.codes, [HARD]);
        assert.equal(m.text, `${MARK.results}\n#1 read_file → ok\nmy own words`);
      } finally {
        await c.page.close();
      }
    });
  });

describe("a box of ProseMirror that is not like that", () => {
  for (const real of [{ noCode: true }, { noCode: true, noUndo: true }])
    it(`without code blocks${real.noUndo ? " and without undo" : ""}: the text goes in once, with a note on the backslashes`, async () => {
      const c = await open([call(file("hard_file.txt")), "Read."], { real });
      try {
        await say(c, "What is in_it?");
        const first = await sent(c, 1);
        assert.match(first, /^\\\[MCP Bridge · note: this page may have put a backslash/);
        assert.equal(first.split("follow these for the rest").length, 2, "once");
        assert.ok(read(first).text.endsWith("What is in_it?"));
        const results = await sent(c, 2);
        assert.match(results, /^\\\[MCP Bridge · note: /);
        assert.equal(results.split("indented").length, 2, "once");
        assert.ok(results.includes("보고서\\_인증\\_최종.txt"), "the page's backslashes, which the note tells of");
        assert.ok(c.logs.some((l) => l.includes("did not take the code of a message as code")));
      } finally {
        await c.page.close();
      }
    });
});

describe("a program, in a real ProseMirror box", () => {
  it("the code of its message goes out as it is, and the answer comes back", async () => {
    await h.setSettings({});
    const c = await open(["The answer.", "The second."], { learned: true });
    try {
      await c.page.locator("gmb-status .pill").click();
      await c.page.locator("gmb-status input[data-switch=programs]").click();
      await c.page.locator("gmb-status .pill").click();
      const answer = await asking.ask(`Review this:\n\n\`\`\`text\n${HARD.replaceAll("```", "~~")}\n\`\`\`\n\nIs it right?`);
      assert.equal(answer.isError, false, answer.text);
      assert.match(answer.text, /The answer\./);
      const m = read(await sent(c, 1));
      assert.equal(m.codes.length, 2);
      assert.equal(m.codes[1], HARD.replaceAll("```", "~~"));
      assert.match(m.text, /^\[Claude Code\] Review this:\nIs it right\?$/);
    } finally {
      await c.page.close();
    }
  });
});
