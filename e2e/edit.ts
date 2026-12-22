// How often Gemini changes a file with a right edit_file: sends the instructions with a change to ask for to the real
// gemini.google.com (signed out), gives a read_file of the file back with line numbers when it asks for one, and
// counts the replies whose edit_file calls each have an old_string that is in the file once (without the numbers) and
// that together make the change asked for. Two changes: a short one, and a whole section of a document (CASES=long),
// where the length of the longest old_string shows whether Gemini goes in parts. Run it after changing the wording of
// the line-number or edit_file notes:
//   MODELS="Neon,Carbon" RUNS=3 CASES=short,long node e2e/edit.ts
// The model names are those of the picker (signed out, 2026-12).
import type { Page } from "playwright";
import { buildInstructions, formatResults, RESULT_CHARS, type ToolInfo } from "../src/shared/protocol.ts";
import { ask, close, newChat, NOTES } from "./real-chat.ts";

const models = (process.env.MODELS ?? "Neon").split(",");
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
interface Case {
  file: string;
  question: string;
  /** Whether the file, changed, is as asked. */
  right: (after: string) => boolean;
}
const LONG = `# Plan

## Goals

- Keep the notes of a small team in one place.
- Answer a search in under a second.

## Storage

The notes are kept in **Postgres 16**, on one server (\`db-1\`), with a copy on \`db-2\`.

- **Tables:** Postgres holds three tables: \`notes\`, \`tags\` and \`people\`.
    - \`notes\` has 41,200 rows (median 1.8 KB, largest 212 KB).
    - \`tags\` has 3,150 rows, joined by \`note_id\`.
- **Search:** a Postgres index over the title and the text; 95% of the searches end in 140 ms.

### Backups

- Each night at 02:30, Postgres is dumped to \`/backup/notes\` (about 310 MB).
    - Kept for 30 days, then one of each month.
- A dump was last restored on 2026-08-14: 6 minutes, no row lost.

| Step | Tool | Time |
| ---- | ---- | ---- |
| Dump | Postgres dump | 4 min |
| Copy to \`db-2\` | Postgres replication | 1 min |

### Open questions

- Is one Postgres server enough for 200 people?
- Who gets the alert when the Postgres dump fails?

## People

- Two developers, one designer.
`;
const CASES: Record<string, Case> = {
  short: {
    file: 'const express = require("express");\nconst app = express();\n\napp.get("/", (req, res) => res.send("hi"));\n\napp.listen(3000, () => {\n  console.log("listening on 3000");\n});\n',
    question: "In server.js in the workspace, change the port from 3000 to 8080, the log line too.",
    right: (after) => after.includes("app.listen(8080") && after.includes("listening on 8080") && !after.includes("3000"),
  },
  long: {
    file: LONG,
    question: "In plan.md in the workspace, rewrite the whole section Storage, with its parts Backups and Open questions: we use SQLite now, not Postgres, and each sentence should be shorter. Keep the headings and every number. Leave the other sections as they are.",
    right: (after) =>
      !after.includes("Postgres") && after.includes("SQLite") && after.startsWith(LONG.slice(0, LONG.indexOf("## Storage"))) && after.endsWith(LONG.slice(LONG.indexOf("## People"))) && ["## Storage", "### Backups", "### Open questions", "41,200", "3,150", "212 KB", "310 MB"].every((x) => after.includes(x)),
  },
};
const cases = (process.env.CASES ?? "short,long").split(",");
const numbered = (file: string) => file.slice(0, -1).split("\n").map((l, i) => `${i + 1}\t${l}`).join("\n");

/** The edit_file calls of a new chat asked `question`: in the first reply, or after the file it asked to read. */
async function editsOf(p: Page, file: string, question: string): Promise<{ old: string; put: string }[]> {
  const first = await ask(p, `${buildInstructions(TOOLS, NOTES)}\n\n${question}`);
  if (!first.calls.length) throw new Error(`no call first: ${first.reply.slice(0, 160)}`);
  const isEdit = (c: { tool: string }) => c.tool === "edit_file";
  let edits = first.calls.filter(isEdit);
  if (!edits.length) {
    const outcomes = first.calls.map(({ tool }) => (tool === "read_file" ? { tool, ok: true, text: numbered(file) } : { tool, ok: false, text: "not in this test" }));
    const second = await ask(p, formatResults(outcomes, RESULT_CHARS), 2);
    edits = second.calls.filter(isEdit);
    const tools = (r: { calls: { tool: string }[] }) => r.calls.map((c) => c.tool).join(",") || "none";
    if (!edits.length) throw new Error(`no edit_file second (${tools(first)} then ${tools(second)}): ${second.reply.slice(0, 200)}`);
  }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return edits.map((e) => ({ old: str(e.arguments.old_string), put: str(e.arguments.new_string) }));
}

async function run(model: string, { file, question, right }: Case): Promise<{ good: boolean; verdict: string }> {
  const p = await newChat(model);
  try {
    const edits = await editsOf(p, file, question);
    // one after the other, as the extension runs them
    let after = file;
    let once = 0;
    for (const { old, put } of edits) {
      const parts = old ? after.split(old) : [];
      if (parts.length !== 2) continue;
      once++;
      after = parts.join(put);
    }
    const good = once === edits.length && right(after);
    const longest = Math.max(...edits.map(({ old }) => old.split("\n").length));
    const numbers = edits.some(({ old }) => /^\s*\d+\t/m.test(old));
    return { good, verdict: `calls=${edits.length} once=${once} right=${right(after)} longest=${longest} lines numbers=${numbers} old=${JSON.stringify(edits[0].old).slice(0, 90)}` };
  } finally {
    await p.close();
  }
}

for (const model of models) {
  for (const name of cases) {
    let ok = 0;
    for (let i = 0; i < runs; i++) {
      const { good, verdict } = await run(model, CASES[name]).catch((e: unknown) => ({ good: false, verdict: `ERR ${String(e).slice(0, 260)}` }));
      if (good) ok++;
      console.log(`${model} ${name} | ${good ? "OK " : "BAD"} ${verdict}`);
    }
    console.log(`== ${model} ${name}: ${ok}/${runs}`);
  }
}
await close();
