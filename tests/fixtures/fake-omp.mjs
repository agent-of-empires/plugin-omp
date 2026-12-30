// A stand-in for `omp acp`. It answers `initialize` and `session/new`, sends
// `session/update` lines back byte for byte, and reports what it was launched with.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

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
    const record = process.env.FAKE_OMP_RECORD;
    if (record) {
      // Renamed into place, so a test never reads half a file.
      writeFileSync(`${record}.tmp`, JSON.stringify(report()));
      renameSync(`${record}.tmp`, record);
    }
    reply(id, { sessionId: "fake-session" });
  } else if (method === "fake/report") {
    reply(id, report());
  } else if (method === "fake/exit") {
    process.exit(params.code);
  } else if (id !== undefined) {
    reply(id, {});
  }
});
