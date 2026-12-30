// Writing into a box of ProseMirror (Gemini Enterprise's, and that of other chat pages): it keeps a document of its
// own, and what is typed into it is prose. A page that sends the document as markdown then puts a backslash before
// each _ * ~ ` [ ] \ of the extension's messages (blocks.ts). A paste of HTML is the one way in for code: the box
// makes its own code blocks of it.

import { blocksHtml, blocksOf } from "../shared/blocks.ts";
import { problemOnce } from "../shared/report.ts";
import { caretToStart, selectAllIn, sleep, typeText, valueOf } from "./page.ts";

export const isProseMirror = (ed: HTMLElement): boolean => ed.classList.contains("ProseMirror");

/** Goes in front of a message whose code did not stay code, so that the AI does not take the page's backslashes for the text's. */
export const ESCAPED_NOTE =
  "[MCP Bridge · note: this page may have put a backslash before signs in this message, such as _ * ~ ` [ ] # - and \\ itself. " +
  "Those backslashes are not in the files and outputs below: leave them out when you use a name, a path or a text from here.]";

/** Newlines as the page's document has them. */
const plain = (s: string) => s.replace(/\r\n?/g, "\n");

/** Where the selection is, as the root the box is in tells it (Chrome's own way for a shadow root). */
function selectionIn(ed: HTMLElement): unknown[] {
  const root = ed.getRootNode() as Document | (ShadowRoot & { getSelection?: Document["getSelection"] });
  const s = root.getSelection?.() ?? getSelection();
  return [s?.anchorNode, s?.anchorOffset, s?.focusNode, s?.focusOffset];
}

/**
 * Selects all in the box, or puts the caret at its start, until the editor has it so too: it learns of a selection
 * made by a script from the event, which the browser fires only later, and for a moment after a key (50 ms) it puts
 * back its own instead.
 */
async function place(ed: HTMLElement, all: boolean): Promise<void> {
  for (let i = 0; i < 8; i++) {
    ed.focus();
    if (all) selectAllIn(ed);
    else caretToStart(ed);
    const set = selectionIn(ed);
    ed.ownerDocument.dispatchEvent(new Event("selectionchange"));
    if (selectionIn(ed).every((x, k) => x === set[k])) return;
    await sleep(20);
  }
}

function paste(ed: HTMLElement, text: string, html: string): void {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  data.setData("text/html", html);
  ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
}

/** The undo key of the editor (its own history, not the browser's). */
function undo(ed: HTMLElement): void {
  const mac = /Mac|iP(hone|ad)/.test(navigator.platform);
  ed.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", keyCode: 90, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true, composed: true }));
}

/**
 * Writes `text` at the start of the box, or (`all`) over what is in it. Its code goes in as code blocks, and is
 * compared with what the box then holds; a box that has no code blocks gets the text typed, with a note for the AI.
 */
export async function writeMessage(ed: HTMLElement, text: string, all: boolean): Promise<boolean> {
  const blocks = blocksOf(text);
  const codes = blocks.flatMap((b) => ("code" in b ? [plain(b.code)] : []));
  await place(ed, all);
  if (!codes.length) return typeText(ed, text);
  const before = valueOf(ed);
  // a last paragraph of its own: what the user wrote stays theirs, and does not become part of the last code block
  paste(ed, text, blocksHtml(blocks) + (!all && before ? "<p></p>" : ""));
  const held = [...ed.querySelectorAll("pre")].map((p) => plain(p.textContent ?? ""));
  if (codes.every((c, i) => held[i] === c) && (all || valueOf(ed).endsWith(before))) return true;
  problemOnce("The input box of this page did not take the code of a message as code: it went in as text, and the page may change signs in it (a backslash before _ or *). The AI is told.");
  let rest = "";
  if (!all && valueOf(ed) !== before) {
    undo(ed);
    if (valueOf(ed) !== before) {
      rest = before;
      all = true;
    }
  }
  await place(ed, all);
  return typeText(ed, `${ESCAPED_NOTE}\n\n${text}${rest}`);
}

/**
 * The end of the message in the box by which it is found on the page once it went out: not further back than its
 * last code block, which the page draws with a header of its own (the language, a copy button) before the code.
 */
export function lastPart(ed: HTMLElement): string {
  const parts = [...ed.children];
  const at = parts.map((p) => p.localName).lastIndexOf("pre");
  if (at < 0) return valueOf(ed);
  return parts
    .slice(at === parts.length - 1 ? at : at + 1)
    .map((p) => p.textContent ?? "")
    .join("\n");
}
