// One call from the page to the service worker, over a port of its own: pinged while the call runs (each message
// keeps the worker alive through a long call), dropped on abort (which stops the call there).

import type { CallReply, PortRequest, ToolId } from "../shared/config.ts";

/** A reply for a call that did not get an answer; `text` tells the AI what happened and what to do. */
export const notRun = (text: string): CallReply => ({ ok: false, text, durationMs: 0 });

const CANCELLED = "Cancelled: the user left the conversation or turned the tools off.";
const NOT_PASSED = (e: unknown) => `The call could not be passed to the browser extension (${String(e)}), so it did not run. Call it once more; if that fails too, tell the user to reload this page.`;
const PING_MS = 20_000;

export function callOverPort(tool: string, args: Record<string, unknown>, approved: ToolId | undefined, signal: AbortSignal): Promise<CallReply> {
  if (signal.aborted) return Promise.resolve(notRun(CANCELLED));
  return new Promise((resolve) => {
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: "call" });
    } catch (e) {
      resolve(notRun(NOT_PASSED(e)));
      return;
    }
    const post = (m: PortRequest) => port.postMessage(m);
    let done = false;
    const ping = setInterval(() => {
      try {
        post({ type: "ping" });
      } catch {
        // the disconnect handler reports it
      }
    }, PING_MS);
    const finish = (r: CallReply) => {
      if (done) return;
      done = true;
      clearInterval(ping);
      signal.removeEventListener("abort", onAbort);
      try {
        port.disconnect();
      } catch {
        // gone already
      }
      resolve(r);
    };
    const onAbort = () => finish(notRun(CANCELLED));
    signal.addEventListener("abort", onAbort, { once: true });
    port.onMessage.addListener((m: CallReply) => finish(m));
    port.onDisconnect.addListener(() => finish(notRun("The browser extension stopped during the call: it may or may not have run. Check what it did before you call it again.")));
    try {
      post({ type: "call", tool, arguments: args, approved });
    } catch (e) {
      finish(notRun(NOT_PASSED(e)));
    }
  });
}
