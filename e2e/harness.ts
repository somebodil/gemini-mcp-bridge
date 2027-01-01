// Starts a test MCP server and a Chromium with the built extension, and sets the extension's settings.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page, type Route, type Worker } from "playwright";
import type { Settings } from "../src/shared/config.ts";
import { DEFAULT_SETTINGS } from "../src/shared/config.ts";
import { startTestServer, TOOLS, type Answers, type TestServer } from "./test-server.ts";

/** The test build (npm run e2e makes it): it may go into a tab without a click on the toolbar. */
const EXTENSION = resolve(import.meta.dirname, "..", "dist", "extension-test");
export const TOKEN = "e2e-token-0123456789abcdef";

/** Settings where these tools run without asking (the others of the test server are asked about: setSettings). */
export const auto = (...tools: string[]): Partial<Settings> => ({ policies: Object.fromEntries(tools.map((t) => [t, "auto"])) });

/**
 * Gives the page as Gemini's server does: to itself only. Of a request by the extension's worker nothing is to be seen
 * (Cross-Origin-Resource-Policy, which Chromium does not mind where a test gives the answer).
 */
export const asGemini = (body: string) => (route: Route) => (route.request().serviceWorker() ? route.abort("blockedbyresponse") : route.fulfill({ contentType: "text/html", body }));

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

/** Broken off (Ctrl+C, the test runner's time limit), a test ends by the exit handlers too. */
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => process.exit(1));

/**
 * A Chromium that Playwright only connects to, with none of its defaults: those have each page think that it is looked
 * at, and turn off that Chrome slows down the timers of tabs nobody looks at.
 */
async function plainChromium(profile: string, args: string[]): Promise<{ context: BrowserContext; end(): Promise<void> }> {
  const own = ["--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic", "--window-size=1280,900", "--disable-component-extensions-with-background-pages", "--disable-extensions-http-throttling", "--disable-component-update"];
  // as Playwright starts its own: Ubuntu, GitHub's too, lets no program but the installed Chrome have a sandbox
  if (process.platform === "linux") own.push("--no-sandbox");
  const p = spawn(chromium.executablePath(), [...own, ...args, "about:blank"], { stdio: "ignore" });
  const gone = new Promise((r) => p.once("exit", r));
  process.once("exit", () => p.kill("SIGKILL"));
  const at = join(profile, "DevToolsActivePort");
  for (let i = 0; !existsSync(at) || !readFileSync(at, "utf8").includes("\n"); i++) {
    const ended = p.exitCode ?? p.signalCode;
    if (i > 150 || ended !== null) {
      p.kill("SIGKILL");
      throw new Error(ended === null ? "Chromium did not start within 15 s" : `Chromium ended at its start: ${ended}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${readFileSync(at, "utf8").split("\n")[0]}`, { noDefaults: true });
  return {
    context: browser.contexts()[0],
    async end() {
      await browser.close();
      p.kill();
      await gone;
    },
  };
}

export async function startHarness(opts: { headless?: boolean; locale?: string; serverName?: string; work?: string; note?: string; asking?: Answers; plain?: boolean; args?: string[] } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "gmb-e2e-"));
  const work = opts.work === undefined ? undefined : join(dir, opts.work);
  if (work) mkdirSync(work, { recursive: true });
  const server = await startTestServer({ token: TOKEN, name: opts.serverName, home: dir, work, note: opts.note, asking: opts.asking });
  const url = server.url;
  const profile = mkdtempSync(join(tmpdir(), "gmb-profile-"));
  const removeFolders = () => {
    for (const folder of [profile, dir]) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const args = [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, `--lang=${opts.locale ?? "en-US"}`, ...(opts.args ?? [])];
  const plain = !opts.plain
    ? null
    : await plainChromium(profile, args).catch((e: unknown) => {
        // left open, the server would keep the run of the tests from ending
        server.close();
        removeFolders();
        throw e;
      });
  const context = plain?.context ?? (await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: opts.headless ?? process.env.HEADED !== "1",
    viewport: { width: 1280, height: 900 },
    locale: opts.locale ?? "en-US",
    args,
  }));
  // after the start: Playwright's own exit handler, which ends the browser, runs first
  process.once("exit", removeFolders);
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
      await (plain ? plain.end() : context.close());
      server.close();
      removeFolders();
      process.off("exit", removeFolders);
    },
  };
}

/** Ends the extension's service worker, as Chrome does when it had nothing to do or takes too much memory. */
export async function killWorker(context: BrowserContext): Promise<void> {
  const cdp = await context.browser()!.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    for (const t of targetInfos) if (t.type === "service_worker" && t.url.startsWith("chrome-extension://")) await cdp.send("Target.closeTarget", { targetId: t.targetId });
  } finally {
    await cdp.detach();
  }
}
