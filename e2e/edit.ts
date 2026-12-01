// How often Gemini changes a file with a right edit_file: sends the instructions with a change to ask for to the real
// gemini.google.com (signed out), gives a read_file of the file back with line numbers when it asks for one, and
// counts the edit_file calls whose old_string is in the file once (without the numbers) and that make the change asked
// for. Run it after changing the wording of the line-number or edit_file notes:
//   MODELS="4 Neon,4 Carbon" RUNS=3 node e2e/edit.ts
// The model names are those of the picker (signed out, 2026-11).
import { chromium, type Page } from "playwright";
import { buildInstructions, formatResults, parseCalls, type ToolInfo } from "../src/shared/protocol.ts";

const models = (process.env.MODELS ?? "4 Neon").split(",");
const runs = Number(process.env.RUNS ?? 2);
const obj = (properties: Record<string, object>, required: string[]) => ({ type: "object", properties, required });
const TOOLS: ToolInfo[] = [
  { name: "run_command", description: "Run a bash command line on the user's computer (/bin/bash -c) and return its exit code and output.", inputSchema: obj({ command: { type: "string" } }, ["command"]) },
  { name: "read_file", description: "Read a text file. Each line comes as its number, a tab, then the line.", inputSchema: obj({ path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, ["path"]) },
  {
    name: "edit_file",
    description: "Change part of a text file: replace old_string with new_string. old_string is the file's text as it is (line breaks and indentation too, without read_file's line numbers) and must appear once in the file, unless replace_all is true.",
    inputSchema: obj({ path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } }, ["path", "old_string", "new_string"]),
  },
  { name: "list_directory", description: "List the files and folders in a folder.", inputSchema: obj({ path: { type: "string" } }, ["path"]) },
];
const notes = [
  "Computer: macOS 27.2 (arm64).",
  "Home folder: /Users/me.",
  'Working folder: /Users/me/proj. Relative paths in the tools start there; ~ is the home folder. When the user says "the workspace" (in any language), they mean this folder.',
  "read_file shows each line as its number, a tab, then the line as it is: the number and the tab are not part of the file.",
  "To change part of a file that exists, use edit_file: old_string is the text to replace, as the file has it (line breaks and indentation too, without read_file's numbers), and must appear once in the file; take in more lines around it until it does. Do not write the whole file again to change part of it.",
  "run_command uses /bin/bash.",
];
const FILE = 'const express = require("express");\nconst app = express();\n\napp.get("/", (req, res) => res.send("hi"));\n\napp.listen(3000, () => {\n  console.log("listening on 3000");\n});\n';
const numbered = FILE.slice(0, -1).split("\n").map((l, i) => `${i + 1}\t${l}`).join("\n");
const question = "In server.js in the workspace, change the port from 3000 to 8080, the log line too.";

async function ask(p: Page, text: string, n: number): Promise<string> {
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
  return p.locator("model-response").nth(n - 1).innerText();
}

const b = await chromium.launch({ channel: "chromium" });
for (const model of models) {
  let ok = 0;
  for (let i = 0; i < runs; i++) {
    const p = await b.newPage({ locale: "en-US" });
    let verdict = "";
    try {
      await p.goto("https://gemini.google.com/app");
      await p.locator("rich-textarea .ql-editor").waitFor({ timeout: 30000 });
      if (model !== "Auto") {
        await p.getByRole("button", { name: /mode picker/i }).click();
        await p.getByText(model, { exact: true }).click();
      }
      await p.waitForTimeout(500);
      const r1 = await ask(p, `${buildInstructions(TOOLS, notes)}\n\n${question}`, 1);
      const c1 = parseCalls([r1], r1).calls;
      if (!c1.length) throw new Error(`no call first: ${r1.replace(/\s+/g, " ").slice(0, 160)}`);
      let edit = c1.find((c) => c.tool === "edit_file");
      if (!edit) {
        const outcomes = c1.map((c) => ({ tool: c.tool, ok: c.tool === "read_file", text: c.tool === "read_file" ? numbered : "not in this test" }));
        const r2 = await ask(p, formatResults(outcomes, 20000), 2);
        const c2 = parseCalls([r2], r2).calls;
        edit = c2.find((c) => c.tool === "edit_file");
        if (!edit) throw new Error(`no edit_file second (${c1.map((c) => c.tool).join(",")} then ${c2.map((c) => c.tool).join(",") || "none"}): ${r2.replace(/\s+/g, " ").slice(0, 200)}`);
      }
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      const old = str(edit.arguments.old_string);
      const put = str(edit.arguments.new_string);
      const times = old ? FILE.split(old).length - 1 : 0;
      const after = times === 1 ? FILE.replace(old, put) : "";
      const right = after.includes("app.listen(8080") && after.includes("listening on 8080") && !after.includes("3000");
      const numbersIn = /^\s*\d+\t/m.test(old);
      verdict = `${times === 1 && right ? "OK  " : "BAD "} once=${times} right=${right} numbers=${numbersIn} old=${JSON.stringify(old).slice(0, 90)}`;
      if (times === 1 && right) ok++;
    } catch (e) {
      verdict = `ERR  ${String(e).slice(0, 260)}`;
    }
    console.log(`${model} | ${verdict}`);
    await p.close();
  }
  console.log(`== ${model}: ${ok}/${runs}`);
}
await b.close();
