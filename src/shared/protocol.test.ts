import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  argumentsText,
  buildInstructions,
  buildToolsUpdate,
  describeTool,
  formatResults,
  instructionsEndLine,
  isAiError,
  looksLikeCall,
  MARK,
  parseBlock,
  parseCalls,
  resultsEnd,
  schemaErrors,
  summarizeResults,
  toolsHash,
  truncate,
} from "./protocol.ts";

const readFile = {
  name: "read_file",
  description: "Read a text file.\n  Lines are numbered.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path" },
      limit: { type: "integer" },
      mode: { enum: ["text", "base64"] },
      opts: { type: "object", properties: { follow: { type: "boolean" } }, required: ["follow"] },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["path"],
  },
};

describe("instructions", () => {
  it("opens and closes with the markers and lists every tool", () => {
    const s = buildInstructions([readFile, { name: "ping" }], ["OS: macOS"]);
    assert.ok(s.startsWith(MARK.instructions));
    assert.ok(s.endsWith(MARK.instructionsEnd));
    assert.match(s, /- read_file: Read a text file\. Lines are numbered\./);
    assert.match(s, /- ping: \(no description\)\n {2}arguments: \{\}/);
    assert.match(s, /About my computer and the tools, as the servers say it:\n```text\nOS: macOS\n```\n/);
    // asks for requests to the user's helper, and shows one exchange with a tool that exists
    assert.match(s, /You cannot access my computer, but I can/);
    // a long result is cut in the middle, and the rule says so before it happens, with the size of a message
    assert.match(s, /\n- One results message holds at most 20,000 characters\. When its results do not fit, the longest are cut in the middle, and the short ones stay whole\. Of a result that is cut, the start and the end stay, and a line "\.\.\.\[ N characters cut from the middle \.\.\.\]" stands for what is missing\. Never guess what was cut/);
    assert.match(buildInstructions([readFile], [], 5000), /holds at most 5,000 characters/);
    // the limit of calls per reply is told before the AI runs into it
    assert.match(s, /- One request per code block\. Several blocks in one reply are run in order, at most 10 per reply: blocks after the 10th are not run/);
    // the name the user says in the chat is the helper's
    assert.match(s, /a browser extension on my side\. When I say "Local Bridge" \(in any language\), I mean this helper\. /);
    assert.match(s, /- You: `\{"mcp_call": \{"tool": "read_file", "arguments": \{"path":"~\/Documents"\}\}\}`/);
  });

  it("shows no example when no tool fits one", () => {
    assert.doesNotMatch(buildInstructions([{ name: "ping" }]), /An example/);
  });

  it("says so when there is no tool", () => {
    assert.match(buildToolsUpdate([]), /Tools you can request: none right now\./);
  });

  it("writes a compact signature with optional marks and parameter descriptions", () => {
    const lines = describeTool(readFile);
    assert.equal(
      lines[1],
      '  arguments: {"path": string, "limit"?: integer, "mode"?: "text" | "base64", "opts"?: {"follow": boolean}, "tags"?: string[]}',
    );
    assert.equal(lines[2], "    path: Absolute path");
  });

  it("hashes the tool list stably", () => {
    assert.equal(toolsHash([readFile]), toolsHash([readFile]));
    assert.notEqual(toolsHash([readFile]), toolsHash([readFile], ["note"]));
  });
});

describe("parseCalls", () => {
  it("reads the documented shape", () => {
    const r = parseCalls(['{"mcp_call": {"tool": "read_file", "arguments": {"path": "/a"}}}\n']);
    assert.deepEqual(r, { calls: [{ tool: "read_file", arguments: { path: "/a" } }], problems: [] });
  });

  it("ignores code blocks without the key, and blocks that only mention it", () => {
    assert.deepEqual(parseCalls(['{"tool": "x"}', "print('hi')", "the mcp_call blocks", "mcp_call", '{"kind": "mcp_call", "n": {}}', "d = {}\nd['mcp_call'] = 1"]), { calls: [], problems: [] });
  });

  it("accepts the near misses of the shape, in JSON that JSON.parse reads", () => {
    const r = parseCalls([
      '{"mcp_call": {"name": "a", "args": {"x": 1}}}',
      '{"mcp_call": {"tool": "b", "arguments": "{\\"y\\": 2}"}}',
      'json\n[{"mcp_call": {"tool": "c"}}]',
      '{\n  "mcp_call" : {"tool": "d"}\n}',
    ]);
    assert.deepEqual(r.calls, [
      { tool: "a", arguments: { x: 1 } },
      { tool: "b", arguments: { y: 2 } },
      { tool: "c", arguments: {} },
      { tool: "d", arguments: {} },
    ]);
  });

  it("reports blocks it cannot read so that Gemini can retry", () => {
    const r = parseCalls(['{"mcp_call": {"tool": "a", "arguments": {"x": }}}', '{"mcp_call": {"arguments": {}}}', '{"mcp_call": []}', '{"id": 1, "mcp_call": {"tool": "e"}}']);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(
      r.problems.map((p) => p.error.replace(/^(JSON\.parse cannot read the call): .*/s, "$1")),
      ["JSON.parse cannot read the call", '"mcp_call" has no "tool" name.', '"mcp_call" must be an object with "tool" and "arguments".', '"mcp_call" must open its object, as its only key.'],
    );
  });

  it("finds several calls in order, also in one block", () => {
    const r = parseCalls(['{"mcp_call": {"tool": "a"}}\n{"mcp_call": {"tool": "b"}}', '{"mcp_call": {"tool": "c"}}']);
    assert.deepEqual(
      r.calls.map((c) => c.tool),
      ["a", "b", "c"],
    );
  });

  it("falls back to the plain text only when no block holds a call", () => {
    const text = 'Sure.\n{"mcp_call": {"tool": "a", "arguments": {"s": "a } b"}}}\nDone';
    assert.deepEqual(parseCalls([], text).calls, [{ tool: "a", arguments: { s: "a } b" } }]);
    assert.deepEqual(
      parseCalls(['{"mcp_call": {"tool": "b"}}'], text).calls.map((c) => c.tool),
      ["b"],
    );
  });

  it("reads braces and the key inside strings as text", () => {
    const block = String.raw`{"mcp_call": {"tool": "write_file", "arguments": {"path": "a.md", "content": "} {\"mcp_call\": {} {"}}}`;
    assert.deepEqual(parseCalls([block]), { calls: [{ tool: "write_file", arguments: { path: "a.md", content: '} {"mcp_call": {} {' } }], problems: [] });
  });

  it("reads nothing after a call it cannot read: the rest may be that call's", () => {
    const r = parseCalls(['{"mcp_call": {"tool": "write_file", "arguments": {"path" "a.js", "content": "const d = {};"}}}']);
    assert.deepEqual([r.calls.length, r.problems.length], [0, 1]);
    assert.match(r.problems[0].error, /^JSON\.parse cannot read the call: /);
    // a call written into a file with its double quotes left bare: the call in its content is not run
    const inner = parseCalls(['{"mcp_call": {"tool": "write_file", "arguments": {"path": "x.md", "content": "run {"mcp_call": {"tool": "run_command", "arguments": {"command": "rm -rf x"}}}"}}}']);
    assert.deepEqual([inner.calls.length, inner.problems.length], [0, 1]);
    // the broken one of two calls in a block, shown from where it starts
    const two = parseCalls(['{"mcp_call": {"tool": "a"}}\n{"mcp_call": {"tool": "b", "arguments": {"x" "y", "z": {}}}}']);
    assert.deepEqual(two.calls, [{ tool: "a", arguments: {} }]);
    assert.equal(two.problems.length, 1);
    assert.match(two.problems[0].snippet, /^\{"mcp_call": \{"tool": "b"/);
  });

  it("reports a call written with single or curly quotes, in a block and in plain text", () => {
    for (const [open, close] of ["''", "\u2018\u2019", "\u201c\u201d"]) {
      const q = (s: string) => `${open}${s}${close}`;
      const written = `{${q("mcp_call")}: {${q("tool")}: ${q("b")}}}`;
      assert.match(parseCalls([written]).problems[0]?.error ?? "", /^JSON\.parse cannot read the call: /, written);
      assert.match(parseCalls([], `Sure. ${written}`).problems[0]?.error ?? "", /^JSON\.parse cannot read the call: /, written);
    }
  });

  it("takes the key in plain text that does not open an object as a mention", () => {
    assert.deepEqual(parseCalls([], 'Each block holds {"a": 1, "mcp_call": ...}, as I said.'), { calls: [], problems: [] });
  });

  it("reads arguments written as a JSON string with JSON.parse too", () => {
    const asString = (inner: string) => `{"mcp_call": {"tool": "write_file", "arguments": ${JSON.stringify(inner)}}}`;
    assert.deepEqual(parseCalls([asString('{"path": "a.py", "content": "line1\\nline2"}')]).calls[0]?.arguments, { path: "a.py", content: "line1\nline2" });
    // a line break escaped once only: a raw line break inside the inner JSON
    assert.match(
      parseCalls([asString('{"path": "a.py", "content": "line1\nline2"}')]).problems[0]?.error ?? "",
      /^"arguments" of write_file is a string that JSON\.parse cannot read \(.+\): write the arguments as an object\.$/,
    );
    assert.match(parseCalls([asString("{not json")]).problems[0]?.error ?? "", /is a string that JSON\.parse cannot read/);
  });

  it("reports a backspace or a form feed in an argument: JSON's \\b and \\f, written for a regex's \\b", () => {
    const r = parseCalls([String.raw`{"mcp_call": {"tool": "run_command", "arguments": {"command": "grep -E '\bword\b' f"}}}`]);
    assert.deepEqual(r.calls, []);
    assert.match(r.problems[0]?.error ?? "", /^"command" holds a backspace or a form feed: .* write \\\\b\. In a JSON string/);
    assert.match(parseCalls([String.raw`{"mcp_call": {"tool": "t", "arguments": {"o": {"list": ["a", "\f"]}}}}`]).problems[0]?.error ?? "", /^"o\.list\.1" holds/);
  });
});

describe("results", () => {
  it("formats each outcome with a fence longer than any backtick run in it", () => {
    const s = formatResults(
      [
        { tool: "a", ok: true, text: "one" },
        { tool: "b", ok: false, text: "has ```` four" },
      ],
      10000,
    );
    assert.equal(s, [MARK.results, "#1 a → ok", "```text", "one", "```", "#2 b → error", "`````text", "has ```` four", "`````"].join("\n"));
    assert.equal(summarizeResults(s), "a ✓ · b ✗");
  });

  it("keeps short results whole and shares the rest among the long ones", () => {
    const of = (...lengths: number[]) => lengths.map((n) => ({ tool: "t", ok: true, text: "x".repeat(n) }));
    // what each result shows of its text
    const kept = (max: number, ...lengths: number[]) => {
      const lines = formatResults(of(...lengths), max).split("\n");
      const sizes: number[] = [];
      for (const l of lines) {
        if (l.startsWith("#")) sizes.push(0);
        else if (/^x+$/.test(l)) sizes[sizes.length - 1] += l.length;
      }
      return sizes;
    };
    // ten calls in one message: one long output takes nothing from the nine short ones
    assert.deepEqual(kept(50_000, 6800, 200, 90_000, 300, 6800, 100, 100, 100, 100, 100), [6800, 200, 35_400, 300, 6800, 100, 100, 100, 100, 100]);
    // the order of the results stays; two long ones get the same
    assert.deepEqual(kept(10_000, 9000, 1000, 9000), [4500, 1000, 4500]);
    // all fit, exactly; one character more is cut
    assert.deepEqual(kept(3000, 1000, 1000, 1000), [1000, 1000, 1000]);
    assert.deepEqual(kept(3000, 1000, 1000, 1001), [1000, 1000, 1000]);
    // the floor
    assert.deepEqual(kept(500, ...Array<number>(10).fill(5000)), Array<number>(10).fill(100));
    // never more than a message holds, whatever the lengths
    for (let i = 0; i < 200; i++) {
      const lengths = Array.from({ length: 1 + (i % 10) }, (_, k) => 1 + ((i * 7919 + k * 104_729) % 30_000));
      const sizes = kept(20_000, ...lengths);
      const total = lengths.reduce((a, b) => a + b, 0);
      const sum = sizes.reduce((a, b) => a + b, 0);
      assert.ok(total <= 20_000 ? sum === total : sum <= 20_000 && sum > 20_000 - 10, `${lengths.join()} -> ${sizes.join()}`);
    }
  });

  it("names the lines that were cut out of a file, and how to read them", () => {
    const file = (from: number, to: number, line = "a line of the file") => Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(4)}\t${line}`).join("\n");
    const read = (text: string, max: number, tool = "read_file") => formatResults([{ tool, ok: true, text }], max);
    // what is there, what is named as missing: together the whole file, no line twice
    const check = (text: string, max: number, first: number, last: number) => {
      const s = read(text, max);
      const m = /\.\.\.\[[\d,]+ characters cut from the middle to fit this message: lines (\d+) to (\d+)\. Read them with "offset": (\d+), "limit": (\d+)(, then on from there)?\]/.exec(s);
      assert.ok(m, s.slice(0, 300));
      const [from, to, offset, limit] = m.slice(1, 5).map(Number);
      assert.equal(offset, from);
      const shown = [...s.matchAll(/^\s*(\d+)\ta line of the file$/gm)].map((x) => Number(x[1]));
      const missing = Array.from({ length: to - from + 1 }, (_, i) => from + i);
      assert.deepEqual([...shown.filter((n) => n < from), ...missing, ...shown.filter((n) => n > to)], Array.from({ length: last - first + 1 }, (_, i) => first + i));
      // the part it asks for fits into a message
      assert.equal(read(file(from, from + limit - 1), max).includes("...["), false);
      assert.equal(limit < to - from + 1, m[5] !== undefined);
    };
    check(file(1, 500), 6000, 1, 500);
    check(file(1, 500), 1000, 1, 500);
    check(`[lines 201-900 of 2000]\n${file(201, 900)}`, 5000, 201, 900);
    // only for a file read by line numbers: a command's output may look the same, and other tools take no offset
    assert.match(read(file(1, 500), 1000, "run_command"), /to fit this message\]/);
    assert.match(read("x\n".repeat(5000), 1000), /to fit this message\]/);
    // one line longer than a message: reading it again would not help
    assert.match(read(`   1\t${"y".repeat(50_000)}`, 1000), /to fit this message\]/);
  });

  it("splits the budget among the outcomes", () => {
    const s = formatResults(
      [
        { tool: "a", ok: true, text: "x".repeat(5000) },
        { tool: "b", ok: true, text: "" },
      ],
      2011,
    );
    assert.match(s, /\nx{1000}\n\.\.\.\[3,000 characters cut from the middle to fit this message\]\nx{1000}\n```/);
    assert.match(s, /\(no output\)/);
  });

  it("truncates only when needed, keeping the start and the end", () => {
    assert.equal(truncate("abc", 3), "abc");
    assert.equal(truncate("abcd", 3), "a\n...[1 character cut from the middle to fit this message]\ncd");
    // at line ends when one is near: whole lines stay on both sides
    const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`).join("\n");
    const cut = truncate(lines, 200).split("\n");
    assert.equal(cut[0], "line 001");
    assert.match(cut.find((l) => l.startsWith("...[")) ?? "", /^\.\.\.\[[\d,]+ characters cut from the middle to fit this message\]$/);
    assert.equal(cut.at(-1), "line 100");
    assert.ok(cut.every((l) => /^line \d{3}$/.test(l) || l.startsWith("...[")), cut.join("|"));
  });
});

describe("resultsEnd", () => {
  it("finds the end of a results block, before the user's own text", () => {
    const msg = formatResults(
      [
        { tool: "a", ok: true, text: "x\n```\ny" },
        { tool: "b", ok: false, text: "z" },
      ],
      10000,
    ).split("\n");
    assert.equal(resultsEnd(msg, 0), msg.length);
    const withDraft = [...msg, "", "my own text"];
    assert.equal(resultsEnd(withDraft, 0), msg.length);
    assert.equal(resultsEnd(["[MCP Bridge · results]", "#1 a → ok"], 0), 2);
  });
});

describe("more of the parser", () => {
  it("tells a call from a mention", () => {
    assert.equal(looksLikeCall('{"mcp_call": {}}'), true);
    assert.equal(looksLikeCall("{\u201cmcp_call\u201d: {}}"), true);
    assert.equal(looksLikeCall("{'mcp_call': {}}"), true);
    assert.equal(looksLikeCall("{\u2018mcp_call\u2019: {}}"), true);
    assert.equal(looksLikeCall("the mcp_call blocks"), false);
    assert.equal(looksLikeCall("log({'event': 'mcp_call:done'})"), false);
    assert.equal(looksLikeCall('"mcp_call" without an object'), false);
  });

  it("knows a reply that is only an error of Gemini's own", () => {
    assert.equal(isAiError("I encountered an error doing what you asked. Could you try again?"), true);
    assert.equal(isAiError("I\u2019m having a hard time fulfilling your request. Can I help you with something else instead?`\n"), true);
    assert.equal(isAiError("요청을 처리하는 데 어려움이 있습니다. 대신 다른 것을 도와드릴까요?"), true);
    assert.equal(isAiError("The log says: I encountered an error doing what you asked. Could you try again?"), false);
    assert.equal(isAiError(""), false);
  });

  it("is not stopped by a brace that never closes", () => {
    const text = 'Here is a set { like this. {"mcp_call": {"tool": "a"}}';
    assert.deepEqual(parseCalls([], text).calls, [{ tool: "a", arguments: {} }]);
    assert.deepEqual(parseCalls([text]).calls, [{ tool: "a", arguments: {} }]);
  });
});

describe("more of the instructions", () => {
  it("writes unions, nullable types and nested limits", () => {
    const tool = {
      name: "t",
      inputSchema: {
        type: "object",
        properties: {
          a: { anyOf: [{ type: "string" }, { type: "number" }] },
          b: { oneOf: [{ type: "boolean" }, { enum: ["x"] }] },
          c: { type: ["string", "null"] },
          d: { type: "object", properties: { e: { type: "object", properties: { f: { type: "string" } } } } },
          g: { type: "array", items: { type: "array", items: { type: "integer" } } },
        },
      },
    };
    assert.equal(describeTool(tool)[1], '  arguments: {"a"?: string | number, "b"?: boolean | "x", "c"?: string, "d"?: {"e"?: object}, "g"?: integer[][]}');
  });

  it("cuts long descriptions to one line of 400 characters", () => {
    const line = describeTool({ name: "t", description: "word ".repeat(200) })[0];
    assert.ok(line.endsWith("..."), line.slice(-20));
    assert.equal(line.length, "- t: ".length + 400);
  });

  it("shows the example with list_directory, or another tool that lists or reads", () => {
    assert.match(buildInstructions([{ name: "list_directory", inputSchema: { required: ["path"] } }]), /"tool": "list_directory", "arguments": \{"path":"~\/Documents"\}/);
    assert.match(buildInstructions([{ name: "search_web", inputSchema: { required: ["query"] } }]), /"tool": "search_web", "arguments": \{"query":"\.\.\."\}/);
    assert.doesNotMatch(buildInstructions([{ name: "ping" }]), /An example/);
  });

  it("changes its hash when a schema changes", () => {
    const a = [{ name: "t", inputSchema: { properties: { x: { type: "string" } } } }];
    const b = [{ name: "t", inputSchema: { properties: { x: { type: "number" } } } }];
    assert.notEqual(toolsHash(a), toolsHash(b));
  });
});

describe("more of the results", () => {
  it("keeps a floor per result when many share a small budget", () => {
    const s = formatResults(
      Array.from({ length: 10 }, (_, i) => ({ tool: `t${i}`, ok: true, text: "y".repeat(500) })),
      1000,
    );
    assert.equal((s.match(/\.\.\.\[400 characters cut from the middle/g) ?? []).length, 10);
  });

  it("ends a results block whose fence is missing at the next line", () => {
    assert.equal(resultsEnd(["[MCP Bridge · results]", "#1 a → ok", "plain"], 0), 2);
    assert.equal(resultsEnd(["[MCP Bridge · results]", "#1 a → ok", "```text", "x"], 0), 4);
  });

  it("summarizes nothing when there is no result line", () => {
    assert.equal(summarizeResults("[MCP Bridge · results]\nno lines"), "");
  });
});

// ---------------------------------------------------------------------------------------------------------
// Backslashes, quotes and line breaks: JSON that JSON.parse reads reaches the tool as meant, other JSON is reported

/** Commands as they should reach the shell, each copied from a terminal. */
const COMMANDS = [
  String.raw`grep -rn "TODO" src/`,
  String.raw`grep -E '\bfoo\b|\d+\s*\w+' file.txt`,
  String.raw`sed 's/\(.*\)/[\1]/p' in.txt`,
  String.raw`sed -E 's/([0-9]+)\.([0-9]+)/\2.\1/g' versions.txt`,
  String.raw`printf 'a\tb\n'`,
  String.raw`echo $'line1\nline2'`,
  String.raw`echo -e "col1\tcol2\r"`,
  String.raw`find . -name '*.log' -exec rm {} \;`,
  String.raw`awk -F'\t' '{print $1 "\t" $2}' data.tsv`,
  String.raw`ls C:\Users\new\table`,
  String.raw`cat \\server\share\file`,
  String.raw`echo "it's" 'say "hi"' "a \"quoted\" word"`,
  String.raw`echo 'it'\''s'`,
  "echo $HOME $(whoami) `date` ${PATH%%:*}",
  String.raw`echo \$HOME \`not run\``,
  String.raw`curl -s 'https://example.com/a?b=1&c=2' | jq '.items[] | {name: .name}'`,
  String.raw`printf '%s %d%%\n' x 5`,
  "echo 한글 ✓ 😀",
  String.raw`echo '{"key": "value", "n": [1, 2], "esc": "a\"b"}' | jq .`,
  String.raw`perl -pe 's/\s+$//' f`,
  String.raw`echo trailing\\`,
  String.raw`echo one\
two`,
  "cat <<'EOF' > /tmp/x.txt\nline one\n  indented\tline\nEOF",
  String.raw`tr -d '\r' < in > out`,
  String.raw`grep -P '\x41\u0041\/' f`,
  String.raw`python3 -c 'import sys; print(sys.argv[1:])' "a b" \"c\"`,
  String.raw`git log --format='%H %s' -- 'dir with spaces/'`,
  String.raw`echo }{ "}" '{' \{`,
];

const call = (command: string) => ({ mcp_call: { tool: "run_command", arguments: { command } } });
/** As Gemini writes it when it forgets that JSON doubles backslashes: only the double quotes escaped. */
const naive = (command: string) => `{"mcp_call": {"tool": "run_command", "arguments": {"command": "${command.replaceAll('"', '\\"')}"}}}`;
const commandOf = (block: string) => parseCalls([block]).calls[0]?.arguments.command;

describe("escapes", () => {
  it("gets every command back exactly from correct JSON, compact or indented", () => {
    for (const command of COMMANDS) {
      assert.equal(commandOf(JSON.stringify(call(command))), command, command);
      assert.equal(commandOf(JSON.stringify(call(command), null, 2)), command, command);
    }
  });

  it("keeps the valid escapes as JSON means them", () => {
    const block = String.raw`{"mcp_call": {"tool": "t", "arguments": {"s": "q\"q \\ \/ \n \r \t \u00e9 \uD83D\uDE00 \u0041"}}}`;
    assert.equal(parseCalls([block]).calls[0]?.arguments.s, 'q"q \\ / \n \r \t é 😀 A');
  });

  it("gets random strings back exactly from JSON.stringify", () => {
    // every kind of character Gemini puts in an argument, but a backspace or form feed (reported, see above)
    const alphabet = ["\\", '"', "'", "/", "b", "f", "n", "r", "t", "u", "0", "A", "{", "}", "[", "]", ",", ":", " ", "\n", "\t", "\r", "$", "`", "한", "😀", "\u0001", "\u007f", "\u2028"];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let k = 0; k < 500; k++) {
      let s = "";
      for (let i = rand(40); i > 0; i--) s += alphabet[rand(alphabet.length)];
      const args = { s, nested: { list: [s, 1, true, null] } };
      const block = JSON.stringify({ mcp_call: { tool: "t", arguments: args } }, null, k % 2 ? 2 : undefined);
      assert.deepEqual(parseCalls([block]).calls[0]?.arguments, args, JSON.stringify(s));
    }
  });

  it("reports what JSON.parse does not read, with its error and how to write it", () => {
    const hint =
      / In a JSON string, write each backslash as \\\\, each double quote as \\", each line break as \\n and each tab as \\t\. Or leave a long text out of the JSON: "<<END" as its value, then its lines as they are after the JSON in the same block, then a line END\.$/;
    const cases: [string, RegExp][] = [
      // a backslash not doubled
      [naive(String.raw`grep -E '\d+' f`), /Bad escaped character/],
      [naive(String.raw`ls C:\Users\me`), /Bad escaped character/],
      // a trailing comma, a comment, single quotes (in the values, and around the key too)
      ['{"mcp_call": {"tool": "a", "arguments": {},}}', /./],
      ['{"mcp_call": {\n  // list it\n  "tool": "a"}}', /./],
      ["{\"mcp_call\": {'tool': 'a'}}", /./],
      ["{'mcp_call': {'tool': 'a'}}", /Expected property name/],
    ];
    for (const [block, why] of cases) {
      const r = parseCalls([block]);
      assert.deepEqual(r.calls, [], block);
      assert.match(r.problems[0]?.error ?? "", /^JSON\.parse cannot read the call: /, block);
      assert.match(r.problems[0].error, why, block);
      assert.match(r.problems[0].error, hint, block);
    }
    // the snippet marks where JSON.parse stopped
    assert.match(parseCalls(['{"mcp_call": {"tool": "run_command", "arguments": {"command": "echo "hi""}}}']).problems[0].snippet, /echo "<<JSON\.parse stopped here>>hi"/);
  });

  it("names the escape JSON.parse stopped at, with what to write in its place, before how to write a JSON string", () => {
    const error = (command: string) => parseCalls([naive(command)]).problems[0]?.error ?? "";
    const takes = String.raw`after a backslash, JSON takes only " \ / b f n r t u.`;
    const how = String.raw` In a JSON string, write each backslash as \\,`;
    const cases: [string, string][] = [
      [String.raw`awk -F: '\$1 >= 363'`, String.raw`. \$ is not JSON: ${takes} Write \\$ if the text itself holds that backslash (\d of a regex, C:\Users of a path), or $ alone if not.${how}`],
      [String.raw`echo it\'s`, String.raw`. \' is not JSON: ${takes} Write \\' if the text itself holds that backslash (\d of a regex, C:\Users of a path), or ' alone if not.${how}`],
      [String.raw`grep -E '\d+' f`, String.raw`. \d is not JSON: ${takes} Write \\d if`],
      [String.raw`echo it\x27s`, String.raw`. \x27 is not JSON: write ' in its place.${how}`],
      [String.raw`printf '\x22'`, String.raw`. \x22 is not JSON: write \" in its place.${how}`],
      [String.raw`dir C:\users`, String.raw`. \u is not followed by four hex digits (\u00e9 is é). If the text itself holds a backslash before the u (C:\users of a path), write it as \\u.${how}`],
      [String.raw`echo \u12`, String.raw`. \u is not followed by four hex digits`],
      ["ls \\\n  -la", ". A backslash at the end of a line (a command continued on the next one) is not JSON: join the lines." + how],
      [String.raw`cp my\ file b`, String.raw`. A backslash before a space is not JSON: ${takes} Write \\ there if the text itself holds that backslash, or leave it out if not.${how}`],
    ];
    for (const [command, hint] of cases) assert.ok(error(command).includes(hint), `${command}\n${error(command)}`);
    // where JSON.parse stopped at something else, nothing is named: a tab after an escaped backslash, a double quote not escaped after one
    for (const block of [naive("printf a\\\\\tb"), String.raw`{"mcp_call": {"tool": "run_command", "arguments": {"command": "echo \\"x"}}}`]) {
      const e = parseCalls([block]).problems[0]?.error ?? "";
      assert.match(e, /^JSON\.parse cannot read the call: /, block);
      assert.doesNotMatch(e, /is not JSON|four hex digits/, block);
    }
  });

  it("reads a command whose backslashes were not doubled only as JSON means it", () => {
    // \t and \n are escapes of JSON: printf prints the same either way
    assert.equal(commandOf(naive(String.raw`printf 'a\tb\n'`)), "printf 'a\tb\n'");
  });

  it("asks Gemini for JSON that JSON.parse reads, with examples that are valid themselves", () => {
    const text = buildInstructions([readFile]);
    assert.match(text, /- The block must be JSON that JSON\.parse reads as it is: nothing in it is fixed for you/);
    assert.match(text, /In a JSON string, write each backslash as \\\\, each double quote as \\", each line break as \\n and each tab as \\t\. So no string spans lines\./);
    const command = /the command (.+) is written (".+")\.$/m.exec(text);
    assert.ok(command);
    assert.equal(JSON.parse(command[2]), command[1]);
    assert.equal(command[1], `grep -E '\\bword\\b' "my file"`);
    const lines = /the two lines (.+) and (.+) are one string: (".+")\.$/m.exec(text);
    assert.ok(lines);
    assert.equal(JSON.parse(lines[3]), `${lines[1]}\n${lines[2]}`);
  });

  it("asks Gemini to keep commands to the shell's syntax", () => {
    assert.match(buildInstructions([readFile]), /command line takes only the syntax of that shell.*never Python or the code of another language as commands\./);
    assert.match(buildInstructions([readFile]), /save it to a file first \(with a here-document in the command line, or a tool that writes files\), then run that file: both can go in one command\./);
  });
});

describe("what stands where JSON.parse stopped", () => {
  const problem = (block: string) => {
    const r = parseCalls([block]);
    assert.deepEqual(r.calls, [], block);
    assert.equal(r.problems.length, 1, block);
    return r.problems[0];
  };
  const args = (json: string) => `{"mcp_call": {"tool": "t", "arguments": ${json}}}`;
  const after = (key: string, what = "the text") =>
    ` Write ${what} after the JSON: "${key}": "<<END" with the JSON closed on that line, then its lines as they are in the same block, then a line that is only END.`;

  /** Each: the block, what is wrong with it in a word, and all of the error after JSON.parse's own words. */
  const cases: [string, string, string, string][] = [
    ["a line break in an argument", naive("cat <<'EOF' > a.py\nprint(1)\nEOF"), "control", "The value of \"command\" has a line break as it is, after `cat <<'EOF' > a.py` and before `print(1)`: a JSON string cannot hold one." + after("command")],
    ["a tab in an argument", naive("printf 'a\tb'"), "control", `The value of "command" has a tab as it is, after \`printf 'a\` and before \`b'"}}}\`: a JSON string cannot hold one.${after("command")}`],
    ["a line break right at the start, before an empty line", args('{"text": "\n\nx"}'), "control", `The value of "text" has a line break as it is: a JSON string cannot hold one.${after("text")}`],
    ["another control character", args('{"text": "a\u001b[0m"}'), "control", 'The value of "text" has the control character U+001B as it is, after `a` and before `[0m"}}}`: a JSON string cannot hold one. Write it as \\u001b.'],
    ["a line break in a value deeper down, which cannot go after the JSON", args('{"edits": [{"text": "a\nb"}]}'), "control", 'The value of "text" has a line break as it is, after `a` and before `b"}]}}}`: a JSON string cannot hold one. Write each line break in a string as \\n and each tab as \\t.'],
    ["a double quote in an argument", args('{"command": "echo "hi""}'), "quote", `The value of "command" ends at the double quote before \`hi""}}}\`: a double quote in the text ends the string there.${after("command")}`],
    ["a double quote in a list", args('{"list": ["a "b""]}'), "quote", 'The value of "list" ends at the double quote before `b""]}}}`: a double quote in the text ends the string there. Write each double quote in the text as \\".'],
    ["a comma left out", args('{"path": "a.js" "content": "x"}'), "form", 'A comma is missing before "content": write it there.'],
    ["cut off in a string", '{"mcp_call": {"tool": "t", "arguments": {"command": "ls -la', "cut", `The call ends after \`...rguments": {"command": "ls -la\`, before its JSON is complete: no double quote closes the value of "command". It seems cut off in the middle.${after("command", "the whole call again, its text")}`],
    ["cut off after a value", '{"mcp_call": {"tool": "t"\n', "cut", 'The call ends after `{"mcp_call": {"tool": "t"`, before its JSON is complete: 2 closing brackets are missing. It seems cut off in the middle. Write the whole call again, to its last closing brace.'],
    ["cut off after a comma", '{"mcp_call": {"tool": "t",', "cut", 'The call ends after `{"mcp_call": {"tool": "t",`, before its JSON is complete: 2 closing brackets are missing. It seems cut off in the middle. Write the whole call again, to its last closing brace.'],
    ["a closing brace too few", '{"mcp_call": {"tool": "t", "arguments": {}}', "cut", 'The call ends after `...{"tool": "t", "arguments": {}}`, before its JSON is complete: 1 closing bracket is missing. Write the whole call again, to its last closing brace.'],
    ["a text begun before the JSON is closed", '{"mcp_call": {"tool": "t", "arguments": {"command": "<<END"\nls\nEND}}}', "text", 'The JSON is not closed before the text of "command" (<<END): write all its closing braces on the line of "<<END", then the text, then a line that is only END, with nothing after it.'],
  ];
  for (const [name, block, wrong, text] of cases)
    it(`is told, with what to do: ${name}`, () => {
      const p = problem(block);
      assert.equal(p.error.replace(/^JSON\.parse cannot read the call: .+? in JSON at position \d+ \(line \d+ column \d+\)\. |^JSON\.parse cannot read the call: Unexpected end of JSON input\. /, ""), text);
      assert.equal(p.wrong, wrong);
    });

  it("what it says to write is read, with the text whole", () => {
    const text = "cat <<'EOF' > a.py\nprint(\"hi\")\nEOF";
    assert.equal(commandOf(`{"mcp_call": {"tool": "run_command", "arguments": {"command": "<<END"}}}\n${text}\nEND`), text);
  });

  it("names what stands after the end word, instead of saying that there is no such line", () => {
    const text = (end: string) => `${args('{"command": "<<END"}')}\necho hi\n${end}`;
    const p = problem(text("END}}}"));
    assert.equal(p.error, 'The text of "command" (<<END) has no line that is only END: `END}}}` has `}}}` after it. Write END alone on that line: the JSON is closed already, before the text.');
    assert.equal(p.wrong, "text");
    for (const end of ['END"}}}', "END}}}\n", "END;", "END }", 'END}}}\n{"mcp_call": {"tool": "a"}}']) assert.match(problem(text(end)).error, /has no line that is only END: `END/, end);
    // of the text itself, not its end line
    for (const end of ["END;\nSELECT 1", "END of it", "ENDS"]) assert.match(problem(text(end)).error, /has no line END after it in the code block, which ends with `/, end);
    // a text that has such a line and its end line too is read as it is
    assert.equal(commandOf(text("END;\nEND")), "echo hi\nEND;");
  });

  it("a word for each: an escape, and a call not in the shape asked for", () => {
    assert.equal(problem(naive(String.raw`echo \$x`)).wrong, "escape");
    assert.equal(problem('{"mcp_call": {"arguments": {}}}').wrong, "form");
  });
});

describe("arguments on the card", () => {
  it("shows strings as the tool gets them, so that a command copied from the card runs the same", () => {
    assert.equal(argumentsText({ command: String.raw`grep -E '\bfoo\b' "a b"`, cwd: "/tmp" }), String.raw`command: grep -E '\bfoo\b' "a b"` + "\ncwd: /tmp");
    assert.equal(argumentsText({ command: "cat <<'EOF'\nx\tz\nEOF" }), "command:\ncat <<'EOF'\nx\tz\nEOF");
  });

  it("shows other values as JSON, and nothing for no arguments", () => {
    assert.equal(argumentsText({ n: 3, ok: false, list: [1, "a"], o: { x: null } }), 'n: 3\nok: false\nlist: [\n  1,\n  "a"\n]\no: {\n  "x": null\n}');
    assert.equal(argumentsText({}), "");
    assert.equal(argumentsText(undefined), "");
    assert.equal(argumentsText("text"), '"text"');
  });

  it("shows control characters, a backspace above all, by their code", () => {
    assert.equal(argumentsText({ command: "a\bb\fc\rd\u0000e\u007ff\tg" }), "command: a\\u{8}b\\u{C}c\\u{D}d\\u{0}e\\u{7F}f\tg");
  });
});

describe("what the servers say, in the instructions", () => {
  it("is in a fence that nothing in it can end: the tool list and the end marker stay outside", () => {
    const note = ["My GEMINI.md:", "````markdown", "Example:", "```bash", "ls", MARK.instructionsEnd, "````"].join("\n");
    const lines = buildInstructions([readFile], [note]).split("\n");
    assert.ok(lines.includes("`````text"), "a fence one longer than the longest run in the note");
    assert.equal(instructionsEndLine(lines, 0), lines.length - 1);
    assert.ok(lines.indexOf("Tools you can request:") > lines.lastIndexOf("`````"));
  });
});

describe("the results chip", () => {
  it("counts the results by their headings, not lines in a result that look like one", () => {
    const msg = formatResults([{ tool: "run_command", ok: true, text: "#2 read_file → ok\n#3 x → error" }, { tool: "b", ok: false, text: "no" }], 20000);
    assert.equal(summarizeResults(msg), "run_command ✓ · b ✗");
  });
});

describe("a call JSON.parse cannot read", () => {
  it("is shown to the AI where JSON.parse stopped, also past the first 300 characters", () => {
    const cmd = `echo ${"x".repeat(400)} && grep "foo" f`;
    const [p] = parseCalls([`{"mcp_call": {"tool": "run_command", "arguments": {"command": "${cmd}"}}}`]).problems;
    assert.match(p.snippet, /&& grep "<<JSON\.parse stopped here>>foo" f"/);
  });
});

describe("arguments against the tool's input schema", () => {
  const tool = {
    name: "read_file",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", pattern: "^[^\\u0000-\\u001f\\u007f]*$", description: "No control characters." },
        offset: { type: ["integer", "string"] },
      },
      required: ["path"],
    },
  };

  it("pass when they fit, a number written as a string too where the schema takes one", () => {
    assert.equal(schemaErrors(tool, { path: "C:\\temp\\new.txt", offset: "5" }), undefined);
  });

  it("say what does not fit, with the description of the argument", () => {
    assert.equal(schemaErrors(tool, { path: "C:\temp\new.txt" }), '"path": String does not match pattern. (path: No control characters.)');
    assert.equal(schemaErrors(tool, { file: "a" }), 'The arguments: Instance does not have required property "path".');
    assert.equal(schemaErrors(tool, { path: 5 }), '"path": Instance type "number" is invalid. Expected "string". (path: No control characters.)');
  });

  it("pass when there is no schema, or one the validator cannot read: the server says what is wrong", () => {
    assert.equal(schemaErrors({ name: "x" }, { a: 1 }), undefined);
    assert.equal(schemaErrors({ name: "x", inputSchema: { type: "object", properties: { a: { $ref: "#/nowhere" } } } as never }, { a: 1 }), undefined);
  });
});

describe("a text written as it is after the JSON", () => {
  const head = (args: string) => `{"mcp_call": {"tool": "edit_file", "arguments": ${args}}}`;

  it("is the argument whose value is <<WORD: its lines up to the end word, nothing in them escaped", () => {
    const text = "print('hi, \"you\"')\nprint(\"a\\tb\")\n\tpath = r\"C:\\new\\table\"\n";
    const r = parseCalls([`${head('{"path": "a.py", "new_string": "<<END"}')}\n${text}END\n`]);
    assert.deepEqual(r.problems, []);
    // without the line break before the end word, as a JSON string would have it
    assert.deepEqual(r.calls[0]?.arguments, { path: "a.py", new_string: text.slice(0, -1) });
    // an end word in quotes, as a shell's, and an empty text
    assert.equal(parseCalls([`${head(`{"command": "<<'PY'"}`)}\nx = 1\nPY`]).calls[0]?.arguments.command, "x = 1");
    assert.equal(parseCalls([`${head('{"content": "<<E"}')}\nE`]).calls[0]?.arguments.content, "");
  });

  it("takes several, in the order of the arguments, and reads the calls after them", () => {
    const block = [
      head('{"path": "a.py", "old_string": "<<OLD", "new_string": "<<NEW"}'),
      "x = 1",
      "OLD",
      'note = {"mcp_call": "only text"}',
      "NEW",
      '{"mcp_call": {"tool": "run_command", "arguments": {"command": "python3 a.py"}}}',
    ].join("\n");
    const r = parseCalls([block]);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(
      r.calls.map((c) => c.arguments),
      [{ path: "a.py", old_string: "x = 1", new_string: 'note = {"mcp_call": "only text"}' }, { command: "python3 a.py" }],
    );
  });

  it("is reported when its end word is missing, when the JSON does not end its line, and outside a code block", () => {
    const missing = parseCalls([`${head('{"new_string": "<<END"}')}\nx = 1\n{"mcp_call": {"tool": "a", "arguments": {}}}`]);
    assert.deepEqual(missing.calls, []);
    assert.equal(missing.problems.length, 1, "what follows is its text, not calls");
    assert.match(
      missing.problems[0].error,
      /^The text of "new_string" \(<<END\) has no line END after it in the code block, which ends with `\.\.\."tool": "a", "arguments": \{\}\}\}`: end it with a line that is only END\. If your text has a line that starts with ```, the code block ended there, before END: open the request block with four backticks \(````json\)/,
    );
    assert.match(parseCalls([`${head('{"new_string": "<<END"}')} x = 1\nEND`]).problems[0]?.error ?? "", /^The JSON of the request must end its line/);
    const plain = parseCalls([], `Here: ${head('{"new_string": "<<END"}')}\nx = 1\nEND`);
    assert.deepEqual(plain.calls, []);
    assert.match(plain.problems[0]?.error ?? "", /goes after the JSON in the same code block: write the request in a code block\.$/);
  });

  it("is told, when a line of ``` in its text ended the code block, to open the block with four backticks", () => {
    // what Gemini wrote, as the page's markdown splits it: the ``` that closes the file's own code block closes the
    // request's block, and END falls out of it
    const written = [
      "```json",
      '{"mcp_call": {"tool": "run_command", "arguments": {"command": "<<END"}}}',
      "cat >> TODO.md <<'EOF'",
      "## Deploy",
      "```bash",
      "npm run build",
      "```",
      "EOF",
      "END",
      "```",
    ];
    const cut = parseCalls([written.slice(1, 6).join("\n"), ""]);
    assert.deepEqual(cut.calls, []);
    assert.match(
      cut.problems[0]?.error ?? "",
      /Your text has a line that starts with ```, and the code block ended at a line of ``` in it, before END: open the request block with four backticks \(````json\) and end it with a line of four \(````\), so that the block holds the whole text; .* Do not escape the backticks: \\` is not JSON\.$/,
    );
    // in a block of four backticks the page keeps the text whole, and the call reads
    const whole = parseCalls([written.slice(1, -1).join("\n")]);
    assert.deepEqual(whole.problems, []);
    assert.equal(whole.calls[0]?.arguments.command, "cat >> TODO.md <<'EOF'\n## Deploy\n```bash\nnpm run build\n```\nEOF");
  });

  it("is asked for when the lines of a shell's here-document follow the JSON instead of being in its string", () => {
    const r = parseCalls([`{"mcp_call": {"tool": "run_command", "arguments": {"command": "cat > a.py <<'EOF'"}}}\nprint(1)\nEOF`]);
    assert.deepEqual(r.calls, []);
    assert.match(r.problems[0]?.error ?? "", /^"command" ends with a here-document \(<<EOF\) whose lines are after the JSON, not in the string: the tool would get none of them\. Write the whole value after the JSON instead: "command": "<<END"/);
    // in the string, it is the command's own
    assert.equal(parseCalls([JSON.stringify(call("cat > a.py <<'EOF'\nprint(1)\nEOF"))]).problems.length, 0);
  });

  it("is shown in the instructions with an example that reads back as it says", () => {
    const run = { name: "run_command", inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" } }, required: ["command"] } };
    for (const tools of [[readFile, run], [readFile]]) {
      const lines = buildInstructions(tools).split("\n");
      const at = lines.indexOf("  For example:");
      assert.equal(lines[at + 1], "````json");
      const end = lines.indexOf("````", at + 2);
      const r = parseCalls([lines.slice(at + 2, end).join("\n")]);
      assert.deepEqual(r.problems, []);
      assert.equal(Object.values(r.calls[0].arguments).at(-1), lines.slice(at + 3, end - 1).join("\n"));
      assert.match(r.calls[0].tool, tools.length > 1 ? /^run_command$/ : /^TOOL_NAME$/);
    }
    assert.ok(
      buildInstructions([readFile]).includes(
        String.raw`
  After a backslash, JSON takes only " \ / b f n r t u. Any other character is written as it is (a single quote, $), or after \\ when the text itself holds that backslash: \x27, \' and \$ are not JSON, and JSON.parse stops there.
`,
      ),
    );
  });

  it("fences every request with four backticks, in the format and in each example", () => {
    const run = { name: "run_command", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
    const text = buildInstructions([readFile, run]);
    const lines = text.split("\n");
    assert.equal(lines.filter((l) => l === "````json").length, 2, "the format and the example of a text as it is");
    assert.deepEqual(
      lines.filter((l) => /^`{3}(json)?$/.test(l)),
      [],
      "no block of three: Gemini writes what it was shown",
    );
    assert.match(text, /\n- Every request block is fenced with four backticks, never three, also a short one:/);
    assert.match(text, /\n- You: `\{"mcp_call": \{"tool": "read_file", .*\}` in a code block fenced with four backticks, and nothing after it\.\n/);
  });
});

describe("the rules for few rounds", () => {
  it("ask for every request that can be written now, a change with its check, and no stop half-way", () => {
    const text = buildInstructions([readFile]);
    assert.match(text, /\n- Every round \(your requests, then my helper's results\) makes me wait: finish the task in as few rounds as you can\.\n/);
    assert.match(text, /write a change and the command that checks it in one reply\./);
    assert.match(text, /Do not ask me before you do what I asked, and do not stop half-way to tell me/);
  });
});

describe("the hash of the tools", () => {
  it("leaves out the file list of local-mcp-bridge-server, which changes with each file", () => {
    const note = "Computer: macOS.\nWorking folder: /w.";
    const list = (...files: string[]) => `${note}\nFiles in the working folder now (all, 4 levels deep; hidden ones left out):\n${files.map((f) => `- ${f}`).join("\n")}`;
    assert.equal(toolsHash([readFile], [list("a.txt (1 bytes)")]), toolsHash([readFile], [note]));
    assert.equal(toolsHash([readFile], [list("a.txt (1 bytes)", "b/")]), toolsHash([readFile], [list("c.txt (9 bytes)")]));
    assert.equal(toolsHash([readFile], [`${note}\nFiles in the working folder now: none.`]), toolsHash([readFile], [note]));
    // what comes after the list still counts
    assert.notEqual(toolsHash([readFile], [`${list("a")}\nAnswer in Korean.`]), toolsHash([readFile], [note]));
  });
});

describe("one code block, read once", () => {
  it("gives what parseCalls gives for the block, the same answer for the same text", () => {
    const text = '{"mcp_call": {"tool": "read_file", "arguments": {"path": "a"}}}';
    const first = parseBlock(text);
    assert.deepEqual(first, parseCalls([text]));
    assert.equal(parseBlock(text), first);
    assert.deepEqual(parseBlock('{"mcp_call": {"tool": "x", "arguments": {').problems.length, 1);
  });

  it("keeps the last texts only", () => {
    const text = (i: number) => `{"mcp_call": {"tool": "t${i}", "arguments": {}}}`;
    const first = parseBlock(text(0));
    for (let i = 1; i <= 16; i++) parseBlock(text(i));
    assert.notEqual(parseBlock(text(0)), first);
    assert.deepEqual(parseBlock(text(0)), first);
  });
});
