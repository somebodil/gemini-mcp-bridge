// How often Gemini follows the instructions: sends them with a question to the real gemini.google.com (signed
// out), with each model of the picker, and counts the first replies that are a request. Run it after changing
// the wording in src/shared/protocol.ts:
//   MODELS="Auto,Helium,Neon,Carbon" RUNS=3 node e2e/obey.ts
// The model names are those of the picker (signed out, 2026-12). Q sets another question.
import { buildInstructions } from "../src/shared/protocol.ts";
import { ask, close, newChat, NOTES } from "./real-chat.ts";
import { TOOLS } from "./test-server.ts";

const models = (process.env.MODELS ?? "Neon,Carbon").split(",");
const runs = Number(process.env.RUNS ?? 2);
const question = process.env.Q ?? "What is the magic word in the .txt file in the folder /Users/me/notes on my computer?";
const text = `${buildInstructions(TOOLS, NOTES)}\n\n${question}`;
for (const model of models) {
  let ok = 0;
  for (let i = 0; i < runs; i++) {
    const p = await newChat(model);
    const { calls, reply } = await ask(p, text).catch(() => ({ calls: [], reply: "(no reply)" }));
    if (calls.length) ok++;
    console.log(model, calls.length ? "CALL" : "NO  ", reply.slice(0, 150));
    await p.close();
  }
  console.log(`== ${model}: ${ok}/${runs}`);
}
await close();
