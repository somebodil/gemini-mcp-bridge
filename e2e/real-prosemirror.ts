// A real ProseMirror for the input box of mock-enterprise.html, set up as public code of Gemini Enterprise's page
// sets up its own: the schema of prosemirror-markdown, the document written as markdown by its serializer when the
// message goes out, a paste cleaned of data- attributes and of marks (bold, code in a line) but not of blocks, Enter
// sends. Bundled by enterprise-page.ts and loaded by the page before its own script; it runs in the page.

import { baseKeymap } from "prosemirror-commands";
import { history, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { defaultMarkdownParser, defaultMarkdownSerializer, MarkdownSerializer, schema as markdownSchema } from "prosemirror-markdown";
import { Fragment, Schema, Slice, type Node as PMNode } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";

export interface RealOptions {
  /** The box has no code blocks. */
  noCode?: boolean;
  /** The box has no undo. */
  noUndo?: boolean;
}

/** A part of a message as the page draws it. */
export interface Drawn {
  code?: string;
  language?: string;
  text?: string;
}

declare global {
  interface Window {
    __real: { edit: typeof edit; draw: typeof draw };
    __realOptions?: RealOptions;
  }
}

const serializer = new MarkdownSerializer(
  { ...defaultMarkdownSerializer.nodes, hard_break: (state) => state.write("  \n") },
  defaultMarkdownSerializer.marks,
);

const withoutMarks = (f: Fragment): Fragment => {
  const nodes: PMNode[] = [];
  f.forEach((n) => nodes.push(n.isText ? n.mark([]) : n.copy(withoutMarks(n.content))));
  return Fragment.fromArray(nodes);
};

function edit(mount: HTMLElement, on: { send: () => void; change: () => void }) {
  const o = window.__realOptions ?? {};
  const schema = o.noCode ? new Schema({ nodes: markdownSchema.spec.nodes.remove("code_block"), marks: markdownSchema.spec.marks }) : markdownSchema;
  const keys = { ...baseKeymap, Enter: () => (on.send(), true), ...(o.noUndo ? {} : { "Mod-z": undo }) };
  const fresh = () => EditorState.create({ schema, plugins: [history(), keymap(keys)] });
  const view = new EditorView(mount, {
    state: fresh(),
    attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "Ask Gemini Enterprise" },
    dispatchTransaction(tr) {
      view.updateState(view.state.apply(tr));
      if (tr.docChanged) on.change();
    },
    transformPastedHTML(html) {
      const doc = new DOMParser().parseFromString(html, "text/html");
      for (const el of doc.querySelectorAll("*")) for (const a of [...el.attributes]) if (a.name.startsWith("data-")) el.removeAttribute(a.name);
      return doc.body.innerHTML;
    },
    transformPasted: (slice) => new Slice(withoutMarks(slice.content), slice.openStart, slice.openEnd),
  });
  return {
    view,
    text: () => serializer.serialize(view.state.doc),
    clear: () => view.updateState(fresh()),
  };
}

/** A message as the page draws it: its markdown read as markdown. */
function draw(md: string): Drawn[] {
  const out: Drawn[] = [];
  defaultMarkdownParser.parse(md).forEach((n) => {
    out.push(n.type.name === "code_block" ? { code: n.textContent, language: String(n.attrs.params ?? "") } : { text: n.textBetween(0, n.content.size, "\n", "\n") });
  });
  return out;
}

window.__real = { edit, draw };
