// Where what the extension learned about chat pages is kept: chrome.storage.local under "layouts", one layout per
// site (its origin). The content script reads and writes its own site's (content/layout.ts); the options page
// lists them all and deletes them. How a layout is kept is told in content/layout.ts.

export type Role = "input" | "send" | "busy" | "list" | "mine" | "reply" | "code" | "newChat";
export const ROLES: readonly Role[] = ["input", "send", "busy", "list", "mine", "reply", "code", "newChat"];
/** The parts a page can do without: only a program that asks in a new chat needs them. */
export const EXTRA_ROLES: readonly Role[] = ["newChat"];

/** One element: a selector per tree, from the document down through the shadow roots that hold it. */
export type Locator = string[];
/** Elements of one kind: a selector each of them matches, looked for through shadow roots. */
export type Pattern = string;

export interface Layout {
  v: 1;
  /** When it was learned (or last changed by hand). */
  at: number;
  input?: Locator;
  send?: Locator;
  /**
   * What tells that the page is writing a reply: the element there looks like `look` (learned while the page
   * wrote), or (picked by hand while it did not write) its name is no longer `idle`.
   */
  busy?: { at: Locator; look?: string; idle?: string };
  list?: Locator;
  /** The page sends with Ctrl+Enter (Cmd+Enter): Enter alone makes a new line there. */
  sendKey?: "mod";
  mine?: Pattern;
  reply?: Pattern;
  code?: Pattern;
  /** The New chat button, and what it was called: another button may be in its place. Not in what earlier versions learned. */
  newChat?: { at: Locator; name: string };
  /** Roles the user picked by hand. */
  picked?: Role[];
}

export const LAYOUTS_KEY = "layouts";

/** The layouts as stored, of every version. */
async function storedLayouts(): Promise<Record<string, Layout>> {
  return ((await chrome.storage.local.get(LAYOUTS_KEY))[LAYOUTS_KEY] ?? {}) as Record<string, Layout>;
}

/** The layouts of `stored` (what storage holds under LAYOUTS_KEY) that this version reads. */
export function validLayouts(stored: unknown): Record<string, Layout> {
  const all = (stored ?? {}) as Record<string, Layout>;
  return Object.fromEntries(Object.entries(all).filter(([, l]) => l?.v === 1));
}

export async function loadLayouts(): Promise<Record<string, Layout>> {
  return validLayouts(await storedLayouts());
}

export async function storeLayout(site: string, layout: Layout | null): Promise<void> {
  const all = await storedLayouts();
  if (layout) all[site] = layout;
  else delete all[site];
  await chrome.storage.local.set({ [LAYOUTS_KEY]: all });
}
