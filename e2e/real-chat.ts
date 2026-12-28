// The real gemini.google.com, signed out, for the scripts that measure how its models follow the instructions
// (obey.ts, edit.ts): a new chat with a model of the picker, a message, the reply and its calls.
import { chromium, type Page } from "playwright";
import { parseCalls, type ParsedCall } from "../src/shared/protocol.ts";

/**
 * What local-mcp-bridge-server says of the computer and its tools (systemNote in its builtin.ts): of the folders and
 * the file tools kept the same as there, of the shell only which one it is.
 */
export const NOTES = [
  "Computer: macOS 27.2 (arm64).",
  "Home folder: /Users/me.",
  'Working folder: /Users/me/proj. Relative paths in the tools start there; ~ is the home folder. When the user says "the workspace" (in any language), they mean this folder.',
  "read_file shows each line as its number, a tab, then the line as it is: the number and the tab are not part of the file.",
  "To change part of a file that exists, use edit_file: old_string is the text to replace, as the file has it (line breaks and indentation too, without read_file's numbers), and must appear once in the file; take in more lines around it until it does. Never put more than 10 lines in old_string: one wrong character in it fails the whole call. Change a longer part (a whole section) with several edit_file calls in one reply, each for one paragraph, list or function. Do not write the whole file again to change part of it.",
  "run_command uses /bin/bash.",
];

const browser = await chromium.launch({ channel: "chromium" });
export const close = () => browser.close();

/** A new chat with a model, by its name in the picker. The page comes without its input box now and then: it is opened again. */
export async function newChat(model: string, tries = 6): Promise<Page> {
  const p = await browser.newPage({ locale: "en-US" });
  try {
    await p.goto("https://gemini.google.com/app");
    await p.locator("rich-textarea .ql-editor").waitFor({ timeout: 12000 });
  } catch (e) {
    await p.close();
    if (tries <= 1) throw e;
    return newChat(model, tries - 1);
  }
  if (model !== "Auto") {
    await p.getByRole("button", { name: /mode picker/i }).click();
    await p.getByText(model, { exact: true }).click();
  }
  await p.waitForTimeout(500);
  return p;
}

/** Sends the `n`th message of a chat: the reply on one line, and its calls, read from the code of its blocks as the extension reads them (the page may show it as a tree). */
export async function ask(p: Page, text: string, n = 1): Promise<{ calls: ParsedCall[]; reply: string }> {
  const ed = p.locator("rich-textarea .ql-editor");
  await ed.click();
  await p.evaluate((t) => document.execCommand("insertText", false, t), text);
  await p.waitForTimeout(400);
  await p.locator(".send-button button").click();
  await p.waitForFunction(
    (k) => {
      const r = document.querySelectorAll("model-response");
      return r.length >= k && !document.querySelector(".send-button.stop") && (r[k - 1] as HTMLElement).innerText.length > 20;
    },
    n,
    { timeout: 150000, polling: 1000 },
  );
  await p.waitForTimeout(1500);
  const r = p.locator("model-response").nth(n - 1);
  const blocks = await r.locator("code-block").evaluateAll((all) => all.map((b) => b.querySelector("pre code")?.textContent ?? ""));
  const reply = await r.innerText();
  return { calls: parseCalls(blocks, reply).calls, reply: reply.replace(/\s+/g, " ") };
}
