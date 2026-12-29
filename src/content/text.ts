// The text of a reply for a program that asked (programs.ts): what the page shows, written as markdown, which is
// what the AI wrote and what the program's AI reads. Pages draw it with the same few elements of HTML, whatever
// the site.

import { codeText, isButtonish, isOurs, NO_TEXT, shadowOf } from "./page.ts";

const BLOCKS = new Set(["address", "article", "aside", "blockquote", "dd", "details", "div", "dl", "dt", "figure", "footer", "header", "hr", "li", "main", "ol", "p", "pre", "section", "summary", "table", "ul"]);

/** Not shown to the reader, or not part of the text: the page's code, buttons, what is kept for screen readers. */
function skipped(el: Element): boolean {
  if (isOurs(el) || NO_TEXT.has(el.localName) || el.localName === "svg" || isButtonish(el) || el.getAttribute("aria-hidden") === "true") return true;
  const s = getComputedStyle(el);
  if (s.display === "none" || s.visibility === "hidden") return true;
  // the usual way to keep a text for screen readers only: a box of a pixel that cuts off the rest
  return s.position === "absolute" && el.clientWidth <= 1 && el.clientHeight <= 1 && s.overflow === "hidden";
}

const indented = (s: string, first: string, rest: string) =>
  s
    .split("\n")
    .map((l, i) => (i === 0 ? first + l : l && rest + l))
    .join("\n");

/** Code between fences longer than any run of backticks in it. */
function fenced(code: string, language: string): string {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${code.replace(/\n$/, "")}\n${fence}`;
}

const languageOf = (pre: Element) => ([pre, pre.querySelector("code")].map((e) => e?.getAttribute("class")?.match(/(?:^|\s)lang(?:uage)?-([\w+#.-]+)/)?.[1]).find(Boolean) ?? "");

function row(tr: Element): string {
  const cells = [...tr.children].filter((c) => c.localName === "td" || c.localName === "th");
  return `| ${cells.map((c) => inside(c).trim().replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`;
}

function table(el: Element): string {
  const rows = [...el.querySelectorAll("tr")].filter((tr) => tr.closest("table") === el);
  if (!rows.length) return inside(el);
  const [head, ...rest] = rows.map(row);
  return [head, `|${" --- |".repeat(rows[0].children.length)}`, ...rest].join("\n");
}

/** One element as text: blocks stand between blank lines, which inside() makes one. */
function element(el: Element): string {
  if (skipped(el)) return "";
  // a formula: the page draws it in pieces, and keeps what the AI wrote beside
  const math = el.getAttribute("data-math");
  if (math) return el.localName === "div" ? `\n\n$$${math}$$\n\n` : `$${math}$`;
  const name = el.localName;
  if (name === "br") return "\n";
  if (name === "hr") return "\n\n---\n\n";
  if (name === "pre") return `\n\n${fenced(codeText(el), languageOf(el))}\n\n`;
  if (name === "code") {
    const code = codeText(el);
    return code.includes("\n") ? `\n\n${fenced(code, languageOf(el))}\n\n` : code && `\`${code}\``;
  }
  if (name === "table") return `\n\n${table(el)}\n\n`;
  if (name === "img") return el.getAttribute("alt") ? `[image: ${el.getAttribute("alt")}]` : "";
  if (name === "ul" || name === "ol") {
    let n = Number(el.getAttribute("start") ?? 1) || 1;
    const items = [...el.children].filter((c) => !skipped(c)).map((c) => {
      const mark = name === "ol" ? `${n++}. ` : "- ";
      return c.localName === "li" ? indented(tidy(inside(c)).replace(/\n\n(?=\s*(?:- |\d+\. ))/g, "\n"), mark, " ".repeat(mark.length)) : tidy(inside(c));
    });
    return `\n\n${items.join("\n")}\n\n`;
  }
  const text = inside(el);
  const heading = name.match(/^h([1-6])$/);
  if (heading) return text.trim() && `\n\n${"#".repeat(Number(heading[1]))} ${text.trim()}\n\n`;
  if (name === "blockquote") return `\n\n${indented(tidy(text), "> ", "> ")}\n\n`;
  if ((name === "strong" || name === "b") && text.trim()) return `**${text.trim()}**${/\s$/.test(text) ? " " : ""}`;
  if (name === "a") {
    const href = el.getAttribute("href") ?? "";
    return /^https?:/.test(href) && text.trim() && text.trim() !== href ? `[${text.trim()}](${href})` : text;
  }
  return BLOCKS.has(name) ? `\n\n${text}\n\n` : text;
}

function inside(el: Element): string {
  const pre = getComputedStyle(el).whiteSpace.startsWith("pre");
  let out = "";
  const add = (nodes: Iterable<Node>) => {
    for (const n of nodes) {
      if (n instanceof Text) out += pre ? n.data : n.data.replace(/[ \t\r\n]+/g, " ");
      else if (n instanceof Element) out += element(n);
    }
  };
  const sr = shadowOf(el);
  if (sr) add(sr.childNodes);
  add(el.childNodes);
  return out;
}

/** At most one blank line in a row, no spaces around line breaks but the indentation of lists and code. */
function tidy(s: string): string {
  let code = "";
  const lines: string[] = [];
  for (const line of s.split("\n")) {
    const fence = line.match(/^\s*(`{3,})/)?.[1] ?? "";
    if (code) {
      lines.push(line);
      if (fence.length >= code.length && line.trim() === fence) code = "";
      continue;
    }
    if (fence) code = fence;
    const l = line.trimEnd();
    if (l || (lines.length && lines.at(-1) !== "")) lines.push(l.replace(/^ (?=\S)/, ""));
  }
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}

export const textOf = (el: Element): string => tidy(inside(el));
