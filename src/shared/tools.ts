// Which tools Gemini sees, under which names, and how each may run.

import { DEFAULT_POLICY, type ExposedTool, type Policy } from "./config.ts";
import type { ToolInfo } from "./protocol.ts";

interface ServerTools {
  id: string;
  name: string;
  tools: ToolInfo[];
}

/**
 * Tool names as Gemini sees them: the server's own name, with the server's name in front only when two servers
 * share it. A tool without a policy runs by itself (DEFAULT_POLICY); "off" ones are not shown to Gemini.
 */
export function exposeTools(servers: ServerTools[], policies: Record<string, Policy>): { visible: ExposedTool[]; hidden: ExposedTool[] } {
  const count = new Map<string, number>();
  for (const s of servers) for (const t of s.tools) count.set(t.name, (count.get(t.name) ?? 0) + 1);
  const visible: ExposedTool[] = [];
  const hidden: ExposedTool[] = [];
  for (const s of servers) {
    for (const t of s.tools) {
      const name = (count.get(t.name) ?? 0) > 1 ? `${s.name}__${t.name}` : t.name;
      const tool: ExposedTool = { ...t, name, original: t.name, serverId: s.id, policy: policyOf(policies, name) };
      (tool.policy === "off" ? hidden : visible).push(tool);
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
export function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** How a tool runs by the settings: its own policy, else DEFAULT_POLICY. */
export function policyOf(policies: Record<string, Policy>, tool: string): Policy {
  return own(policies, tool) ?? DEFAULT_POLICY;
}

/** "Always allow" pressed on a card: the tool is "Auto" from now on. An "Off" tool stays off: it was turned off after its card showed. */
export function alwaysAllow(policies: Record<string, Policy>, tool: string): void {
  if (own(policies, tool) === "off" || tool === "__proto__") return;
  policies[tool] = "auto";
}
