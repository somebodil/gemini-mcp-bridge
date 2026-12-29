// The options page: servers, tool policies, behavior, and the chat pages that were learned. Every change is saved
// at once, into the settings as they are stored then: "Always allow" on a chat page may have changed others
// meanwhile.

import {
  DEFAULT_URL,
  isLocalUrl,
  loadSettings,
  normalizeSettings,
  PERF_LINES_KEY,
  PERF_SERVER_KEY,
  updateSettings,
  type BridgeState,
  type PerfServer,
  type Policy,
  type Request,
  type ServerConfig,
  type Settings,
} from "../shared/config.ts";
import { h } from "../shared/dom.ts";
import { roleName, statusView, t } from "../shared/i18n.ts";
import { EXTRA_ROLES, LAYOUTS_KEY, loadLayouts, ROLES, storeLayout, validLayouts, type Layout, type Role } from "../shared/layouts.ts";
import { failed, problem } from "../shared/report.ts";
import { policyOf } from "../shared/tools.ts";

let settings: Settings;
let state: BridgeState | undefined;
const app = document.getElementById("app") as HTMLElement;
/** Repaints the status line of each server once the service worker answered. */
const painters: (() => void)[] = [];

async function update(change: (s: Settings) => void): Promise<void> {
  const before = JSON.stringify(settings);
  let others = false;
  try {
    settings = await updateSettings((fresh) => {
      // changed elsewhere meanwhile ("Always allow" on a chat page): the change event of that may come too late
      others = JSON.stringify(fresh) !== before;
      change(fresh);
    });
  } catch (e) {
    problem("Could not save the settings.", e);
    return;
  }
  if (others) renderTools();
  const s = document.getElementById("saved");
  if (s) {
    s.textContent = t("optSaved");
    setTimeout(() => (s.textContent = ""), 1200);
  }
}

async function loadState(refresh: boolean): Promise<void> {
  const got = await chrome.runtime.sendMessage<Request, (BridgeState & { error?: string }) | undefined>({ type: "getState", refresh, hidden: true }).catch((e: unknown) => {
    problem("The extension's service worker did not answer.", e);
    return undefined;
  });
  if (got?.error) problem("The extension could not list the tools of the MCP servers.", got.error);
  for (const s of got?.servers ?? []) if (s.status === "error") problem(`MCP server "${s.name}" (${s.url}): ${s.error ?? "error"}`);
  state = got && !got.error ? got : undefined;
  for (const paint of painters) paint();
  renderTools();
}

function checkbox(checked: boolean, onChange: (v: boolean) => void): HTMLInputElement {
  const c = h("input", { type: "checkbox" });
  c.checked = checked;
  c.addEventListener("change", () => onChange(c.checked));
  return c;
}

/** One behavior setting: a switch or a number, saved on change; a number shows the value it was saved as. */
function settingRow(key: "autoSend" | "maxResultChars" | "maxProgramMessages" | "callTimeoutSec", label: string): HTMLElement {
  if (key === "autoSend") {
    return h(
      "label",
      { class: "line" },
      checkbox(settings.autoSend, (v) => void update((s) => void (s.autoSend = v))),
      label,
    );
  }
  const input = h("input", { type: "number", value: String(settings[key]) });
  input.addEventListener("change", () => {
    const v = Number(input.value);
    if (!Number.isFinite(v)) return;
    void update((s) => void (s[key] = v)).then(() => (input.value = String(settings[key])));
  });
  return h("label", { class: "line" }, input, label);
}

function serverRow(s: ServerConfig): HTMLElement {
  const status = h("div", { class: "status" });
  const paint = () => {
    const x = state?.servers.find((y) => y.id === s.id);
    const v = x ? statusView(x.status) : null;
    status.className = `status ${v?.cls ?? "muted"}`;
    status.textContent = !x || !v
      ? ""
      : x.status === "ok"
        ? `${v.text} · ${x.serverName ?? ""} · ${t("tools", { n: x.toolCount })}`
        : x.status === "error"
          ? `${v.text}: ${x.error ?? ""}`
          : v.text;
  };
  painters.push(paint);
  paint();
  const name = h("input", { type: "text", value: s.name, "aria-label": t("optName"), class: "name" });
  const url = h("input", { type: "url", value: s.url, "aria-label": t("optUrl"), class: "url", placeholder: DEFAULT_URL });
  const token = h("input", { type: "password", value: s.token, "aria-label": t("optToken"), class: "token", placeholder: t("optToken"), autocomplete: "off" });
  const warn = h("div", { class: "err small" });
  const commit = async () => {
    const local = isLocalUrl(url.value);
    warn.textContent = local ? "" : t("optOnlyLocal");
    if (!local) return;
    await update((f) => {
      const x = f.servers.find((y) => y.id === s.id);
      if (x) Object.assign(x, { name: name.value.trim() || x.name, url: url.value.trim(), token: token.value.trim() });
    });
  };
  for (const i of [name, url, token]) i.addEventListener("change", () => void commit());
  const enabled = checkbox(s.enabled, (v) => {
    void update((f) => {
      const x = f.servers.find((y) => y.id === s.id);
      if (x) x.enabled = v;
    });
  });
  const test = h("button", {}, t("optTest"));
  test.addEventListener("click", async () => {
    await commit();
    status.textContent = t("statusConnecting");
    await loadState(true);
  });
  const remove = h("button", {}, t("optRemove"));
  remove.addEventListener("click", async () => {
    await update((f) => {
      f.servers = f.servers.filter((x) => x.id !== s.id);
    });
    render();
  });
  return h("div", { class: "server" }, h("div", { class: "line" }, enabled, name, url), h("div", { class: "line" }, token, test, remove), warn, status);
}

function renderTools(): void {
  const box = document.getElementById("tools");
  if (!box) return;
  const all = [...(state?.tools ?? []), ...(state?.hiddenTools ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  if (!all.length) {
    box.replaceChildren(h("p", { class: "muted" }, t("optNoTools")));
    return;
  }
  const rows = all.map((tool) => {
    const select = h("select", { "aria-label": tool.name });
    for (const [v, label] of [
      ["ask", t("optAsk")],
      ["auto", t("optAuto")],
      ["off", t("optOff")],
    ] as const) {
      const o = h("option", { value: v }, label);
      if (policyOf(settings.policies, tool.name) === v) o.selected = true;
      select.append(o);
    }
    select.addEventListener("change", () => void update((s) => void (s.policies[tool.name] = select.value as Policy)));
    return h("tr", {}, h("td", { class: "mono" }, tool.name), h("td", {}, select), h("td", { class: "muted small" }, (tool.description ?? "").slice(0, 200)));
  });
  box.replaceChildren(h("table", {}, h("tbody", {}, ...rows)));
}

/** The learned pages, `given` as a change brought them, else as stored: each site with when it was learned, what of it was found, and Delete. */
async function renderLayouts(given?: Record<string, Layout>): Promise<void> {
  const box = document.getElementById("layouts");
  if (!box) return;
  const all = Object.entries(given ?? (await loadLayouts())).sort(([a], [b]) => a.localeCompare(b));
  if (!all.length) {
    box.replaceChildren(h("p", { class: "muted" }, t("optNoLearned")));
    return;
  }
  const names = (roles: readonly Role[]) => roles.map(roleName).join(", ");
  const rows = all.map(([site, l]) => {
    const found = ROLES.filter((r) => l[r] !== undefined);
    const missing = ROLES.filter((r) => !found.includes(r) && !EXTRA_ROLES.includes(r));
    const about = [t("optLearnedAt", { date: new Date(l.at).toLocaleString() })];
    about.push(t("optParts", { n: found.length, all: found.length + missing.length }));
    if (missing.length) about.push(t("optMissing", { names: names(missing) }));
    if (l.picked?.length) about.push(t("optPickedParts", { names: names(l.picked) }));
    const del = h("button", {}, t("optDelete"));
    del.addEventListener("click", () => void storeLayout(site, null).catch(failed(`Could not delete the learned layout of ${site}.`)));
    return h("tr", { "data-site": site }, h("td", { class: "mono" }, site), h("td", { class: "muted small" }, about.join(" · ")), h("td", {}, del));
  });
  box.replaceChildren(h("table", {}, h("tbody", {}, ...rows)));
}

/** The performance log: its switch, the last lines with Copy and Clear, and whether the server writes them too. */
function perfSection(): HTMLElement[] {
  const lines = h("textarea", { class: "perf", rows: "10", readonly: "", spellcheck: "false", wrap: "off", "aria-label": t("optPerf"), placeholder: t("optPerfEmpty") });
  const server = h("div", { class: "small", "aria-live": "polite" });
  const copy = h("button", {}, t("optPerfCopy"));
  copy.addEventListener("click", () => {
    void navigator.clipboard.writeText(lines.value).then(
      () => (copy.textContent = `✓ ${t("copied")}`),
      (e: unknown) => {
        copy.textContent = t("copyFailed");
        problem("Could not copy the performance log.", e);
      },
    );
    setTimeout(() => (copy.textContent = t("optPerfCopy")), 2000);
  });
  const clear = h("button", {}, t("optPerfClear"));
  clear.addEventListener("click", () => void chrome.runtime.sendMessage<Request>({ type: "perfClear" }).catch(failed("Could not clear the performance log.")));
  perfPaint = async () => {
    const got = await chrome.storage.session.get([PERF_LINES_KEY, PERF_SERVER_KEY]);
    const all = (got[PERF_LINES_KEY] as string[] | undefined) ?? [];
    // the box is not moved while the user scrolls in it or selects in it
    const atEnd = lines.scrollTop + lines.clientHeight >= lines.scrollHeight - 4;
    lines.value = all.join("\n");
    if (atEnd) lines.scrollTop = lines.scrollHeight;
    const st = got[PERF_SERVER_KEY] as PerfServer | undefined;
    server.className = `small ${st?.ok ? "ok" : st && st.why !== "none" ? "err" : "muted"}`;
    server.textContent = !st
      ? t("optPerfKept")
      : st.ok
        ? t("optPerfFile", { file: st.file })
        : st.why === "old"
          ? t("optPerfOld")
          : st.why === "error"
            ? t("optPerfError", { error: st.error ?? "" })
            : t("optPerfNone");
  };
  void perfPaint();
  return [
    h("h2", {}, t("optPerf")),
    h("p", { class: "muted small" }, t("optPerfHelp")),
    h(
      "label",
      { class: "line" },
      checkbox(settings.perfLog, (v) => void update((s) => void (s.perfLog = v))),
      t("optPerfOn"),
    ),
    lines,
    h("div", { class: "line" }, copy, clear, server),
  ];
}

/** Shows the performance log as it is stored now (set by perfSection). */
let perfPaint: () => Promise<void> = () => Promise.resolve();

function render(): void {
  painters.length = 0;
  const addServer = h("button", {}, t("optAdd"));
  addServer.addEventListener("click", async () => {
    await update((f) => {
      f.servers.push({ id: `s${Date.now().toString(36)}`, name: `server${f.servers.length + 1}`, url: DEFAULT_URL, token: "", enabled: true });
    });
    render();
  });
  app.replaceChildren(
    h("header", {}, h("h1", {}, t("optTitle")), h("span", { id: "saved", class: "ok small" })),
    h("p", { class: "small" }, t("optHowTo")),
    h(
      "label",
      { class: "line big" },
      checkbox(settings.enabled, (v) => void update((s) => void (s.enabled = v))),
      t("optEnabled"),
    ),
    h("h2", {}, t("optServers")),
    h("p", { class: "muted small" }, t("optServersHelp")),
    ...settings.servers.map(serverRow),
    addServer,
    h("h2", {}, t("optTools")),
    h("p", { class: "muted small" }, t("optToolsHelp")),
    h("div", { id: "tools" }),
    h("h2", {}, t("optBehavior")),
    settingRow("autoSend", t("optAutoSend")),
    settingRow("maxResultChars", t("optMaxChars")),
    settingRow("callTimeoutSec", t("optTimeout")),
    settingRow("maxProgramMessages", t("optProgramMessages")),
    h("h2", {}, t("optLearned")),
    h("p", { class: "muted small" }, t("optLearnedHelp")),
    h("div", { id: "layouts" }),
    ...perfSection(),
  );
  renderTools();
  void renderLayouts();
}

async function main(): Promise<void> {
  document.title = t("optTitle");
  settings = await loadSettings();
  render();
  // a tool allowed on a chat page shows here at once (the rest of the page keeps what is being typed)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && (changes[PERF_LINES_KEY] || changes[PERF_SERVER_KEY])) void perfPaint();
    if (area === "local" && changes[LAYOUTS_KEY]) void renderLayouts(validLayouts(changes[LAYOUTS_KEY].newValue));
    if (area !== "local" || !changes.settings) return;
    // read as loadSettings() reads them
    const fresh = normalizeSettings(changes.settings.newValue as Partial<Settings> | undefined);
    // this page's own change: the table already shows it (a repaint would take the focus out of a box)
    if (JSON.stringify(fresh) === JSON.stringify(settings)) return;
    settings = fresh;
    renderTools();
  });
  await loadState(false);
}

void main().catch(failed("The options page could not start."));
