// The service worker: keeps the connections to the MCP servers, runs the calls the page asks for, and turns the
// bridge on and off per tab. The page script cannot reach 127.0.0.1 itself: the page's own rules apply to it.

import { ANSWER_PORT, answerUrl, type AnswerRequest } from "../shared/answer.ts";
import type { BridgeState, CallReply, PerfServer, PortRequest, Request, ServerConfig, ServerState, Settings, TabRequest, ToolId } from "../shared/config.ts";
import { FRAMES_EVENT, loadSettings, PERF_LINES_KEY, PERF_SERVER_KEY, updateSettings } from "../shared/config.ts";
import { TEST_BUILD } from "../shared/dom.ts";
import type { ToolInfo } from "../shared/protocol.ts";
import { failed, problem, problemOnce } from "../shared/report.ts";
import { alwaysAllow, exposeTools, noSuchTool, policyOf, sameTool } from "../shared/tools.ts";
import { Answerer, type AnswerServer } from "./answer.ts";
import { framesOnEvent, idleWhileHidden } from "./idle.ts";
import { McpClient, McpError, resultToText, type CallToolResult } from "./mcp-client.ts";
import { Turns } from "./turns.ts";

interface Conn {
  config: ServerConfig;
  client: McpClient;
  tools: ToolInfo[];
  /** The server's answer to initialize when it listed `tools` (the client's own is empty while it connects again). */
  info?: McpClient["info"];
  status: ServerState["status"];
  error?: string;
  /** The server refused the token (HTTP 401 or 403). */
  refused?: boolean;
  listedAt: number;
  /** When its tools were last asked for, with or without an answer. */
  triedAt: number;
  pending?: Promise<void>;
  /** When the server answered 404 to the performance log (a version from before it): tried again a minute later. */
  perfMissingAt?: number;
}

const conns = new Map<string, Conn>();
const headersFor = (s: ServerConfig): Record<string, string> => (s.token ? { authorization: `Bearer ${s.token}` } : {});
const LIST_MAX_AGE_MS = 30_000;
/** A call names a tool that is not in the lists: they are fetched again only when one is older than this (a page
 * that names made-up tools over and over must not make every server list its tools each time). */
const RELIST_MIN_AGE_MS = 5_000;
/** A call that waited longer than this for its turn (turns.ts) is checked against the settings again. */
const TURN_WAITED_MS = 50;
/** How the local server is started, for what the AI is to tell the user. */
const START_SERVER = "npx local-mcp-bridge-server --home .gemini --instructions GEMINI.md";

/** The turns at each server, by its address: servers of the settings that share one share its connections. */
const turns = new Map<string, Turns>();
function turnsAt(url: string): Turns {
  const { host } = new URL(url);
  let t = turns.get(host);
  if (!t) turns.set(host, (t = new Turns()));
  return t;
}

const identity = (c: ServerConfig) => JSON.stringify([c.url, c.token]);

/**
 * Connects the enabled servers, drops the removed ones, and lists tools again when the list is old; a server that
 * failed is tried again unless `retryFailed` is false.
 */
async function sync(settings: Settings, refresh: boolean, retryFailed = true): Promise<void> {
  for (const [id, c] of conns) {
    const cfg = settings.servers.find((s) => s.id === id);
    if (!cfg || !cfg.enabled || !settings.enabled || identity(cfg) !== identity(c.config)) {
      void c.client.close();
      conns.delete(id);
    }
  }
  if (!settings.enabled) return;
  await Promise.all(
    settings.servers
      .filter((s) => s.enabled)
      .map((cfg) => {
        let c = conns.get(cfg.id);
        if (!c) {
          c = { config: cfg, client: new McpClient({ url: cfg.url, headers: headersFor(cfg) }), tools: [], status: "connecting", listedAt: 0, triedAt: 0 };
          conns.set(cfg.id, c);
        }
        c.config = cfg;
        if (c.status === "error" && !retryFailed) return Promise.resolve();
        if (!refresh && c.status === "ok" && Date.now() - c.listedAt < LIST_MAX_AGE_MS) return Promise.resolve();
        return (c.pending ??= list(c));
      }),
  );
}

async function list(c: Conn): Promise<void> {
  c.triedAt = Date.now();
  try {
    // a server without sessions gives no sign that it started again (in another folder, say, which its
    // instructions name): it is asked anew each time. One with sessions answers 404 to the old session, and the
    // client then connects again by itself.
    if (!c.client.hasSession) await c.client.connect();
    c.tools = await c.client.listTools();
    c.info = c.client.info;
    c.status = "ok";
    c.error = undefined;
    c.refused = false;
    c.listedAt = Date.now();
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // once per error: the pages ask for the tools again and again
    if (c.status !== "error" || c.error !== error) problem(`MCP server "${c.config.name}" (${c.config.url}): ${error}`, e);
    c.status = "error";
    c.error = error;
    c.refused = refusedToken(e);
    c.tools = [];
    c.info = undefined;
    await c.client.close();
  } finally {
    c.pending = undefined;
  }
}

const live = () => [...conns.values()].filter((c) => c.status === "ok");

const refusedToken = (e: unknown) => e instanceof McpError && e.kind === "http" && (e.status === 401 || e.status === 403);

/**
 * What the AI can do about a call that failed in the extension or on the way to the server: it reads the error as
 * the result of its call, and without this it tries the same call again, or makes up an answer.
 */
function advice(e: unknown): string {
  if (!(e instanceof McpError)) return "";
  if (refusedToken(e)) return " The call did not run. You cannot fix this: tell the user what the error says, and call again when they say it is fixed.";
  if (e.kind === "network") return ` The call did not run. You cannot fix this: tell the user that the local MCP server does not answer (it is started with: ${START_SERVER}), and call again when they say it runs.`;
  if (e.kind === "lost")
    return (
      " The server got the call, so it may have run, in part or in whole: check what it did (the files, the state it changes) before you call it again, and do not run it again blindly. " +
      `If the next call cannot reach the server either, tell the user that the local MCP server stopped (it is started with: ${START_SERVER}).`
    );
  if (e.kind === "timeout")
    return " The tool was told to stop. If the work takes this long, do it in smaller steps, or start it in the background and look at its output with another call; the user can also raise the call timeout in the extension's options.";
  return "";
}

/** The tools of the servers that answer, each with how it may run. */
function tools(settings: Settings) {
  return exposeTools(
    live().map((c) => ({ id: c.config.id, name: c.config.name, tools: c.tools })),
    settings,
  );
}

async function getState(refresh: boolean, withHidden: boolean): Promise<BridgeState> {
  const settings = await loadSettings();
  await sync(settings, refresh);
  const { visible, hidden } = tools(settings);
  const ok = live();
  const notes: string[] = [];
  for (const c of ok) {
    const note = (c.info?.instructions ?? "").trim();
    if (note) notes.push(ok.length > 1 ? `${c.config.name}: ${note}` : note);
  }
  const servers: ServerState[] = settings.servers.map((cfg) => {
    const c = conns.get(cfg.id);
    return {
      id: cfg.id,
      name: cfg.name,
      url: cfg.url,
      status: !settings.enabled || !cfg.enabled ? "off" : (c?.status ?? "connecting"),
      error: c?.error,
      ...(c?.refused ? { refused: true } : {}),
      toolCount: c?.tools.length ?? 0,
      serverName: c?.info?.serverInfo?.name,
      ...(answerUrl(cfg.url, c?.info?.capabilities) ? { answers: true } : {}),
    };
  });
  const { autoSend, maxResultChars, maxProgramMessages } = settings;
  return { enabled: settings.enabled, servers, tools: visible, hiddenTools: withHidden ? hidden : [], notes, behavior: { autoSend, maxResultChars, maxProgramMessages }, perfLog: settings.perfLog };
}

/**
 * Runs one call. The policy is checked here, from the settings as they are now, whatever the page believed: an
 * "ask" tool runs only with the user's approval of this call, an "off" or unknown tool never.
 */
async function callTool(name: string, args: Record<string, unknown>, approved: ToolId | undefined, signal: AbortSignal): Promise<CallReply> {
  const started = Date.now();
  /** What the console line of a failed call says besides its text: where it went, with what time limit, when. */
  const context: Record<string, unknown> = { startedAt: new Date(started).toISOString() };
  const reply = (ok: boolean, text: string, needsApproval = false, error?: unknown): CallReply => {
    const r: CallReply = { ok, text, durationMs: Date.now() - started, ...(needsApproval ? { needsApproval } : {}) };
    // the service worker's console (chrome://extensions, "service worker" and "Errors") shows why a call failed,
    // with all it was given
    if (!ok && !needsApproval && !signal.aborted) problem(`${name} failed (${r.durationMs} ms): ${text}`, { arguments: args, ...context, ...(error === undefined ? {} : { error }) });
    return r;
  };
  const settings = await loadSettings();
  if (!settings.enabled) return reply(false, "MCP Bridge is turned off in the browser, so the call did not run. Do not call again: tell the user that the tools are off (the switch is in the extension's options).");
  // a server that failed is not tried again for each call (the page asked for the tools, and tried it, just
  // before): one that takes connections but does not answer would hold every call until its timeout
  await sync(settings, false, false);
  let exposed = tools(settings);
  let tool = exposed.visible.find((t) => t.name === name);
  if (!tool && !exposed.hidden.some((t) => t.name === name) && [...conns.values()].some((c) => Date.now() - c.triedAt > RELIST_MIN_AGE_MS)) {
    // perhaps a server got the tool since the list was made, or the one that has it answers again
    await sync(settings, true);
    exposed = tools(settings);
    tool = exposed.visible.find((t) => t.name === name);
  }
  if (!tool) return reply(false, noSuchTool(name, exposed.visible.map((t) => t.name)));
  // the name may have gone to another server's tool while the card waited (one server turned off, the other on)
  if (approved && !sameTool(approved, tool)) return reply(false, `Not run: ${name} is now a tool of another MCP server than the one the user approved the call for. Call it again if it is still what you want.`);
  // the settings as they are now: they may have changed while the servers listed their tools, or while the call waited
  // for its turn (the tool set to Ask or Off, all turned off)
  const mayNot = async (): Promise<CallReply | undefined> => {
    const s = await loadSettings();
    const policy = s.enabled ? policyOf(s, tool) : "off";
    if (policy === "off") return reply(false, noSuchTool(name, exposed.visible.filter((t) => t.name !== name).map((t) => t.name)));
    return policy !== "auto" && !approved ? reply(false, "This tool needs the user's approval.", true) : undefined;
  };
  const no = await mayNot();
  if (no) return no;
  const c = conns.get(tool.serverId);
  if (!c) return reply(false, `The MCP server that has ${name} is not connected now, so the call did not run. Tell the user (the local server is started with: ${START_SERVER}), and call again when they say it runs.`);
  // the page may have gone while the lists were fetched
  if (signal.aborted) return reply(false, "Cancelled.");
  Object.assign(context, { server: c.config.url, tool: tool.original, callTimeoutSec: settings.callTimeoutSec });
  let done: (() => void) | undefined;
  try {
    const asked = Date.now();
    done = await turnsAt(c.config.url).call(signal);
    if (Date.now() - asked > TURN_WAITED_MS) {
      Object.assign(context, { waitedForTurnMs: Date.now() - asked });
      const now = await mayNot();
      if (now) return now;
      if (conns.get(tool.serverId) !== c) return reply(false, `The MCP server that has ${name} was turned off or changed in the settings before the call was sent, so it did not run.`);
    }
    const r = await c.client.callTool(tool.original, args, settings.callTimeoutSec * 1000, signal);
    return reply(!r.isError, resultToText(r));
  } catch (e) {
    // a call its page gave up says nothing of the server
    if (!signal.aborted && e instanceof McpError && (e.kind === "network" || e.kind === "lost" || e.kind === "http")) c.status = "error";
    return reply(false, `${e instanceof Error ? e.message : String(e)}${advice(e)}`, false, e);
  } finally {
    done?.();
  }
}

// ---------------------------------------------------------------------------------------------------------
// The performance log (content/perf.ts): its last lines stay in chrome.storage.session for the options page, and
// local-mcp-bridge-server gets them for its perf.log. Other MCP servers get nothing of it.

/** The matching server, by the name it gives. */
const BRIDGE_SERVER = "local-mcp-bridge-server";
const PERF_MAX_CHARS = 100_000;
const PERF_MAX_LINES = 50;
const PERF_MAX_LINE = 2000;
const PERF_RETRY_MS = 60_000;
/** Lines that wait for the server at most; older ones are kept in the browser only. */
const PERF_MAX_WAITING = 500;
/** One batch after the other: two tabs must not overwrite each other's lines. */
let perfQueue: Promise<void> = Promise.resolve();
/** Lines for the server, and whether a post is under way (a server that does not answer must not hold the
 * lines of the options page, or pile up posts). */
let perfWaiting: string[] = [];
let perfPosting = false;

function takePerf(lines: unknown): void {
  if (!Array.isArray(lines)) return;
  const clean = lines
    .filter((l): l is string => typeof l === "string")
    .slice(0, PERF_MAX_LINES)
    .map((l) => l.replace(/[\r\n]+/g, " ").slice(0, PERF_MAX_LINE));
  if (!clean.length) return;
  perfQueue = perfQueue.then(() => keepPerf(clean)).catch(failed("Could not keep the performance log."));
}

async function keepPerf(lines: string[]): Promise<void> {
  const settings = await loadSettings();
  if (!settings.perfLog) return;
  const all = [...(((await chrome.storage.session.get(PERF_LINES_KEY))[PERF_LINES_KEY] as string[] | undefined) ?? []), ...lines];
  let chars = all.reduce((n, l) => n + l.length + 1, 0);
  let drop = 0;
  while (chars > PERF_MAX_CHARS) chars -= all[drop++].length + 1;
  await chrome.storage.session.set({ [PERF_LINES_KEY]: all.slice(drop) });
  perfWaiting.push(...lines);
  if (perfWaiting.length > PERF_MAX_WAITING) perfWaiting = perfWaiting.slice(-PERF_MAX_WAITING);
  if (!perfPosting) void postWaiting(settings);
}

/** Posts what waits, and what came meanwhile; lines the server did not take stay in the browser only. */
async function postWaiting(settings: Settings): Promise<void> {
  perfPosting = true;
  try {
    while (perfWaiting.length) {
      const lines = perfWaiting;
      perfWaiting = [];
      const server = await sendPerf(settings, lines);
      await chrome.storage.session.set({ [PERF_SERVER_KEY]: server });
      if (!server.ok) {
        if (server.why === "error") problemOnce(`The server did not take the performance log: ${server.error ?? "error"}`);
        break;
      }
    }
  } catch (e) {
    problem("Could not pass on the performance log.", e);
  } finally {
    perfPosting = false;
  }
}

/** The options page's Clear: in the queue, so that a batch being kept does not bring the old lines back. */
function clearPerf(): Promise<void> {
  perfQueue = perfQueue.then(() => chrome.storage.session.remove(PERF_LINES_KEY)).catch(failed("Could not clear the performance log."));
  return perfQueue;
}

async function sendPerf(settings: Settings, lines: string[]): Promise<PerfServer> {
  // a service worker that started anew has no connection yet: it connects (and does not list the tools again
  // for each batch after that)
  if (!conns.size) await sync(settings, false);
  let status: PerfServer = { ok: false, why: "none" };
  for (const c of live()) {
    if (c.info?.serverInfo?.name !== BRIDGE_SERVER) continue;
    const got = await postPerf(c, lines);
    if (!status.ok) status = got;
  }
  return status;
}

async function postPerf(c: Conn, lines: string[]): Promise<PerfServer> {
  if (c.perfMissingAt && Date.now() - c.perfMissingAt < PERF_RETRY_MS) return { ok: false, why: "old" };
  try {
    const res = await fetch(new URL("perf", c.config.url), {
      method: "POST",
      headers: { ...headersFor(c.config), "content-type": "text/plain; charset=utf-8" },
      body: `${lines.join("\n")}\n`,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return { ok: true, file: (await res.text()).trim().slice(0, 500) };
    await res.body?.cancel();
    if (res.status !== 404) return { ok: false, why: "error", error: `HTTP ${res.status}` };
    c.perfMissingAt = Date.now();
    return { ok: false, why: "old" };
  } catch (e) {
    return { ok: false, why: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * One after the other: what is kept for all tabs in one entry of the storage is read, changed and written again, and two
 * tabs at the same moment would each write over what the other did.
 */
let tabsQueue: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const done = tabsQueue.then(change);
  tabsQueue = done.catch(() => undefined);
  return done;
}

// ---------------------------------------------------------------------------------------------------------
// Tabs where programs on the computer may write (shared/answer.ts): only where the user said so on the page, until
// they take it back, the bridge goes off in the tab, or the tab is closed. Kept here and not on the page, where a
// script of the page could say so itself.

const PROGRAM_TABS_KEY = "programTabs";
/** Names this browser session in the ids of its chats: two browsers may have tabs of the same number. */
const BROWSER_KEY = "browserId";

async function programTabs(): Promise<number[]> {
  return ((await chrome.storage.session.get(PROGRAM_TABS_KEY))[PROGRAM_TABS_KEY] as number[] | undefined) ?? [];
}

const keepIdle = (tabId: number) =>
  Promise.all([
    chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: idleWhileHidden }),
    chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: framesOnEvent, args: [FRAMES_EVENT] }),
  ]).catch(failed("The page may not send or end the messages of programs while nobody looks at it."));

async function letPrograms(tabId: number, on: boolean): Promise<void> {
  const changed = await inTurn(async () => {
    const tabs = await programTabs();
    if (tabs.includes(tabId) === on) return false;
    await chrome.storage.session.set({ [PROGRAM_TABS_KEY]: on ? [...tabs, tabId] : tabs.filter((t) => t !== tabId) });
    return true;
  });
  if (!changed) return;
  if (on) await keepIdle(tabId);
  // a tab Chrome throws out of memory comes back as another tab, where the bridge is off; a closed one has nothing to set
  await chrome.tabs.update(tabId, { autoDiscardable: !on }).catch(() => undefined);
}

const chatId = (tabId: number): Promise<string> =>
  inTurn(async () => {
    let browser = (await chrome.storage.session.get(BROWSER_KEY))[BROWSER_KEY] as string | undefined;
    if (!browser) {
      browser = crypto.randomUUID().slice(0, 4);
      await chrome.storage.session.set({ [BROWSER_KEY]: browser });
    }
    return `${browser}-${tabId}`;
  });

const NOTHING_CAME: CallToolResult = { content: [{ type: "text", text: "{}" }] };

/** The endpoint for answers of the server `id`, with the settings as they are at each call. */
function answerServer(id: string, tabId: number): AnswerServer {
  let client: McpClient | undefined;
  let made = "";
  return {
    async call(tool, args, timeoutMs, signal) {
      const settings = await loadSettings();
      const cfg = settings.enabled ? settings.servers.find((s) => s.id === id && s.enabled) : undefined;
      if (!cfg) throw new Error("The server is turned off or gone from the settings.");
      // why there is no answer still gets to the program after the user turned it off
      if (tool === "wait_for_message" && args.leaving !== true && !(await programTabs()).includes(tabId)) throw new Error("Programs may not write in this tab.");
      if (!client || made !== identity(cfg)) {
        // a worker that started anew has no connection yet
        if (!conns.get(id)?.info) await sync(settings, false);
        const url = answerUrl(cfg.url, conns.get(id)?.info?.capabilities);
        if (!url) throw new McpError("network", conns.get(id)?.error ?? "The server takes no answers for programs.");
        client = new McpClient({ url, headers: headersFor(cfg) });
        made = identity(cfg);
      }
      const at = client;
      const call = (a: Record<string, unknown>, ms: number, s?: AbortSignal) => at.callTool(tool, a, ms, s);
      const chat = String(args.chat);
      const all = turnsAt(cfg.url);
      if (args.leaving === true) all.leave(chat);
      if (tool !== "wait_for_message" || args.leaving === true) return call(args, timeoutMs, signal);
      const longest = Number(args.wait_seconds) * 1000;
      const turn = await all.wait(chat, longest, signal);
      try {
        return await call({ ...args, wait_seconds: turn.ms / 1000 }, timeoutMs - longest + turn.ms, signal ? AbortSignal.any([signal, turn.signal]) : turn.signal);
      } catch (e) {
        // its place was needed: as if the wait had ended with nothing, and the page asks again
        if (turn.signal.aborted && !signal?.aborted) return NOTHING_CAME;
        throw e;
      } finally {
        turn.done();
      }
    },
  };
}

function onAnswerPort(port: chrome.runtime.Port): void {
  const tab = port.sender?.tab?.id;
  if (tab === undefined) return port.disconnect();
  let answerer: Answerer | undefined;
  let gone = false;
  const early: AnswerRequest[] = [];
  port.onMessage.addListener((msg: AnswerRequest) => void (answerer ? answerer.take(msg) : early.push(msg)));
  port.onDisconnect.addListener(() => {
    gone = true;
    answerer?.close();
  });
  void chatId(tab)
    .then((chat) => {
      if (gone) return;
      const site = port.sender?.origin ? new URL(port.sender.origin).host : "";
      answerer = new Answerer(chat, site, answerServer(port.name.slice(ANSWER_PORT.length), tab), {
        post: (e) => {
          if (!gone) port.postMessage(e);
        },
      });
      for (const msg of early) answerer.take(msg);
    })
    .catch(failed("Could not wait for the messages of programs."));
}

// ---------------------------------------------------------------------------------------------------------
// Turning the bridge on and off per tab. A click on the extension's icon gives the extension that one tab
// (activeTab), and the page script goes in there; another click takes it out. The tab stays on through
// reloads on the same site; another site, or closing the tab, ends it.

const ACTIVE_KEY = "activeTabs";

/** Tabs with the bridge on, and the site (origin) it was turned on for. */
async function activeTabs(): Promise<Record<string, string>> {
  return ((await chrome.storage.session.get(ACTIVE_KEY))[ACTIVE_KEY] as Record<string, string> | undefined) ?? {};
}

const keepActive = (tabId: number, origin: string | null): Promise<void> =>
  inTurn(async () => {
    const { [tabId]: before, ...others } = await activeTabs();
    if (origin ? before === origin : before === undefined) return;
    await chrome.storage.session.set({ [ACTIVE_KEY]: origin ? { ...others, [tabId]: origin } : others });
  });

async function mark(tabId: number, origin: string | null): Promise<void> {
  if (!origin) await letPrograms(tabId, false);
  await keepActive(tabId, origin);
  await chrome.action.setBadgeText({ tabId, text: origin ? "ON" : "" }).catch(() => undefined);
  if (origin) await chrome.action.setBadgeBackgroundColor({ tabId, color: "#188038" }).catch(() => undefined);
}

/** The page script is running in the tab. */
async function running(tabId: number): Promise<boolean> {
  try {
    return (await chrome.tabs.sendMessage<TabRequest, string>(tabId, { type: "ping" })) === "pong";
  } catch {
    return false;
  }
}

/** Puts the page script into the tab, when the tab shows `origin` (any site when not given); returns the site, or
 * null when the tab shows another one. */
async function inject(tabId: number, origin?: string): Promise<string | null> {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.origin });
  const site = String(r?.result ?? "");
  if (origin !== undefined && site !== origin) return null;
  if ((await programTabs()).includes(tabId)) await keepIdle(tabId);
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  return site;
}

async function turnOff(tabId: number): Promise<void> {
  await chrome.tabs.sendMessage<TabRequest, boolean>(tabId, { type: "deactivate" }).catch(() => undefined);
  await mark(tabId, null);
}

/** On where it is off, off where it is on; returns the new state. */
async function toggleTab(tabId: number): Promise<boolean> {
  if (await running(tabId)) {
    await turnOff(tabId);
    return false;
  }
  await mark(tabId, await inject(tabId));
  return true;
}

// the tests turn tabs on this way (they cannot click the toolbar)
if (TEST_BUILD) (globalThis as { gmbToggleTab?: typeof toggleTab }).gmbToggleTab = toggleTab;

chrome.action.onClicked.addListener((tab) => {
  if (tab.id !== undefined) void toggleTab(tab.id).catch(failed(`Could not turn the bridge on or off in the tab ${tab.url ?? tab.id}.`));
});

/** What the tab shows: Chrome's page for a site that cannot be reached, or a page, and whether it is still loading. */
async function pageOf(tabId: number): Promise<"error" | { origin: string; loading: boolean } | null> {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: () => [location.origin, document.readyState] });
    return { origin: String(r?.result?.[0]), loading: r?.result?.[1] === "loading" };
  } catch (e) {
    return /error page/i.test(String(e)) ? "error" : null;
  }
}

const LOOK_MS = 5000;
/** A page still loading after this long is one whose connection broke off: it stays so for good. */
const LOADS_MS = 45_000;
/** For so long a page is waited for ... */
const COMES_MS = 15 * 60_000;
/** ... and one that loads only half, with so many reloads. */
const RELOADS = 5;
const awaited = new Set<number>();

/**
 * A tab open to programs is loaded: where the network breaks off meanwhile, it shows an error page, or half of the
 * page, and stays so, and nobody may be there to load it again. It is, again and again until it comes: that is the only
 * way to learn whether the site is there, since Gemini has its answers kept from other sites and extensions
 * (Cross-Origin-Resource-Policy). Chrome does so too, after longer and longer times (half a minute, a minute, 5 minutes).
 */
async function comesBack(tabId: number): Promise<void> {
  if (awaited.has(tabId)) return;
  awaited.add(tabId);
  try {
    const until = Date.now() + COMES_MS;
    let since = Date.now();
    let reloads = 0;
    let halves = 0;
    // each look at the tab keeps the worker alive too
    while (Date.now() < until && (await programTabs()).includes(tabId)) {
      await new Promise((r) => setTimeout(r, LOOK_MS));
      const origin = (await activeTabs())[tabId];
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!origin || !tab || (tab.status === "complete" && (await running(tabId)))) return;
      const page = await pageOf(tabId);
      if (page === null || (page !== "error" && page.origin !== origin)) return;
      // an error page that is being loaded again is one till the site answers
      if ((page !== "error" || tab.status === "loading") && Date.now() - since < LOADS_MS) continue;
      if (page !== "error" && !page.loading) return;
      if (!navigator.onLine) continue;
      if (page !== "error" && ++halves > RELOADS) return;
      if (!reloads++) problem(`The page of a tab open to programs did not come (${origin}): it is loaded again until it does.`);
      since = Date.now();
      await chrome.tabs.reload(tabId);
    }
  } catch (e) {
    problem("Could not see to it that the page of a tab open to programs comes back.", e);
  } finally {
    awaited.delete(tabId);
  }
}
// the worker may have been ended while it waited for one
void programTabs().then((tabs) => tabs.forEach((t) => void comesBack(t)));

// a page that loaded anew has lost the script: on the same site it goes in again
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") void comesBack(tabId);
  if (info.status !== "complete") return;
  void (async () => {
    const origin = (await activeTabs())[tabId];
    if (!origin) return;
    if (await running(tabId)) {
      // the page changed its address only (a chat app does that): the script is still there
      await chrome.action.setBadgeText({ tabId, text: "ON" }).catch(() => undefined);
      return;
    }
    try {
      await mark(tabId, await inject(tabId, origin));
    } catch (e) {
      // not there yet: the script goes in when the page is loaded again, by the user, by Chrome or by comesBack()
      if (awaited.has(tabId) || (await pageOf(tabId)) === "error") return;
      problem(`Could not start the bridge again after the tab loaded anew (${origin}): it is off there now.`, e);
      await mark(tabId, null);
    }
  })().catch(failed("Could not start the bridge again after a tab loaded anew."));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void letPrograms(tabId, false).catch(failed("Could not forget that programs may write in a closed tab."));
  void keepActive(tabId, null).catch(failed("Could not forget a closed tab."));
});

chrome.runtime.onMessage.addListener((msg: Request, sender, sendResponse) => {
  if (msg.type === "turnOff") {
    if (sender.tab?.id !== undefined) void turnOff(sender.tab.id).catch(failed("Could not turn the bridge off in the tab."));
    return false;
  }
  if (msg.type === "programs") {
    const tab = sender.tab?.id;
    if (tab === undefined) return false;
    (msg.on === undefined ? programTabs().then((tabs) => tabs.includes(tab)) : letPrograms(tab, msg.on).then(() => msg.on)).then(sendResponse, (e: unknown) => {
      problem("Could not keep whether programs may write in the tab.", e);
      sendResponse(false);
    });
    return true;
  }
  if (msg.type === "getState") {
    getState(msg.refresh === true, msg.hidden === true).then(sendResponse, (e: unknown) => {
      problem("Could not list the tools.", e);
      sendResponse({ error: String(e) });
    });
    return true;
  }
  if (msg.type === "alwaysAllow") {
    // from a card on a chat page, not from anywhere else
    if (!sender.tab) {
      problem('"Always allow" did not come from a tab with the bridge on: not kept.');
      sendResponse(false);
      return false;
    }
    updateSettings((s) => alwaysAllow(s, msg.tool)).then(
      () => sendResponse(true),
      (e: unknown) => {
        problem(`Could not keep "Always allow" for ${msg.tool.name}.`, e);
        sendResponse(false);
      },
    );
    return true;
  }
  // the extension's own pages (the options page, also when it is open in a tab) and the page scripts
  const ownPage = sender.url?.startsWith(chrome.runtime.getURL("")) === true;
  if (msg.type === "perf") {
    if (sender.tab && !ownPage) takePerf(msg.lines);
    return false;
  }
  if (msg.type === "perfClear") {
    if (!ownPage) return false;
    void clearPerf().then(() => sendResponse(true));
    return true;
  }
  if (msg.type === "openOptions") void chrome.runtime.openOptionsPage().catch(failed("Could not open the options page."));
  return false;
});

// A call goes over a port: the page pings it while the call runs (each message keeps this worker alive for long
// calls), and closing the tab aborts the call.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name.startsWith(ANSWER_PORT)) return onAnswerPort(port);
  if (port.name !== "call") return;
  const ctrl = new AbortController();
  port.onDisconnect.addListener(() => ctrl.abort());
  port.onMessage.addListener((msg: PortRequest) => {
    if (msg.type !== "call") return;
    const send = (r: CallReply) => {
      try {
        port.postMessage(r);
      } catch (e) {
        problem(`The result of ${msg.tool} could not be passed to the page (it went away).`, e);
      }
    };
    callTool(msg.tool, msg.arguments ?? {}, msg.approved, ctrl.signal).then(send, (e: unknown) => {
      problem(`${msg.tool} failed in the extension.`, e);
      send({ ok: false, text: `The extension failed: ${String(e)}`, durationMs: 0 });
    });
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") void chrome.runtime.openOptionsPage().catch(failed("Could not open the options page."));
});
