// What gemini.google.com does with programs' messages in a tab nobody looks at, against the mock: it draws no more
// than the start of an answer, and its dialogs do not close. And a message that is longer than its input box takes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Page } from "playwright";
import { Asking } from "./asking.ts";
import { asGemini, auto, startHarness, type Harness } from "./harness.ts";

let h: Harness;
const asking = new Asking();
const MOCK = readFileSync(join(import.meta.dirname, "mock-gemini.html"), "utf8");

before(async () => {
  h = await startHarness({ asking });
  await h.context.route("https://gemini.google.com/**", asGemini(MOCK));
  await h.setSettings(auto("run_command"));
});
after(async () => {
  await h?.close();
});

const sent = (p: Page) => p.evaluate(() => (window as unknown as { __sent: string[] }).__sent);

/** A tab of the mock, open to programs. */
async function withPage(opts: object, replies: string[], fn: (p: Page) => Promise<void>): Promise<void> {
  const p = await h.context.newPage();
  try {
    await p.addInitScript(([o, r]) => Object.assign(window, { __opts: o, __replies: r }), [opts, replies] as const);
    await p.goto("https://gemini.google.com/app");
    await h.toggle(p);
    await p.waitForFunction(() => document.querySelector("gmb-status")?.shadowRoot?.textContent?.includes("tools"));
    await p.locator("gmb-status .pill").click();
    await p.locator("gmb-status input[data-switch=programs]").click();
    await p.locator("gmb-status button.programs").waitFor();
    await fn(p);
  } finally {
    await p.close();
  }
}

describe("a program asks a Gemini nobody looks at", () => {
  it("gets all of an answer of which the page shows the start only", () =>
    withPage({ pending: true }, ["The start.\n```py\nprint(1)\n```\nThe end."], async (p) => {
      const { text } = await asking.ask("Go on");
      assert.match(text, /^The start\.[^]*print\(1\)[^]*The end\.$/);
      assert.equal(await p.locator("[data-gmb-whole]").count(), 0);
      assert.equal(await p.getByText("The end.").isVisible(), false, "the page is as it was");
    }));

  it("has the tool run that the part not shown calls, also where the call is in no code block", () => {
    const call = (word: string) => JSON.stringify({ mcp_call: { tool: "run_command", arguments: { command: `echo ${word}` } } });
    return withPage({ pending: true }, [`I look.\n\`\`\`json\n${call("out-one")}\n\`\`\``, "First.\n```txt\nx\n```\n" + call("out-two"), "Done.\n```txt\nx\n```\nAll of it."], async (p) => {
      assert.match((await asking.ask("Look")).text, /All of it\.$/);
      const s = await sent(p);
      assert.equal(s.length, 3);
      assert.match(s[1], /out-one/);
      assert.match(s[2], /out-two/);
    });
  });

  it("sends the first message of a page that waits for an idle moment, which Chrome gives no hidden tab, once, also after the page was loaded anew", () =>
    withPage({ lazy: true }, ["An answer."], async (p) => {
      for (const again of [false, true]) {
        if (again) {
          await p.reload();
          await p.locator("gmb-status button.programs").waitFor();
        }
        assert.deepEqual(await asking.ask("Hi"), { text: "An answer.", isError: false });
        assert.equal((await sent(p)).length, 1);
      }
    }));

  it("opens the address of a new chat where the page's question stays open after the yes", () =>
    withPage({ newChat: "asks on" }, ["An answer."], async (p) => {
      await asking.ask("The first");
      assert.deepEqual(await asking.ask("In a new one", "Claude Code", true), { text: "An answer.", isError: false });
      assert.equal(await p.locator("user-query").count(), 1);
      assert.equal((await sent(p)).length, 1);
    }));
});

describe("the text of an answer", () => {
  it("has the terms that Gemini makes buttons of in the middle of a sentence, and none of its other buttons", () => {
    const term = (word: string) => `<response-element><expansion-link><button type="button"><span>${word}</span><sup aria-hidden="true">?</sup></button></expansion-link></response-element>`;
    const html = `<p>It is a stepped ${term("Fresnel lens")}, no more.<sup><button>1</button></sup></p><ul><li>One ${term("lamp")}</li></ul><div>Go on: <button>Ask for more</button></div><p><button>Show the sources</button></p>`;
    return withPage({}, [html], async () => {
      assert.equal((await asking.ask("What is it?")).text, "It is a stepped Fresnel lens, no more.\n\n- One lamp\n\nGo on:");
    });
  });
});

describe("a message longer than the page's input box takes", () => {
  it("is not sent, not even its start, and the program is told how much goes in; the next one is answered", () =>
    withPage({ takes: 20_000 }, ["Fine."], async (p) => {
      const r = await asking.ask(`${"a line of a log\n".repeat(2000)}The end`);
      assert.equal(r.isError, true);
      assert.match(r.text, /^Not sent: the message is too long[^]*about 20,000 characters/);
      assert.deepEqual(await sent(p), []);
      assert.equal((await asking.ask("Short")).text, "Fine.");
    }));
});

describe("a conversation in which Gemini does not go on as it should", () => {
  it("is not said to wait for the user where nobody writes", async () => {
    // heard in the worker: it was said for a moment only, and got to the server now and then
    await h.worker.evaluate(() => {
      const said: string[] = ((globalThis as unknown as { __said: string[] }).__said = []);
      chrome.runtime.onConnect.addListener((p) => p.onMessage.addListener((m: { type: string; state?: string; waitsFor?: string }) => void (m.type === "state" && said.push(`${m.state} for ${m.waitsFor}`))));
    });
    await withPage({}, ["First.", "Second."], async () => {
      for (const q of ["One", "Two"]) await asking.ask(q);
      const said = await h.worker.evaluate(() => (globalThis as unknown as { __said: string[] }).__said);
      assert.ok(said.includes("answering for undefined"), said.join());
      assert.ok(!said.some((s) => s.endsWith("for user")), said.join());
    });
  });

  it("is told soon when Gemini gives no answer, and can ask again", () =>
    withPage({}, ["First.", "(none)", "Second."], async (p) => {
      assert.equal((await asking.ask("One")).text, "First.");
      const from = Date.now();
      const r = await asking.ask("Two");
      assert.ok(r.isError && /gave no answer.*Send it again/.test(r.text), JSON.stringify(r));
      assert.ok(Date.now() - from < 45_000, `${Date.now() - from} ms`);
      assert.equal((await asking.ask("Two again")).text, "Second.");
      assert.equal((await sent(p)).length, 3);
    }));

  it("is told sooner that a conversation takes no more messages, and goes on in a new one", () =>
    withPage({}, ["First.", "(dropped)", "Second."], async () => {
      await asking.ask("One");
      const from = Date.now();
      const r = await asking.ask("Two");
      assert.ok(r.isError && /takes no more messages.*"new_chat": true/.test(r.text), JSON.stringify(r));
      assert.ok(Date.now() - from < 16_000, `${Date.now() - from} ms`);
      assert.equal((await asking.ask("Two again", "Claude Code", true)).text, "Second.");
    }));

  for (const [reply, what, name] of [
    ["(hangs)", /stood still.*was stopped\. Send the message again/, "is told that the page hangs after the network broke off, and the page is stopped"],
    ["(hangs on)", /stood still.*loaded anew/, "is told that a page that cannot be stopped was loaded anew, and goes on in it"],
  ] as const)
    it(name, () =>
      withPage({}, ["First.", reply, "Second."], async (p) => {
        await asking.ask("One");
        const answer = asking.ask("Two");
        await p.waitForFunction(() => (window as unknown as { __sent: string[] }).__sent.length === 2);
        await p.evaluate(() => window.dispatchEvent(new Event("offline")));
        const from = Date.now();
        const r = await answer;
        assert.ok(r.isError && what.test(r.text), JSON.stringify(r));
        assert.ok(Date.now() - from < 100_000, `${Date.now() - from} ms`);
        if (reply === "(hangs on)") await p.waitForFunction(() => (window as unknown as { __sent: string[] }).__sent.length === 0);
        // the page that comes has its replies from the start
        assert.equal((await asking.ask("Two again")).text, reply === "(hangs)" ? "Second." : "First.");
      }));

  for (const newChat of [false, true])
    it(`has a message${newChat ? " for a new chat" : ""} that comes just before the page is loaded anew answered in the page that comes`, () =>
      withPage({}, ["First.", "(hangs on)", "Second."], async (p) => {
        // signed in, the page that is loaded anew shows the conversation again
        if (newChat) await p.evaluate(() => history.replaceState(null, "", "/app/0123456789abcdef"));
        await asking.ask("One");
        const answer = asking.ask("Two");
        await p.waitForFunction(() => (window as unknown as { __sent: string[] }).__sent.length === 2);
        await p.evaluate(() => window.dispatchEvent(new Event("offline")));
        assert.match((await answer).text, /loaded anew/);
        assert.deepEqual(await asking.ask("Three", "Claude Code", newChat), { text: "First.", isError: false });
        assert.equal((await sent(p)).length, 1);
        assert.match((await sent(p))[0], /Three/);
        if (newChat) assert.notEqual(new URL(p.url()).pathname, "/app/0123456789abcdef");
      }));

  it("gets an answer that comes only after a minute, in a tab whose timers had not run while nothing was asked", () =>
    withPage({}, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      await new Promise((r) => setTimeout(r, 1500));
      // as in a tab long out of sight: Chrome runs its timers once a minute
      await p.evaluate(() => {
        for (const until = Date.now() + 17_000; Date.now() < until; );
        (window as unknown as { __delay: number }).__delay = 55_000;
      });
      assert.equal((await asking.ask("Two")).text, "Second.");
    }));

  it("gets an answer that begins late and is just as long as the one before", () =>
    withPage({ busy: true }, ["Same.", "Same."], async (p) => {
      await asking.ask("One");
      await p.evaluate(() => void ((window as unknown as { __delay: number }).__delay = 7000));
      const from = Date.now();
      assert.deepEqual(await asking.ask("Two"), { text: "Same.", isError: false });
      assert.ok(Date.now() - from < 20_000, `${Date.now() - from} ms`);
    }));

  it("opens a new chat by its address only once the site can be reached: Chrome's error page would be there for good", () =>
    withPage({ newChat: "none" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      await p.route("https://gemini.google.com/**", (route) => route.abort());
      const answer = asking.ask("Two", "Claude Code", true);
      await p.waitForTimeout(6000);
      await p.unroute("https://gemini.google.com/**");
      assert.equal((await answer).text, "First.");
      assert.ok((await sent(p))[0].includes("Two"));
    }));

  for (const [name, half] of [
    ["could not be loaded, though the site answered a moment before", false],
    ["stays half loaded, as where the network broke off meanwhile", true],
  ] as const)
    it(`comes back by itself where the page of a new chat ${name}`, () =>
      withPage({ newChat: "none" }, ["First.", "Second."], async (p) => {
        await asking.ask("One");
        let loads = 0;
        await p.route("https://gemini.google.com/**", (route) => {
          // a script that never comes: the page reads no further
          if (route.request().url().endsWith("/never.js")) return;
          if (!route.request().isNavigationRequest() || loads++) return route.fallback();
          return half ? route.fulfill({ contentType: "text/html", body: '<p>Gemini</p><script src="/never.js"></script>' }) : route.abort("internetdisconnected");
        });
        const answer = asking.ask("Two", "Claude Code", true);
        for (const until = Date.now() + 90_000; loads < 2 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 200));
        assert.equal(loads, 2);
        // the server may have given the message up by then, and it is sent again
        const r = await Promise.race([answer, new Promise<null>((done) => setTimeout(done, 15_000, null))]);
        assert.equal((r ?? (await asking.ask("Two again"))).text, "First.");
      }));

  it("comes back soon after the network does, where the page of a new chat could not be loaded for a while", () =>
    withPage({ newChat: "none" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      let gone = 0;
      let back = 0;
      // the site answered a moment before; Chrome itself loads an error page again after 1, 5 and then 30 seconds
      await p.route("https://gemini.google.com/**", (route) => {
        if (!route.request().isNavigationRequest()) return route.fallback();
        gone ||= Date.now();
        if (Date.now() - gone < 12_000) return route.abort("connectionreset");
        back ||= Date.now();
        return route.fallback();
      });
      const answer = asking.ask("Two", "Claude Code", true);
      for (const until = Date.now() + 90_000; !back && Date.now() < until; ) await new Promise((r) => setTimeout(r, 200));
      assert.ok(back - gone < 22_000, `${back - gone} ms`);
      const r = await Promise.race([answer, new Promise<null>((done) => setTimeout(done, 15_000, null))]);
      assert.equal((r ?? (await asking.ask("Two again"))).text, "First.");
    }));

  it("goes on where the page asks to sign in before it sends the message", () =>
    withPage({ asks: "sign in" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      assert.equal((await asking.ask("Two")).text, "Second.");
      assert.equal((await sent(p)).length, 2);
      assert.deepEqual(await p.evaluate(() => [(window as unknown as { __declined: number }).__declined, "__signIn" in window]), [1, false]);
    }));

  it("goes on where the page asked to sign in before the message was there, and is not told that it did not go out", () =>
    withPage({ asks: "early" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      await p.evaluate(() => void ((window as unknown as { __delay: number }).__delay = 25_000));
      assert.deepEqual(await asking.ask("Two"), { text: "Second.", isError: false });
      assert.equal((await sent(p)).length, 2);
    }));

  it("is told that the page's question did not go away, and goes on in the page loaded anew", () =>
    withPage({ asks: "stays" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      const r = await asking.ask("Two");
      assert.ok(r.isError && /Sign in to keep chatting.*loaded anew/.test(r.text), JSON.stringify(r));
      await p.waitForFunction(() => (window as unknown as { __sent: string[] }).__sent.length === 0);
      assert.equal((await asking.ask("Two again")).text, "First.");
    }));

  it("is told what else the page asks, and nothing is pressed there", () =>
    withPage({ asks: "no" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      const r = await asking.ask("Two");
      assert.ok(r.isError && /asks the user something.*Sign in to keep chatting/.test(r.text), JSON.stringify(r));
      assert.equal(await p.locator("some-dialog").count() > 0, true);
      assert.equal((await sent(p)).length, 1);
    }));

  it("has a message put in anew where the page's button does nothing", () =>
    withPage({ deaf: true }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      assert.equal((await asking.ask("Two")).text, "Second.");
      assert.equal((await sent(p)).length, 2);
    }));

  it("has a message sent again that Gemini gave back, as it does without a network", () =>
    withPage({ back: 2 }, ["First.", "Second.", "Third."], async (p) => {
      await asking.ask("One");
      assert.equal((await asking.ask("Two")).text, "Second.");
      assert.equal(await p.evaluate(() => (window as unknown as { __failed: number }).__failed), 2);
      assert.equal((await asking.ask("Three")).text, "Third.");
      assert.equal((await sent(p)).length, 3);
    }));

  it("has it sent again also where the address goes back to that of a new chat: that is not the user's doing", () =>
    withPage({ back: 2, takesBack: true }, ["First.", "Second.", "Third."], async (p) => {
      await asking.ask("One");
      assert.equal((await asking.ask("Two")).text, "Second.");
      assert.equal((await asking.ask("Three")).text, "Third.");
      assert.equal((await sent(p)).length, 3);
    }));

  it("has a message wait where there is no network, and it goes out when there is one", () =>
    withPage({}, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      const cdp = await h.context.newCDPSession(p);
      await cdp.send("Network.enable");
      const offline = (offline: boolean) => cdp.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await offline(true);
      const answer = asking.ask("Two");
      await p.waitForTimeout(25_000);
      assert.equal((await sent(p)).length, 1);
      await offline(false);
      assert.equal((await answer).text, "Second.");
    }));

  it("has a new chat wait where there is no network, and is told of that where it stays away", () =>
    withPage({ newChat: "fetches" }, ["First.", "Second.", "Third."], async (p) => {
      await asking.ask("One");
      const cdp = await h.context.newCDPSession(p);
      await cdp.send("Network.enable");
      const offline = (offline: boolean) => cdp.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await offline(true);
      const answer = asking.ask("Two", "Claude Code", true);
      await p.waitForTimeout(25_000);
      await offline(false);
      const r = await answer;
      assert.ok(!r.isError && /^(First|Second)\.$/.test(r.text), JSON.stringify(r));
      assert.match((await sent(p)).at(-1) ?? "", /tool instructions[^]*Two$/);
      await offline(true);
      const none = await asking.ask("Three", "Claude Code", true);
      assert.ok(none.isError && /^Not sent: .*cannot be reached\. The network may be down\. Send it again/.test(none.text), JSON.stringify(none));
      await offline(false);
    }));

  it("is told that the result of a tool did not go out, and the next message does not wait for the user", () => {
    const call = JSON.stringify({ mcp_call: { tool: "run_command", arguments: { command: "echo out-three" } } });
    return withPage({ back: 1000 }, [`\`\`\`json\n${call}\n\`\`\``, "Second."], async (p) => {
      const r = await asking.ask("One");
      assert.ok(r.isError && /result of a tool .* could not be sent/.test(r.text), JSON.stringify(r));
      await p.evaluate(() => ((window as unknown as { __opts: { back: number } }).__opts.back = 0));
      assert.equal((await asking.ask("Two")).text, "Second.");
    });
  });

  it("is told that Gemini gave a message back later, and the next one does not wait for the user", () =>
    withPage({ back: "late" }, ["First.", "Second."], async (p) => {
      await asking.ask("One");
      const r = await asking.ask("Two");
      assert.ok(r.isError && /did not send the message.*Send it again/.test(r.text), JSON.stringify(r));
      assert.equal((await asking.ask("Two again")).text, "Second.");
      assert.equal((await sent(p)).length, 2);
    }));

  it("does not take its own message, back in the box, for the user's writing", () =>
    withPage({ back: "too" }, ["First.", "Second."], async (p) => {
      assert.equal((await asking.ask("One")).text, "First.");
      assert.equal((await asking.ask("Two")).text, "Second.");
      await p.waitForFunction(() => document.querySelector(".ql-editor")!.textContent === "");
      assert.equal((await sent(p)).length, 2);
    }));

  it("gets all of the answer of a page that ends it in an animation frame, which Chrome gives no hidden tab, and can go on", async () => {
    // a browser in which a tab behind another is hidden: Playwright's own keep all of them as if looked at
    const [was, own] = [h, new Asking()];
    h = await startHarness({ asking: own, plain: true });
    try {
      await h.context.route("https://gemini.google.com/**", asGemini(MOCK));
      await h.setSettings(auto("run_command"));
      await withPage({ frame: true }, ["First.", "Second."], async (p) => {
        await (await h.context.newPage()).bringToFront();
        await p.waitForFunction(() => document.hidden, null, { polling: 100 });
        assert.equal((await own.ask("One")).text, "First.");
        assert.equal((await own.ask("Two")).text, "Second.");
      });
      // Google's server pauses in the middle: the page's connection tells that the answer goes on, and when it is all there
      await withPage({}, ["(pauses) One. |Two. |Three."], async (p) => {
        await (await h.context.newPage()).bringToFront();
        await p.waitForFunction(() => document.hidden, null, { polling: 100 });
        const from = Date.now();
        assert.equal((await own.ask("One")).text, "One. Two. Three.");
        assert.ok(Date.now() - from < 24_000, `it took ${Date.now() - from} ms`);
      });
      // the network broke off in the middle of an answer: the page fetches the rest when it is back
      await withPage({}, ["(broken 9) One. |Two.", "(broken 28) Three. |Four.", "(broken never) Five. |Six.", "Seven."], async (p) => {
        await (await h.context.newPage()).bringToFront();
        await p.waitForFunction(() => document.hidden, null, { polling: 100 });
        assert.equal((await own.ask("One")).text, "One. Two.");
        assert.equal((await own.ask("Two")).text, "Three. Four.");
        const r = await own.ask("Three");
        assert.ok(r.isError && /stood still in the middle of the answer.*Send the message again/.test(r.text), JSON.stringify(r));
        assert.equal((await own.ask("Three again")).text, "Seven.");
      });
    } finally {
      await h.close();
      h = was;
    }
  });

  it("tells of an answer that Gemini gave up that it is none, or not whole, and gives the instructions of its message again", () =>
    withPage({ tab: "7" }, ["(gives up)", "Second.", "(gives up) The start of", "Fourth.", "Fifth."], async (p) => {
      const none = await asking.ask("One");
      assert.ok(none.isError && /gave no answer.*Can't complete this request \(1\).*Send the message again/.test(none.text), JSON.stringify(none));
      assert.equal((await asking.ask("Two")).text, "Second.");
      const part = await asking.ask("Three");
      assert.equal(part.text, "The start of");
      assert.match(part.note ?? "", /broke off in the middle.*Can't complete this request \(1\).*Send the message again/);
      assert.equal((await asking.ask("Four")).text, "Fourth.");
      assert.equal((await asking.ask("Five")).text, "Fifth.");
      // the third message carried none, so those of the second still hold
      assert.deepEqual((await sent(p)).map((s) => [s.includes("[MCP Bridge · tool instructions"), s.includes("[MCP Bridge · tools updated")]), [[true, false], [true, false], [false, false], [false, false], [false, false]]);
    }));

  it("gives a new chat the instructions, though the messages of the one before stay on the page", () =>
    withPage({ fades: true }, ["First.", "Second.", "Third."], async (p) => {
      await asking.ask("One");
      await p.evaluate(() => (window as unknown as { __newChat(): void }).__newChat());
      await p.waitForTimeout(1000);
      assert.equal((await asking.ask("Two")).text, "Second.");
      assert.equal((await asking.ask("Three")).text, "Third.");
      assert.deepEqual((await sent(p)).map((s) => [s.includes("[MCP Bridge · tool instructions"), s.includes("[MCP Bridge · tools updated")]), [[true, false], [true, false], [false, false]]);
    }));

  it("has the instructions sent again in a conversation so long that Gemini forgets them", () => {
    const long = `${"A long answer of many words. ".repeat(400)}End.`;
    const has = (s: string) => s.includes("[MCP Bridge · tool instructions");
    return withPage({}, [long, long, "Three.", "Four."], async (p) => {
      for (const q of ["One", "Two", "Three", "Four"]) await asking.ask(q);
      assert.deepEqual((await sent(p)).map(has), [true, false, true, false]);
    });
  });
});
