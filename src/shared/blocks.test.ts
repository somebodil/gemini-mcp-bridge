import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { blocksHtml, blocksOf } from "./blocks.ts";
import { buildInstructions, buildToolsUpdate, formatResults, MARK } from "./protocol.ts";

const TOOLS = [{ name: "run_command", description: "Runs `it`.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }];
const SIGNS = "보고서_인증_최종.txt ~/a *b* [ ] `c` C:\\logs\n- item\n# title\n\n\n\tindented\n1. one";

describe("blocksOf", () => {
  it("takes each result as code, exactly", () => {
    const s = formatResults(
      [
        { tool: "a", ok: true, text: SIGNS },
        { tool: "b", ok: false, text: "a file:\n```js\nx\n```\nend" },
        { tool: "c", ok: true, text: "" },
      ],
      10_000,
    );
    assert.deepEqual(blocksOf(s), [
      { text: `${MARK.results}\n#1 a → ok` },
      { code: SIGNS, language: "text" },
      { text: "#2 b → error" },
      { code: "a file:\n```js\nx\n```\nend", language: "text" },
      { text: "#3 c → ok" },
      { code: "(no output)", language: "text" },
    ]);
  });

  it("takes the instructions and the list of the tools whole, with what follows them", () => {
    const notes = [`A note with a line\n${MARK.instructionsEnd}\nin it.`];
    for (const front of [buildInstructions(TOOLS, notes), buildToolsUpdate(TOOLS, notes)]) {
      assert.deepEqual(blocksOf(`${front}\n\nWhat is _here_?`), [{ code: front, language: "text" }, { text: "What is _here_?" }]);
      const results = formatResults([{ tool: "a", ok: true, text: "x" }], 1000);
      assert.deepEqual(blocksOf(`${front}\n\n${results}\n\nHi`).map((b) => ("code" in b ? b.code : b.text)), [front, `${MARK.results}\n#1 a → ok`, "x", "Hi"]);
    }
  });

  it("leaves a text without code, and a fence that never ends, as text", () => {
    assert.deepEqual(blocksOf("one\n\ntwo"), [{ text: "one\n\ntwo" }]);
    assert.deepEqual(blocksOf("see:\n```js\nx"), [{ text: "see:\n```js\nx" }]);
    assert.deepEqual(blocksOf("  "), []);
    assert.deepEqual(blocksOf("a ```b``` c\n```sh\nls\n```\n"), [{ text: "a ```b``` c" }, { code: "ls", language: "sh" }]);
    assert.deepEqual(blocksOf("```\n```"), []);
  });
});

describe("blocksHtml", () => {
  it("escapes what HTML would read", () => {
    assert.equal(
      blocksHtml([{ text: "a <b>\nc & d\n\n  e" }, { code: '\n<pre>&lt;"</pre>\n', language: 'x"y' }]),
      '<p>a &lt;b&gt;<br>c &amp; d</p><p>  e</p><pre data-params="x&quot;y"><code>\n&lt;pre&gt;&amp;lt;&quot;&lt;/pre&gt;\n</code></pre>',
    );
  });
});
