// The proxy on a released AoE, with a fake `omp`. Not part of the `bun test` suite:
// it needs AOE_BIN (the pinned release), tmux and node 22.18 or newer. Run it with
// `AOE_BIN=/path/to/aoe bun test ./tests/aoe-e2e.ts`.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const fakeOmp = path.join(root, "tests/fixtures/fake-omp.mjs");
const aoe = process.env.AOE_BIN ?? "";
const node = Bun.which("node") ?? "";
const tmux = Bun.which("tmux") ?? "";
if (!aoe || !node || !tmux) throw new Error("set AOE_BIN and put node and tmux on PATH");

const teardown: (() => void)[] = [];
afterEach(() => teardown.splice(0).forEach((stop) => stop()));

/** A throwaway HOME with its own daemon and tmux server, the plugin dev-installed and one omp session. */
function startSession(brokenProxy: boolean) {
  // A short path: the daemon's Unix socket path is length limited.
  const home = realpathSync(mkdtempSync("/tmp/omp-aoe-"));
  const config = path.join(home, ".config/agent-of-empires");
  for (const dir of [config, path.join(home, "bin"), path.join(home, "tmux"), path.join(home, "project")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    path.join(config, "config.toml"),
    '[updates]\nupdate_check_mode = "off"\n[session]\npre_trust_agent_folders = true\n[systemd]\nenabled = false\n[app_state]\nhas_seen_welcome = true\nhas_responded_to_telemetry = true\n',
  );
  const record = path.join(home, "agent.json");
  const omp = path.join(home, "bin/omp");
  writeFileSync(
    omp,
    `#!/bin/sh\n[ "$1" = --version ] && { echo omp/19.8.16; exit 0; }\nFAKE_OMP_RECORD='${record}' exec '${node}' -- '${fakeOmp}' "$@"\n`,
  );
  chmodSync(omp, 0o755);
  const plugin = path.join(home, "plugin");
  for (const item of ["aoe-plugin.toml", "package.json", "src", "scripts", "omp-worker", "omp-extension"]) {
    cpSync(path.join(root, item), path.join(plugin, item), {
      recursive: true,
      filter: (source) => path.basename(source) !== "node_modules",
    });
  }
  if (brokenProxy) writeFileSync(path.join(plugin, "src/proxy.ts"), "process.exit(1);\n");

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    TMUX_TMPDIR: path.join(home, "tmux"),
    PATH: [path.join(home, "bin"), path.dirname(node), path.dirname(tmux), "/usr/bin", "/bin"].join(":"),
    TERM: "xterm",
    LANG: "en_US.UTF-8",
  };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([aoe, ...args], { cwd: home, env, timeout: 60_000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.exitCode, output).toBe(0);
    return output;
  };
  let session = "";
  teardown.push(() => {
    // A runner outlives its daemon, so stop it first.
    if (session) Bun.spawnSync([aoe, "acp", "stop", session], { env, timeout: 60_000 });
    Bun.spawnSync([aoe, "serve", "--stop"], { env, timeout: 60_000 });
    Bun.spawnSync([tmux, "kill-server"], { env });
    rmSync(home, { recursive: true, force: true });
  });

  run("serve", "--core-only");
  run("plugin", "install", "--dev", "--yes", plugin);
  // A dev plugin is inactive on the daemon that installed it.
  run("serve", "--stop");
  run("serve", "--core-only");
  const added = run("add", path.join(home, "project"), "--tool", "omp", "--structured-view", "--trust-hooks");
  session = /ID:\s+(\w+)/.exec(added)?.[1] ?? "";
  expect(session, added).not.toBe("");
  return { home, record, run, session };
}

/** The command lines of this sandbox's processes. */
function processes(home: string): string[] {
  const listing = Bun.spawnSync(["ps", "-A", "-ww", "-o", "command="]).stdout.toString();
  return listing.split("\n").filter((line) => line.includes(home));
}

// Polls on a real timer: the awaited files come from processes the daemon spawns,
// which give this test nothing to await.
async function waitFor<T>(what: string, read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const agentReport = (record: string) =>
  waitFor("session/new", () => (existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : undefined));

test("AoE accepts the stream the proxy writes, hello required", () => {
  const dir = mkdtempSync("/tmp/omp-lint-");
  symlinkSync(path.join(root, "src"), path.join(dir, "src"));
  const build = Bun.spawnSync([node, path.join(root, "scripts/write-worker-launcher.mjs")], { cwd: dir });
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  teardown.push(() => rmSync(dir, { recursive: true, force: true }));
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
    { jsonrpc: "2.0", id: 2, method: "session/new", params: {} },
  ];
  const proxied = Bun.spawnSync([path.join(dir, ".aoe-build/omp-proxy"), node, "--", fakeOmp, "acp"], {
    stdin: Buffer.from(input.map((message) => `${JSON.stringify(message)}\n`).join("")),
    timeout: 60_000,
  });
  expect(proxied.exitCode, proxied.stderr.toString()).toBe(0);
  const stream = path.join(dir, "stream.ndjson");
  writeFileSync(stream, proxied.stdout);
  const lint = Bun.spawnSync([aoe, "acp", "lint-stream", stream, "--require-hello"], { timeout: 60_000 });
  expect(lint.exitCode, `${lint.stdout}${lint.stderr}`).toBe(0);
}, 180_000);

test("an omp session runs behind the proxy", async () => {
  const { home, record } = startSession(false);
  expect(await agentReport(record)).toEqual({ args: ["acp"], launchConfig: null, envFile: null });
  const running = processes(home);
  expect(running.some((line) => line.includes("/src/proxy.ts")), running.join("\n")).toBe(true);
  expect(running.some((line) => line.includes("--degraded")), running.join("\n")).toBe(false);
}, 180_000);

test("a proxy that cannot start leaves plain omp acp", async () => {
  const { home, record } = startSession(true);
  expect(await agentReport(record)).toEqual({ args: ["acp"], launchConfig: null, envFile: null });
  const running = processes(home);
  expect(running.some((line) => line.includes("--degraded Oh My Pi")), running.join("\n")).toBe(true);
  expect(running.some((line) => line.includes("/src/proxy.ts")), running.join("\n")).toBe(false);
}, 180_000);
