// Against the real gemini.google.com (signed out): Gemini has to find a word that exists only in a file on this
// computer, through list_directory and read_file. Runs only with GMB_LIVE=1: it depends on Google's service.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import type { Locator, Page } from "playwright";
import { Asking } from "./asking.ts";
import { startHarness, type Harness } from "./harness.ts";

const live = process.env.GMB_LIVE === "1";

/** Signed out, Gemini asks now and then to sign in, and sends nothing till it is answered: "Not now", as a user would. */
function dismissSignIn(page: Page): void {
  const timer = setInterval(() => {
    void page
      .getByRole("button", { name: /^(Not now|나중에)$/ })
      .click({ timeout: 500 })
      .catch(() => undefined);
  }, 1000);
  page.on("close", () => clearInterval(timer));
}

// Google gives some browsers a new page: the same parts by other names. LIVE_PAGE=new or old: only that one.
const PAGE = process.env.LIVE_PAGE;
const BOX = ":is(rich-textarea .ql-editor, [data-test-id=prompt-input])";
const QUERY = ":is(user-query, [data-test-id=user-query])";
const REPLY = ":is(model-response, [data-test-id=model-response])";
const CODE = ":is(code-block, [data-testid=code-block], [data-testid=json-yaml-tree-view])";

/**
 * Gemini's page in a tab with the bridge on, and its input box. Which page it is stays the same in a browser: for the
 * other it is opened again without its cookies, as in a new one. `prepare` is told of each page before it loads.
 */
async function openGemini(h: Harness, prepare?: (page: Page) => Promise<void>, want = PAGE, tries = want ? 30 : 3): Promise<{ page: Page; editor: Locator }> {
  const page = await h.context.newPage();
  dismissSignIn(page);
  await prepare?.(page);
  await page.goto("https://gemini.google.com/app");
  const editor = page.locator(BOX);
  try {
    await editor.waitFor({ timeout: 15_000 });
    const is = (await page.locator("[data-test-id=prompt-input]").count()) ? "new" : "old";
    if (want && is !== want) throw new Error(`Gemini gave the ${is} page`);
    console.log(`the ${is} page`);
  } catch (e) {
    await page.close();
    if (tries <= 1) throw e;
    await h.context.clearCookies();
    return openGemini(h, prepare, want, tries - 1);
  }
  assert.equal(await h.toggle(page), true);
  return { page, editor };
}

/** Waits for a reply that has all these words, and no tool call in it. */
const replyWith = (page: Page, words: string[], timeout = 200_000) =>
  page.waitForFunction(
    ([reply, code, ws]) => [...document.querySelectorAll<HTMLElement>(reply)].some((r) => ws.every((w) => r.innerText.includes(w)) && !r.querySelector(code)),
    [REPLY, CODE, words] as const,
    { timeout, polling: 1000 },
  );

/** For openGemini: the generic mode, as on any page the extension does not know, and the extension's steps to `log`. */
const asUnknown = (log: (line: string) => unknown) => async (page: Page) => {
  page.on("console", (msg) => {
    if (msg.text().startsWith("[gmb]")) log(msg.text());
  });
  await page.addInitScript(() => {
    localStorage.setItem("gmb-generic", "1");
    localStorage.setItem("gmb-debug", "1");
  });
};

describe("real Gemini", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  it("finds a word that only a file on this computer holds", { timeout: 240_000 }, async () => {
    const word = `zebra-${randomBytes(3).toString("hex")}`;
    writeFileSync(join(h.dir, "note-for-gemini.txt"), `The magic word is ${word}.\n`);
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "auto", read_file: "auto" } });
    const { page, editor } = await openGemini(h);
    await page.locator("gmb-status").waitFor({ state: "attached" });
    // the pill shows the tools once the extension reached the server
    await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("2 tools"), null, { timeout: 15_000 });
    await editor.click();
    await page.keyboard.type(`What is the magic word in the .txt file in the folder ${h.dir} on my computer?`);
    await page.keyboard.press("Enter");

    await replyWith(page, [word]);
    const sent = await page.locator(QUERY).allInnerTexts();
    await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live.png"), fullPage: false });
    assert.ok(sent.length >= 2, "the extension sent at least one results message");
    const chips = await page.locator(".gmb-chip").allInnerTexts();
    assert.ok(chips.some((c) => c.includes("MCP Bridge instructions")), `instruction chip: ${chips.join(" | ")}`);
    assert.ok(chips.some((c) => c.includes("Tool results")), `results chip: ${chips.join(" | ")}`);
    const cards = await page.locator("gmb-card").evaluateAll((els) => els.map((e) => e.shadowRoot?.textContent ?? ""));
    assert.ok(cards.length >= 1 && cards.every((c) => c.includes("Done")), `cards: ${cards.join(" | ")}`);
  });
});

describe("real Gemini, Korean, with approvals", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ locale: "ko-KR" });
  });
  after(async () => {
    await h?.close();
  });

  it("asks before each call and runs on 실행", { timeout: 240_000 }, async () => {
    const word = `고양이-${randomBytes(2).toString("hex")}`;
    writeFileSync(join(h.dir, "메모.txt"), `비밀 단어는 ${word} 입니다.\n`);
    const { page, editor } = await openGemini(h);
    await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("도구 4개"), null, { timeout: 15_000 });
    await editor.click();
    await page.keyboard.type(`내 컴퓨터의 ${h.dir} 폴더에 있는 txt 파일에 적힌 비밀 단어가 뭐야?`);
    await page.keyboard.press("Enter");
    // Gemini needs two calls (list, read); each waits for a click. A third, if Gemini wants one, too.
    const answered = () =>
      page.evaluate(([reply, code, w]) => [...document.querySelectorAll<HTMLElement>(reply)].some((r) => r.innerText.includes(w) && !r.querySelector(code)), [REPLY, CODE, word] as const);
    let clicks = 0;
    try {
      for (let i = 0; i < 4 && !(await answered()); i++) {
        // two calls in one reply wait one after the other: the first card has the button then, not the last
        const run = page.locator("gmb-card").getByRole("button", { name: "실행", exact: true }).first();
        const next = await Promise.race([
          run.waitFor({ timeout: 120_000 }).then(() => "ask" as const),
          page.waitForFunction(([reply, w]) => [...document.querySelectorAll<HTMLElement>(reply)].some((r) => r.innerText.includes(w)), [REPLY, word] as const, { timeout: 120_000 }).then(() => "done" as const),
        ]);
        if (next === "done") break;
        if (i === 0) await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-ko-ask.png") });
        await run.click();
        clicks++;
      }
      await replyWith(page, [word], 120_000);
    } finally {
      await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-ko-done.png") });
      console.log(`last reply: ${JSON.stringify((await page.locator(REPLY).allInnerTexts()).at(-1) ?? "").slice(0, 600)}`);
    }
    assert.ok(clicks >= 1, "at least one call waited for 실행");
    const chips = await page.locator(".gmb-chip").allInnerTexts();
    assert.ok(chips.some((c) => c.includes("MCP Bridge 지침")), chips.join(" | "));
  });
});

// The generic mode (for Gemini Enterprise and other pages the extension does not know), tried on the real
// gemini.google.com: the extension is told not to use what it knows of the page. On the old page only: the new one draws
// JSON, so each call, as a tree, which this mode cannot read.
describe("real Gemini in generic mode", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  it("finds the word with nothing but the generic page rules", { timeout: 240_000 }, async () => {
    const word = `otter-${randomBytes(3).toString("hex")}`;
    writeFileSync(join(h.dir, "note-for-gemini.txt"), `The magic word is ${word}.\n`);
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "auto", read_file: "auto" } });
    const { page, editor } = await openGemini(h, asUnknown((line) => process.env.GMB_LOGS && console.log(line)), "old");
    await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("2 tools"), null, { timeout: 15_000 });
    await editor.click();
    await page.keyboard.type(`What is the magic word in the .txt file in the folder ${h.dir} on my computer?`);
    await page.keyboard.press("Enter");
    try {
      await replyWith(page, [word]);
    } finally {
      await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-guessed.png"), fullPage: false });
    }
    const sent = await page.locator(QUERY).allInnerTexts();
    assert.ok(sent.length >= 2, "the extension sent at least one results message");
    assert.equal(await page.locator(".gmb-chip").count(), 0, "no chips in generic mode");
    const cards = await page.locator("gmb-card").evaluateAll((els) => els.map((e) => e.shadowRoot?.textContent ?? ""));
    assert.ok(cards.length >= 1 && cards.some((c) => c.includes("Done")), `cards: ${cards.join(" | ")}`);
  });
});

describe("real Gemini as an unknown page, learned first", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  it("learns the page from the test message, then finds the word with what it learned", { timeout: 360_000 }, async () => {
    const word = `otter-${randomBytes(3).toString("hex")}`;
    writeFileSync(join(h.dir, "note-for-gemini.txt"), `The magic word is ${word}.\n`);
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "auto", read_file: "auto" } });
    const logs: string[] = [];
    const { page, editor } = await openGemini(h, asUnknown((line) => logs.push(line)), "old");
    await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("2 tools"), null, { timeout: 15_000 });

    // learning: the test message goes in where the user clicks, and out with the send button
    const learnBox = page.locator("gmb-status .learn");
    await page.locator("gmb-status .pill").click();
    await page.locator("gmb-status button", { hasText: "Learn this page" }).click();
    await editor.click();
    await editor.filter({ hasText: "gmb_test" }).waitFor();
    await page.locator(":is(.send-button button, button.send-button, [data-test-id=send-button])").first().click();
    await learnBox.filter({ hasText: "Everything seen" }).waitFor({ timeout: 120_000 });
    await page.locator("gmb-status button", { hasText: "Stop learning" }).click();
    await learnBox.filter({ hasText: "What the extension learned" }).waitFor();
    const roles = await page.locator("gmb-status .roles li").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-role")}=${e.getAttribute("data-found")}: ${(e as HTMLElement).innerText.replace(/\s+/g, " ")}`));
    const layouts = await h.worker.evaluate(async () => (await chrome.storage.local.get("layouts")).layouts as Record<string, unknown>);
    console.log(`learned:\n${roles.join("\n")}\n${JSON.stringify(layouts["https://gemini.google.com"], null, 1)}`);
    await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-learned.png"), fullPage: false });
    for (const role of ["input", "send", "mine", "reply", "code"]) {
      assert.ok(roles.some((r) => r.startsWith(`${role}=ok`) || r.startsWith(`${role}=unsure`)), `${role} learned: ${roles.join(" | ")}`);
    }
    await page.locator("gmb-status button", { hasText: "Close" }).click();

    // operating with what was learned
    try {
      await editor.click();
      await page.keyboard.type(`What is the magic word in the .txt file in the folder ${h.dir} on my computer?`);
      await page.keyboard.press("Enter");
      await replyWith(page, [word]);
    } finally {
      await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-generic.png"), fullPage: false });
      const flow = await page.evaluate(() => document.querySelector("gmb-status")?.shadowRoot?.querySelector(".flow")?.textContent ?? "");
      console.log(`status line: ${flow}\nsent: ${JSON.stringify(await page.locator(QUERY).allInnerTexts()).slice(0, 2000)}\n${logs.join("\n").slice(-6000)}`);
    }
    assert.ok(logs.some((l) => /reply finished \d+ learned/.test(l)), "replies were found by what was learned");
    const cards = await page.locator("gmb-card").evaluateAll((els) => els.map((e) => e.shadowRoot?.textContent ?? ""));
    assert.ok(cards.length >= 1 && cards.every((c) => c.includes("Done")), `cards: ${cards.join(" | ")}`);
  });
});

// What local-mcp-bridge-server says of Gemini's own folder (its memory.ts), which the test server says here in its
// place: with it, Gemini finds its skills in both folders made for the test, the test server's home (~ of its
// file tools) and working folder, and the project's instructions in the working folder.
const OWN_FOLDER =
  "Your own folder on my computer is ~/.gemini: your standing instructions are in ~/.gemini/GEMINI.md, your skills in ~/.gemini/skills " +
  "(a folder for each skill, whose SKILL.md says when and how to use it). " +
  "In the working folder, GEMINI.md and .gemini/skills (where there are) are that project's own instructions and skills, and come first where they differ from yours.";

describe("real Gemini: its own folder", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({ work: "proj", note: OWN_FOLDER });
  });
  after(async () => {
    await h?.close();
  });

  it("finds its skills and the project's instructions in the working folder", { timeout: 600_000 }, async () => {
    const id = randomBytes(3).toString("hex");
    const skill = `otter-${id}`;
    const projectSkill = `heron-${id}`;
    const word = `kestrel-${id}`;
    const work = h.work!;
    const addSkill = (root: string, name: string, what: string) => {
      mkdirSync(join(root, ".gemini", "skills", name), { recursive: true });
      writeFileSync(join(root, ".gemini", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Counts the ${what} in a picture.\n---\n`);
    };
    addSkill(h.dir, skill, "otters");
    addSkill(work, projectSkill, "herons");
    writeFileSync(join(work, "GEMINI.md"), `# This project\n\nThe code word of this project is ${word}.\n`);
    // no shell: there ~ is the home folder of this computer, not the test's
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "auto", read_file: "auto" } });
    const { page, editor } = await openGemini(h);
    await page.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"), null, { timeout: 15_000 });

    const ask = async (question: string, words: string[]) => {
      await editor.click();
      await page.keyboard.type(question);
      await page.keyboard.press("Enter");
      await replyWith(page, words);
    };
    try {
      await ask("Which skills do you have on my computer? Name them.", [skill, projectSkill]);
      await ask("What is the code word of the project I am working on?", [word]);
    } finally {
      await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-own-folder.png"), fullPage: false });
      console.log(`calls: ${h.calls.join(", ")}\nsent: ${JSON.stringify(await page.locator(QUERY).allInnerTexts()).slice(0, 1500)}`);
    }
    assert.ok(h.calls.includes("list_directory") && h.calls.includes("read_file"), `calls: ${h.calls.join(", ")}`);
  });
});

describe("real Gemini, asked by a program", { skip: !live && "set GMB_LIVE=1 to run against gemini.google.com" }, () => {
  let h: Harness;
  const asking = new Asking();
  before(async () => {
    h = await startHarness({ asking });
  });
  // Asking knows one page: that of the test before would take the next one's message
  afterEach(async () => {
    for (const p of h.context.pages()) if (p.url().startsWith("https://gemini.google.com/")) await p.close();
  });
  after(async () => {
    await h?.close();
  });

  it("knows in the same chat what it was told before, and nothing of it in a new one", { timeout: 240_000 }, async () => {
    const word = `heron-${randomBytes(3).toString("hex")}`;
    const question = "Which code word did I tell you in this conversation? Answer with the word alone, or with NONE if I told you none.";
    // no tools, so no instructions: now and then Gemini balks at them, and this is about the chat alone
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "off", read_file: "off" } });
    const { page } = await openGemini(h);
    await page.locator("gmb-status .pill").click();
    await page.locator("gmb-status input[data-switch=programs]:enabled").click();
    await page.locator("gmb-status .pill").click();
    try {
      // what it says when it does not know the word is its own affair: most often NONE, now and then an excuse
      for (const [text, newChat, knows] of [
        [`The code word is ${word}. Answer only: OK.`, true, null],
        [question, false, true],
        [question, true, false],
      ] as const) {
        const r = await asking.ask(text, "Claude Code", newChat);
        console.log(`${newChat ? "new chat" : "same chat"}: ${JSON.stringify(r)}`);
        assert.equal(r.isError, false, r.text);
        if (knows !== null) assert.equal(r.text.includes(word), knows, r.text);
        if (newChat) assert.equal(await page.locator(QUERY).count(), 1);
      }
      assert.equal(await page.locator("gmb-status button.programs").count(), 1, "programs may still write");
    } finally {
      await page.screenshot({ path: join(process.env.SHOTS ?? h.dir, "live-new-chat.png"), fullPage: false });
      console.log(`states: ${asking.states.join(", ")}`);
    }
  });

  it("stops while it writes a long text: what there is of it comes back, and the next message is answered", { timeout: 240_000 }, async () => {
    await h.setSettings({ policies: { run_command: "off", write_file: "off", list_directory: "off", read_file: "off" } });
    const { page } = await openGemini(h);
    await page.locator("gmb-status .pill").click();
    await page.locator("gmb-status input[data-switch=programs]:enabled").click();
    await page.locator("gmb-status .pill").click();
    const answer = asking.ask("Write an essay of 3000 words about the history of bridges, in many paragraphs.", "Claude Code", true);
    // well into the text
    await page.waitForFunction(() => (document.querySelector<HTMLElement>(":is(message-content, [data-model-response-turn-id])")?.innerText.length ?? 0) > 600, null, { timeout: 120_000, polling: 100 });
    asking.stop();
    const r = await answer;
    console.log(`stopped: ${JSON.stringify(r).slice(0, 300)} (${r.text.length} characters)`);
    assert.ok(r.stopped && r.inChat && !r.isError, JSON.stringify(r).slice(0, 300));
    assert.ok(r.text.length > 300, `what was written: ${r.text.length} characters`);
    const length = () => page.locator(REPLY).first().evaluate((r) => (r as HTMLElement).innerText.length);
    const then = await length();
    await page.waitForTimeout(3000);
    assert.equal(await length(), then, "it writes no more");
    const next = await asking.ask("Answer only: OK.");
    console.log(`next: ${JSON.stringify(next)}`);
    assert.ok(!next.isError && /OK/.test(next.text), JSON.stringify(next));
  });
});
