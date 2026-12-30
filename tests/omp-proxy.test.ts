// The ACP proxy as AoE launches it: `.aoe-build/omp-proxy <agent command> [args...]`.
// Needs a `node` 22.18 or newer on PATH.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const agent = ["node", "--", path.join(root, "tests/fixtures/fake-omp.mjs")];
const dir = mkdtempSync(path.join(tmpdir(), "omp-proxy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// The runtime build step, run in a scratch plugin directory so the checkout stays clean.
symlinkSync(path.join(root, "src"), path.join(dir, "src"));
const build = Bun.spawnSync(["node", path.join(root, "scripts/write-worker-launcher.mjs")], { cwd: dir });
if (build.exitCode !== 0) throw new Error(`build step failed: ${build.stderr}`);
const proxy = path.join(dir, ".aoe-build/omp-proxy");

const request = (method: string, params: unknown = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

function start(command: string[], env: Record<string, string> = {}) {
  return Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, ...env } });
}

async function exchange(command: string[], input: string[], env?: Record<string, string>) {
  const child = start(command, env);
  child.stdin.write(input.map((line) => `${line}\n`).join(""));
  await child.stdin.end();
  const stdout = await new Response(child.stdout).text();
  return { code: await child.exited, lines: stdout.split("\n").filter(Boolean) };
}

describe("omp-proxy", () => {
  test("adds the hello to the initialize result and keeps the agent's own fields", async () => {
    const id = /^id = "([^"]+)"/m.exec(readFileSync(path.join(root, "aoe-plugin.toml"), "utf8"))?.[1];
    const { code, lines } = await exchange([proxy, ...agent, "acp"], [request("initialize")]);
    expect(code).toBe(0);
    expect(JSON.parse(lines[0]).result).toEqual({
      protocolVersion: 1,
      agentInfo: { name: "omp", version: "19.8.16" },
      agentCapabilities: { loadSession: true },
      _meta: {
        steering: { supported: true },
        aoe: { proxy: { plugin_id: id, protocol_version: 2, primitive_schema_version: 4, handles: [] } },
      },
    });
  });

  test("relays other frames byte for byte", async () => {
    // Odd spacing and an integer above 2^53 would not survive a re-serialization.
    const update = '{"jsonrpc": "2.0",  "method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"plan","n":9007199254740993}}}';
    const { lines } = await exchange([proxy, ...agent], [request("initialize"), update]);
    expect(lines[1]).toBe(update);
  });

  test("relays a line that arrives in many chunks", async () => {
    const update = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "a".repeat(1 << 20) } });
    const { lines } = await exchange([proxy, ...agent], [update, request("fake/report")]);
    expect(lines[0]).toBe(update);
    expect(lines).toHaveLength(2);
  });

  test("passes the arguments on and keeps the launch config from the agent", async () => {
    const { lines } = await exchange([proxy, ...agent, "acp", "--flag"], [request("fake/report")], {
      AOE_PROXY_LAUNCH_CONFIG: path.join(dir, "launch.json"),
    });
    expect(JSON.parse(lines[0]).result).toEqual({ args: ["acp", "--flag"], launchConfig: null, envFile: null });
  });

  // The sandbox hands its env file to `docker exec` as fd 9.
  test("passes fd 9 on when the agent command reads it", async () => {
    const envFile = path.join(dir, "agent.env");
    writeFileSync(envFile, "TOKEN=abc\n");
    const { code, lines } = await exchange(
      ["sh", "-c", 'exec "$0" "$@" 9<"$ENV_FILE"', proxy, ...agent, "--env-file", "/dev/fd/9"],
      [request("fake/report")],
      { ENV_FILE: envFile },
    );
    expect(code).toBe(0);
    expect(JSON.parse(lines[0]).result.envFile).toBe("TOKEN=abc\n");
  });

  test("exits with the agent's status", async () => {
    const { code } = await exchange([proxy, ...agent], [request("fake/exit", { code: 7 })]);
    expect(code).toBe(7);
  });

  test("forwards a termination signal to the agent", async () => {
    const child = start([proxy, ...agent]);
    child.stdin.write(`${request("initialize")}\n`);
    child.stdin.flush();
    await child.stdout.getReader().read();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(43);
  });

  // The pending write must not keep the process alive past the kill grace.
  test("exits when the worker stops reading", async () => {
    const fifo = path.join(dir, "unread");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const child = start(["sh", "-c", 'exec "$0" "$@" >"$UNREAD"', proxy, ...agent], { UNREAD: fifo });
    // Opens once the shell has opened the other end.
    const reader = await open(fifo, "r");
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "a".repeat(1 << 21) } })}\n`);
      child.stdin.flush();
      // One byte shows the proxy has started the write; the rest never fits the pipe.
      expect((await reader.read(Buffer.alloc(1), 0, 1)).bytesRead).toBe(1);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await reader.close();
    }
  }, 20_000);
});
