// Which tools Gemini sees, under which names, and how each may run.

import { DEFAULT_POLICY, type ExposedTool, type Policy, type Settings, type ToolId } from "./config.ts";
import type { ToolInfo } from "./protocol.ts";

type Policies = Pick<Settings, "toolPolicies" | "policies">;

interface ServerTools {
  id: string;
  name: string;
  tools: ToolInfo[];
}

/**
 * Tool names as Gemini sees them: the server's own name, with the server's name in front only when two servers
 * share it. "off" ones are not shown to Gemini.
 */
export function exposeTools(servers: ServerTools[], settings: Policies): { visible: ExposedTool[]; hidden: ExposedTool[] } {
  const count = new Map<string, number>();
  for (const s of servers) for (const t of s.tools) count.set(t.name, (count.get(t.name) ?? 0) + 1);
  const visible: ExposedTool[] = [];
  const hidden: ExposedTool[] = [];
  for (const s of servers) {
    for (const t of s.tools) {
      const fullName = `${s.name}__${t.name}`;
      const id: ToolId = { serverId: s.id, original: t.name, name: (count.get(t.name) ?? 0) > 1 ? fullName : t.name, fullName };
      const policy = policyOf(settings, id);
      (policy === "off" ? hidden : visible).push({ ...t, ...id, policy });
    }
  }
  return { visible, hidden };
}

/** The message for a tool Gemini named that does not exist. */
export function noSuchTool(name: string, available: string[]): string {
  if (!available.length) return `There is no tool named "${name}", and no tool is available now: the MCP server may not be connected. Do not call again: tell the user.`;
  return `There is no tool named "${name}". Available tools: ${available.join(", ")}. Call one of these, with its name exactly as written here.`;
}

/** A value the record holds itself: a tool may be named "toString" or "constructor", which every object inherits. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** One tool of one server, whatever names it goes by. */
export const sameTool = (a: ToolId, b: ToolId): boolean => a.serverId === b.serverId && a.original === b.original;

/** The tool's entry in `toolPolicies`: the same however many servers have a tool of its name. */
const policyKey = (tool: ToolId) => `${tool.serverId}\n${tool.original}`;

/**
 * How a tool runs by the settings: as set for this very tool, else for a name it goes by, else DEFAULT_POLICY. Its
 * name changes when a server with a tool of the same name comes or goes, and "Ask" or "Off" must not get lost with
 * it: the choice for its other name counts too. The full name is this server's alone; the short one may have been
 * another server's, so of the two the stricter counts while the tool goes by the short one.
 */
export function policyOf(settings: Policies, tool: ToolId): Policy {
  const kept = own(settings.toolPolicies, policyKey(tool));
  if (kept) return kept;
  const full = own(settings.policies, tool.fullName);
  if (full && tool.name === tool.fullName) return full;
  const short = own(settings.policies, tool.original);
  return (["off", "ask", "auto"] as const).find((p) => p === full || p === short) ?? DEFAULT_POLICY;
}

/** Keeps how a tool runs: for the tool, and for its name of now (a server removed and added again has a new id). */
export function setPolicy(settings: Policies, tool: ToolId, policy: Policy): void {
  settings.toolPolicies[policyKey(tool)] = policy;
  settings.policies[tool.name] = policy;
}

/** "Always allow" pressed on a card: the tool is "Auto" from now on. An "Off" tool stays off: it was turned off after its card showed. */
export function alwaysAllow(settings: Policies, tool: ToolId): void {
  if (policyOf(settings, tool) !== "off") setPolicy(settings, tool, "auto");
}
