// mock-enterprise.html served at Gemini Enterprise's address, with a real ProseMirror as its input box
// (real-prosemirror.ts), and what it sends read as the AI reads it.

import { build } from "esbuild";
import MarkdownIt from "markdown-it";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "playwright";

export const SITE = "https://vertexaisearch.cloud.google.com";
export const HOME = "/home/cid/8f3e2d1a";

export async function serveEnterprise(context: BrowserContext): Promise<void> {
  const page = readFileSync(join(import.meta.dirname, "mock-enterprise.html"), "utf8");
  const out = await build({ entryPoints: [join(import.meta.dirname, "real-prosemirror.ts")], bundle: true, write: false, format: "iife", target: "chrome120", logLevel: "warning" });
  await context.route(`${SITE}/**`, (route) =>
    route.fulfill(route.request().url().endsWith(".js") ? { contentType: "text/javascript", body: out.outputFiles[0].text } : { contentType: "text/html; charset=utf-8", body: page }),
  );
}

/** A message that went out, in its parts: the code blocks, and the rest without markdown's signs. */
export function read(md: string): { codes: string[]; text: string } {
  const codes: string[] = [];
  const text: string[] = [];
  for (const t of new MarkdownIt("commonmark").parse(md, {})) {
    if (t.type === "fence") codes.push(t.content.replace(/\n$/, ""));
    else if (t.type === "inline") text.push((t.children ?? []).map((x) => (x.type === "softbreak" || x.type === "hardbreak" ? "\n" : x.content)).join(""));
  }
  return { codes, text: text.join("\n") };
}
