// A message of the extension cut into prose and code, for an input box that keeps a document and not a text
// (content/prosemirror.ts). Such a box writes its document as markdown when the message goes out, with a backslash
// before each sign of prose that markdown would read (_ * ~ ` [ ] \, a - or # at the start of a line): a file name,
// a path or a script that went in as prose reaches the AI changed. Only code goes out as it is.

import { instructionsEndLine, MARK } from "./protocol.ts";

/** A part of a message: code goes in as a code block of the box (its fence is the box's), text as paragraphs. */
export type Block = { code: string; language: string } | { text: string };

/**
 * The blocks of `message`, in order: each fenced code block (a result is one) is code without its fence, and so are
 * the instructions and the list of the tools as a whole, which are full of those signs. A fence that is never closed
 * is text.
 */
export function blocksOf(message: string): Block[] {
  const lines = message.split("\n");
  const blocks: Block[] = [];
  let prose: string[] = [];
  const code = (from: number, to: number, language: string): void => {
    const text = prose.join("\n").replace(/^(?:[ \t]*\n)+|\s+$/g, "");
    if (text.trim()) blocks.push({ text });
    prose = [];
    if (to > from) blocks.push({ code: lines.slice(from, to).join("\n"), language });
  };
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(MARK.instructions) || lines[i].startsWith(MARK.toolsUpdate)) {
      const end = instructionsEndLine(lines, i);
      if (end > 0) {
        code(i, end + 1, "text");
        i = end;
        continue;
      }
    }
    const open = /^(`{3,})([^`]*)$/.exec(lines[i]);
    const end = open ? lines.findIndex((l, j) => j > i && /^`{3,}\s*$/.test(l) && l.trimEnd().length >= open[1].length) : -1;
    if (!open || end < 0) prose.push(lines[i]);
    else {
      code(i + 1, end, open[2].trim());
      i = end;
    }
  }
  code(0, 0, "");
  return blocks;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escaped = (s: string) => s.replace(/[&<>"]/g, (c) => ESCAPES[c]);

/** The blocks as HTML to paste: a <pre> for code, a <p> for each paragraph, its line breaks kept. */
export function blocksHtml(blocks: Block[]): string {
  return blocks
    .map((b) =>
      "code" in b
        ? // data-params: where the box's schema (prosemirror-markdown's) has the language of a code block
          `<pre data-params="${escaped(b.language)}"><code>${escaped(b.code)}</code></pre>`
        : b.text
            .split(/\n(?:[ \t]*\n)+/)
            .map((p) => `<p>${escaped(p).replace(/\n/g, "<br>")}</p>`)
            .join(""),
    )
    .join("");
}
