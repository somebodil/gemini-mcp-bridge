// Settings kept in chrome.storage.local, and the messages between the page and the service worker.

import type { ToolInfo } from "./protocol.ts";

export type Policy = "ask" | "auto" | "off";
/** How a tool without a setting runs: by itself. "Ask" and "Off" are the user's choice, tool by tool. */
export const DEFAULT_POLICY: Policy = "auto";

export interface ServerConfig {
  id: string;
  name: string;
  url: string;
  /** Sent as `Authorization: Bearer <token>` when not empty. */
  token: string;
  enabled: boolean;
}

/** What a chat page needs of the settings. */
interface Behavior {
  /** Send the results to Gemini by itself; off: the results wait in the input box for the user to send. */
  autoSend: boolean;
  /** Characters of tool output per results message. */
  maxResultChars: number;
  /** Messages of programs (shared/answer.ts) that go into a chat one after the other, till the user does something there. */
  maxProgramMessages: number;
}

export interface Settings extends Behavior {
  enabled: boolean;
  servers: ServerConfig[];
  /** Per tool of a server (policyKey in tools.ts): the choice made for that very tool, whatever name it goes by now. */
  toolPolicies: Record<string, Policy>;
  /** Per exposed tool name: for a tool without an entry of its own. One with neither runs by itself (DEFAULT_POLICY). */
  policies: Record<string, Policy>;
  callTimeoutSec: number;
  /** The performance log (content/perf.ts): off unless the user turns it on. */
  perfLog: boolean;
}

export const DEFAULT_URL = "http://127.0.0.1:7341/mcp";

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  servers: [{ id: "local", name: "local", url: DEFAULT_URL, token: "", enabled: true }],
  toolPolicies: {},
  policies: {},
  autoSend: true,
  maxResultChars: 20000,
  maxProgramMessages: 20,
  callTimeoutSec: 300,
  perfLog: false,
};

const KEY = "settings";

export async function loadSettings(): Promise<Settings> {
  const got = (await chrome.storage.local.get(KEY))[KEY] as Partial<Settings> | undefined;
  return normalizeSettings(got);
}

/** Applies one change to the settings as they are stored now (others may have changed them meanwhile). */
export async function updateSettings(change: (s: Settings) => void): Promise<Settings> {
  const fresh = await loadSettings();
  change(fresh);
  const s = normalizeSettings(fresh);
  await chrome.storage.local.set({ [KEY]: s });
  return s;
}

const POLICIES = new Set<unknown>(["ask", "auto", "off"]);

/** The entries of a stored record that say a policy. */
function policiesIn(stored: unknown): Record<string, Policy> {
  const policies: Record<string, Policy> = {};
  if (typeof stored === "object" && stored) for (const [k, v] of Object.entries(stored)) if (POLICIES.has(v)) policies[k] = v as Policy;
  return policies;
}

export function normalizeSettings(got: Partial<Settings> | undefined): Settings {
  const s = { ...DEFAULT_SETTINGS, ...(got ?? {}) };
  const num = (v: unknown, d: number, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d);
  return {
    enabled: s.enabled !== false,
    servers: Array.isArray(s.servers)
      ? s.servers
          .filter((x) => x && typeof x.url === "string")
          .map((x, i) => ({
            id: typeof x.id === "string" && x.id ? x.id : `s${i}`,
            name: typeof x.name === "string" && x.name.trim() ? x.name.trim() : `server${i + 1}`,
            url: x.url.trim(),
            token: typeof x.token === "string" ? x.token.trim() : "",
            enabled: x.enabled !== false,
          }))
      : DEFAULT_SETTINGS.servers,
    toolPolicies: policiesIn(s.toolPolicies),
    policies: policiesIn(s.policies),
    autoSend: s.autoSend !== false,
    maxResultChars: num(s.maxResultChars, DEFAULT_SETTINGS.maxResultChars, 1000, 200000),
    maxProgramMessages: num(s.maxProgramMessages, DEFAULT_SETTINGS.maxProgramMessages, 1, 1000),
    callTimeoutSec: num(s.callTimeoutSec, DEFAULT_SETTINGS.callTimeoutSec, 5, 3600),
    perfLog: s.perfLog === true,
  };
}

/** The extension asks only for 127.0.0.1 and localhost: these are the URLs it can reach. */
export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------
// State the service worker reports

export interface ServerState {
  id: string;
  name: string;
  url: string;
  status: "off" | "connecting" | "ok" | "error";
  error?: string;
  /** The server answered, but refused the token (HTTP 401 or 403): it runs, the token in the options is wrong. */
  refused?: boolean;
  toolCount: number;
  serverName?: string;
  /** It takes the answers of a chat to programs (shared/answer.ts). */
  answers?: boolean;
}

export interface ExposedTool extends ToolInfo {
  /** Name of the tool on its server (the exposed name differs only when two servers have the same tool). */
  original: string;
  /** The name it has then: the server's name in front. */
  fullName: string;
  serverId: string;
  policy: Policy;
}

/** What says which tool it is: its place on its server, and the names it goes by. */
export type ToolId = Pick<ExposedTool, "serverId" | "original" | "name" | "fullName">;

export interface BridgeState {
  enabled: boolean;
  servers: ServerState[];
  /** Tools Gemini is told about: those not turned off. */
  tools: ExposedTool[];
  /** Tools turned off in the options, listed there so that they can be turned on again (asked for with `hidden`). */
  hiddenTools: ExposedTool[];
  notes: string[];
  behavior: Behavior;
  perfLog: boolean;
}

export type Request =
  /** `hidden`: with the tools turned off (the options page lists them; a chat page has no use for them). */
  | { type: "getState"; refresh?: boolean; hidden?: boolean }
  /** "Always allow" on a card: the tool runs without asking from now on, in every tab (its policy becomes "auto"). */
  | { type: "alwaysAllow"; tool: ToolId }
  | { type: "openOptions" }
  /** From the page script: turn the bridge off in its own tab. */
  | { type: "turnOff" }
  /** From the page script: whether programs may write in its tab (answered with a boolean); with `on`, from now on or no more. */
  | { type: "programs"; on?: boolean }
  /** From the page script: lines of the performance log. */
  | { type: "perf"; lines: string[] }
  /** From the options page: forget the lines of the performance log. */
  | { type: "perfClear" };

/** The event on which a page's held animation frames run (src/background/idle.ts), sent by the page script. */
export const FRAMES_EVENT = "gmb-frames";

/** The performance log in chrome.storage.session: its last lines, and whether the server took them. */
export const PERF_LINES_KEY = "perfLines";
export const PERF_SERVER_KEY = "perfServer";
export type PerfServer = { ok: true; file: string } | { ok: false; why: "none" | "old" | "error"; error?: string };

/** From the service worker to a tab's page script: "ping" is answered "pong"; "deactivate" stops it. */
export type TabRequest = { type: "ping" } | { type: "deactivate" };

/** `approved`: the user pressed Run for this very call, of this very tool. The service worker runs an "ask" tool only then. */
export type PortRequest = { type: "call"; tool: string; arguments: Record<string, unknown>; approved?: ToolId } | { type: "ping" };

/** The answer to a call. `needsApproval`: the tool is "ask" (the page's list was out of date); nothing ran. */
export interface CallReply {
  ok: boolean;
  text: string;
  durationMs: number;
  needsApproval?: boolean;
}
