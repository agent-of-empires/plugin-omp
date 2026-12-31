// A stand-in for `omp acp` that records launch and conversation traffic and
// returns deterministic replies. Proxy tests can also send updates through it.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

let newSessions = 0;
const record = process.env.FAKE_OMP_RECORD;
const observe = (event) => {
  if (record) appendFileSync(`${record}.ndjson`, `${JSON.stringify(event)}\n`);
};

const report = () => ({
  args: process.argv.slice(2),
  launchConfig: process.env.AOE_PROXY_LAUNCH_CONFIG ?? null,
  envFile: process.argv.includes("/dev/fd/9") ? readFileSync("/dev/fd/9", "utf8") : null,
});
const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

process.on("SIGTERM", () => process.exit(43));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/update") {
    process.stdout.write(`${line}\n`);
  } else if (method === "initialize") {
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "omp", version: "19.8.16" },
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: true } },
    });
  } else if (method === "session/new") {
    newSessions += 1;
    const sessionId = newSessions === 1 ? "fake-session" : `fake-session-${newSessions}`;
    if (record) {
      // Renamed into place, so a test never reads half a file.
      writeFileSync(`${record}.tmp`, JSON.stringify(report()));
      renameSync(`${record}.tmp`, record);
    }
    observe({ method, sessionId, pid: process.pid });
    reply(id, { sessionId });
  } else if (method === "session/prompt") {
    const { sessionId, prompt } = params;
    const text = prompt.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    const cancelled = text === "/compact fixture-cancel";
    let answer = `Answer from ${sessionId}: ${text}`;
    if (cancelled) answer = "Compaction cancelled";
    else if (text === "/compact fixture-fail") answer = "Compaction failed: fixture error";
    else if (/^\/compact(?:\s|$)/.test(text)) answer = "Nothing to compact (session too small)";
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
    } })}\n`);
    reply(id, { stopReason: cancelled ? "cancelled" : "end_turn" });
    observe({ method, sessionId, text, pid: process.pid });
  } else if (method === "fake/report") {
    reply(id, report());
  } else if (method === "fake/exit") {
    process.exit(params.code);
  } else if (id !== undefined) {
    reply(id, {});
  }
});
