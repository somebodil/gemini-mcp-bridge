// Starts a test MCP server and a Chromium with the built extension, and sets the extension's settings.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import type { Settings } from "../src/shared/config.ts";
import { DEFAULT_SETTINGS } from "../src/shared/config.ts";
import type { Asking } from "./asking.ts";
import { startTestServer, TOOLS, type TestServer } from "./test-server.ts";

/** The test build (npm run e2e makes it): it may go into a tab without a click on the toolbar. */
const EXTENSION = resolve(import.meta.dirname, "..", "dist", "extension-test");
export const TOKEN = "e2e-token-0123456789abcdef";

/** Settings where these tools run without asking (the others of the test server are asked about: setSettings). */
export const auto = (...tools: string[]): Partial<Settings> => ({ policies: Object.fromEntries(tools.map((t) => [t, "auto"])) });

export interface Harness {
  context: BrowserContext;
  /** The extension's service worker as it is now (a reload of the extension starts a new one). */
  readonly worker: Worker;
  url: string;
  dir: string;
  /** The test server's working folder, a folder in `dir` (with the option `work`). */
  work?: string;
  /** Tools the test server ran, in order. */
  calls: string[];
  /** The test server itself. */
  server: TestServer;
  /** Lines of the performance log the test server got. */
  perf: string[];
  /** The tools of the test server are set to Ask unless `s` says otherwise: most tests are about what a call waits for. */
  setSettings(s: Partial<Settings>): Promise<void>;
  /** Turns the bridge on in the page's tab, or off where it is on, as a click on the extension's icon does. */
  toggle(page: Page): Promise<boolean>;
  close(): Promise<void>;
}

export async function startHarness(opts: { headless?: boolean; locale?: string; serverName?: string; work?: string; note?: string; asking?: Asking } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "gmb-e2e-"));
  const work = opts.work === undefined ? undefined : join(dir, opts.work);
  if (work) mkdirSync(work, { recursive: true });
  const server = await startTestServer({ token: TOKEN, name: opts.serverName, home: dir, work, note: opts.note, asking: opts.asking });
  const url = server.url;
  const profile = mkdtempSync(join(tmpdir(), "gmb-profile-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: opts.headless ?? process.env.HEADED !== "1",
    viewport: { width: 1280, height: 900 },
    locale: opts.locale ?? "en-US",
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, `--lang=${opts.locale ?? "en-US"}`],
  });
  const first = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const current = () => context.serviceWorkers().at(-1) ?? first;
  // the options page opens by itself after the install
  for (const p of context.pages()) if (p.url().startsWith("chrome-extension://")) await p.close();
  context.on("page", (p) => {
    if (p.url().startsWith("chrome-extension://") && p.url().endsWith("options.html")) void p.close();
  });
  const setSettings = async (s: Partial<Settings>) => {
    const policies = { ...Object.fromEntries(TOOLS.map((t) => [t.name, "ask" as const])), ...s.policies };
    const settings: Settings = { ...DEFAULT_SETTINGS, servers: [{ id: "local", name: "local", url, token: TOKEN, enabled: true }], ...s, policies };
    await current().evaluate((v) => chrome.storage.local.set({ settings: v }), settings);
  };
  await setSettings({});
  return {
    context,
    get worker() {
      return current();
    },
    url,
    dir,
    work,
    calls: server.calls,
    server,
    perf: server.perf,
    setSettings,
    toggle: (page) =>
      current().evaluate(async (url) => {
        const tab = (await chrome.tabs.query({})).find((x) => x.url === url);
        if (tab?.id === undefined) throw new Error(`no tab at ${url}`);
        return (globalThis as unknown as { gmbToggleTab(id: number): Promise<boolean> }).gmbToggleTab(tab.id);
      }, page.url()),
    async close() {
      await context.close();
      server.close();
      rmSync(profile, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
