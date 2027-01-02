// The proxy on a released AoE, with a fake `omp`. Not part of the `bun test` suite:
// it needs AOE_BIN (the pinned release), tmux and node 22.18 or newer. Run it with
// `AOE_BIN=/path/to/aoe bun test ./tests/aoe-e2e.ts`.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const fakeOmp = path.join(root, "tests/fixtures/fake-omp.mjs");
const aoe = process.env.AOE_BIN ?? "";
const node = Bun.which("node") ?? "";
const tmux = Bun.which("tmux") ?? "";
const featuredTree = process.env.AOE_FEATURED_E2E_TREE;
if (!aoe || !node || !tmux) throw new Error("set AOE_BIN and put node and tmux on PATH");

const teardown: (() => void)[] = [];
afterEach(() => teardown.splice(0).forEach((stop) => stop()));

/** A throwaway HOME with its own daemon, tmux server and OMP process. */
function startSession({ brokenProxy = false, featured = false, custom = false } = {}) {
  // A short path: the daemon's Unix socket path is length limited.
  const home = realpathSync(mkdtempSync("/tmp/omp-aoe-"));
  const xdg = path.join(home, ".config");
  const config = path.join(xdg, featuredTree ? "agent-of-empires-dev" : "agent-of-empires");
  const tmuxSocket = path.join(home, "tmux.sock");
  for (const dir of [config, path.join(home, "bin"), path.join(home, "project")]) {
    mkdirSync(dir, { recursive: true });
  }
  const customCommand = custom ? `\n[session.agent_acp_cmd]\nomp = "${home}/bin/omp acp --fixture-custom"\n` : "";
  writeFileSync(
    path.join(config, "config.toml"),
    '[updates]\nupdate_check_mode = "off"\n[session]\npre_trust_agent_folders = true\n[systemd]\nenabled = false\n[app_state]\nhas_seen_welcome = true\nhas_responded_to_telemetry = true\n' + customCommand,
  );
  const record = path.join(home, "agent.json");
  const omp = path.join(home, "bin/omp");
  writeFileSync(
    omp,
    `#!/bin/sh\n[ "$1" = --version ] && { echo omp/19.8.16; exit 0; }\nFAKE_OMP_RECORD='${record}' exec '${node}' -- '${fakeOmp}' "$@"\n`,
  );
  chmodSync(omp, 0o755);
  const plugin = path.join(home, "plugin");
  const env: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    AOE_TMUX_SOCKET: tmuxSocket,
    PATH: [path.join(home, "bin"), path.dirname(node), path.dirname(tmux), "/usr/bin", "/bin"].join(":"),
    TERM: "xterm",
    LANG: "en_US.UTF-8",
  };
  const exec = (argv: string[], cwd = home) => {
    const result = Bun.spawnSync(argv, { cwd, env, timeout: 60_000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.exitCode, output).toBe(0);
    return output;
  };
  const run = (...args: string[]) => exec([aoe, ...args]);
  let session = "";
  teardown.push(() => {
    // A runner outlives its daemon, so stop it first.
    if (session) Bun.spawnSync([aoe, "acp", "stop", session], { env, timeout: 60_000 });
    Bun.spawnSync([aoe, "serve", "--stop"], { env, timeout: 60_000 });
    Bun.spawnSync([tmux, "-S", tmuxSocket, "kill-server"], { env, timeout: 10_000 });
    const remaining = processes(home);
    rmSync(home, { recursive: true, force: true });
    expect(remaining).toEqual([]);
  });

  let install = ["--dev", "--yes", plugin];
  if (featured) {
    if (!featuredTree) throw new Error("set AOE_FEATURED_E2E_TREE to the candidate source snapshot");
    cpSync(featuredTree, plugin, { recursive: true });
    env.AOE_FEATURED_INDEX_PATH = path.join(home, "featured.toml");
    env.AOE_GITHUB_CLONE_BASE = `file://${home}/repos`;
    install = ["--yes", "gh:fixture/plugin-omp@candidate"];
  } else {
    for (const item of ["aoe-plugin.toml", "package.json", "src", "scripts", "omp-worker", "omp-extension"]) {
      cpSync(path.join(root, item), path.join(plugin, item), {
        recursive: true,
        filter: (source) => path.basename(source) !== "node_modules",
      });
    }
  }
  if (brokenProxy) writeFileSync(path.join(plugin, "src/proxy.ts"), "process.exit(1);\n");
  if (featured) {
    const hash = run("plugin", "hash", plugin).trim();
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    const version = /^version = "([^"]+)"$/m.exec(readFileSync(path.join(plugin, "aoe-plugin.toml"), "utf8"))?.[1];
    expect(version).toBeDefined();
    writeFileSync(env.AOE_FEATURED_INDEX_PATH,
      `[plugins."agent-of-empires.omp"]\nsource = "gh:fixture/plugin-omp"\nversions = { "${version}" = "${hash}" }\n`);
    const git = (...args: string[]) => exec(["git", ...args], plugin);
    git("init", "-q");
    git("add", "-f", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Locally pinned fixture");
    git("tag", "candidate");
    mkdirSync(path.join(home, "repos/fixture"), { recursive: true });
    git("clone", "--bare", ".", path.join(home, "repos/fixture/plugin-omp.git"));
    console.info(`Isolated Featured candidate: ${hash}`);
  }

  run("serve", "--core-only");
  run("plugin", "install", ...install);
  // A dev plugin is inactive on the daemon that installed it.
  run("serve", "--stop");
  run("serve", "--core-only");
  const added = run("add", path.join(home, "project"), "--tool", "omp", "--structured-view", "--trust-hooks");
  session = /ID:\s+(\w+)/.exec(added)?.[1] ?? "";
  expect(session, added).not.toBe("");
  const profile = () => JSON.parse(exec([
    "curl", "--fail", "--silent", "--show-error", "--unix-socket", path.join(config, "daemon/api.sock"),
    "http://localhost/api/sessions",
  ])).sessions.find((row: { id: string }) => row.id === session).agent_profile;
  return { home, record, run, session, profile };
}

/** The command lines of this sandbox's processes. */
function processes(home: string): string[] {
  const listing = Bun.spawnSync(["ps", "-A", "-ww", "-o", "command="]).stdout.toString();
  return listing.split("\n").filter((line) => line.includes(home));
}

function waitFor<T>(file: string, read: () => T | undefined): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const watcher = watch(path.dirname(file), (_, name) => {
    if (!name || name === path.basename(file)) check();
  });
  const timer = setTimeout(() => reject(new Error(`timed out waiting for ${file}`)), 30_000);
  function check() {
    try {
      const value = read();
      if (value !== undefined) resolve(value);
    } catch (error) {
      reject(error);
    }
  }
  watcher.on("error", reject);
  // Subscribe before checking, so a write between those steps cannot be missed.
  check();
  return promise.finally(() => {
    clearTimeout(timer);
    watcher.close();
  });
}

const agentReport = (record: string) =>
  waitFor(record, () => (existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : undefined));

type AgentEvent = { method: string; sessionId: string; text?: string; pid: number };
const wire = (record: string, count: number) => {
  const log = `${record}.ndjson`;
  return waitFor(log, () => {
    if (!existsSync(log)) return;
    // Only read complete lines from the append-only capture.
    const lines = readFileSync(log, "utf8").split("\n").slice(0, -1);
    if (lines.length < count) return;
    return lines.map((line) => JSON.parse(line) as AgentEvent);
  });
};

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
  const lint = Bun.spawnSync([aoe, "acp", "lint-stream", stream, "--require-hello"], {
    env: { HOME: dir, XDG_CONFIG_HOME: path.join(dir, ".config"), PATH: "/usr/bin:/bin" },
    timeout: 60_000,
  });
  expect(lint.exitCode, `${lint.stdout}${lint.stderr}`).toBe(0);
}, 180_000);

test("an unfeatured omp proxy forwards /clear instead of resetting", async () => {
  const { home, record, run, session, profile } = startSession();
  expect(await agentReport(record)).toEqual({ args: ["acp"], launchConfig: null, envFile: null });
  const running = processes(home);
  expect(running.some((line) => line.includes("/src/proxy.ts")), running.join("\n")).toBe(true);
  expect(running.some((line) => line.includes("--degraded")), running.join("\n")).toBe(false);
  expect(profile().clear_aliases).not.toContain("/clear");
  run("acp", "prompt", session, "/clear");
  const [initial, forwarded] = await wire(record, 2);
  expect(forwarded).toMatchObject({ method: "session/prompt", sessionId: initial.sessionId, text: "/clear" });
}, 180_000);

test("a proxy that cannot start leaves plain omp acp", async () => {
  const { home, record, run, session } = startSession({ brokenProxy: true });
  expect(await agentReport(record)).toEqual({ args: ["acp"], launchConfig: null, envFile: null });
  const running = processes(home);
  expect(running.some((line) => line.includes("--degraded Oh My Pi")), running.join("\n")).toBe(true);
  expect(running.some((line) => line.includes("/src/proxy.ts")), running.join("\n")).toBe(false);
  run("acp", "prompt", session, "/clear");
  const [initial, forwarded] = await wire(record, 2);
  expect(forwarded).toMatchObject({ method: "session/prompt", sessionId: initial.sessionId, text: "/clear" });
}, 180_000);

// A published binary cannot read AOE_FEATURED_INDEX_PATH. Opt in only with an
// unmodified release-tag debug binary and a clean source snapshot to pin.
if (featuredTree) {
  test("the Featured OMP proxy resets twice and forwards compact intact", async () => {
    const { home, record, run, session, profile } = startSession({ featured: true });
    const [initial] = await wire(record, 1);
    expect(run("plugin", "list")).toMatch(/agent-of-empires\.omp\s+\S+\s+featured\s+enabled/);
    expect(processes(home).some((line) => line.includes("/src/proxy.ts"))).toBe(true);
    const prompt = (text: string) => run("acp", "prompt", session, text);
    prompt("before clear");
    await wire(record, 2);
    prompt("/clear");
    const [, , cleared] = await wire(record, 3);
    expect(cleared).toMatchObject({ method: "session/new", pid: initial.pid });
    expect(cleared.sessionId).not.toBe(initial.sessionId);
    expect(profile()).toMatchObject({
      clear_aliases: ["/new", "/clear"], clear_requires_driven_reset: true,
      compact_aliases: ["/compact"],
    });
    const sameConversation = ["after clear", "/compact", "/compact retain the marker", "/compact fixture-fail", "/compact fixture-cancel", "after compact"];
    let count = 3;
    for (const text of sameConversation) {
      prompt(text);
      const events = await wire(record, ++count);
      expect(events[count - 1]).toMatchObject({ method: "session/prompt", sessionId: cleared.sessionId, text });
    }
    const retained = run("acp", "history", session);
    expect(retained).toContain("after clear");
    expect(retained).toContain("Nothing to compact (session too small)");
    expect(retained).toContain("Compaction failed: fixture error");
    expect(retained).toContain("Compaction cancelled");
    expect(retained).not.toMatch(/compaction (completed|succeeded)/i);
    prompt("/new");
    const fresh = (await wire(record, ++count))[count - 1];
    expect(fresh).toMatchObject({ method: "session/new", pid: initial.pid });
    expect(new Set([initial.sessionId, cleared.sessionId, fresh.sessionId]).size).toBe(3);
    prompt("after new");
    expect((await wire(record, ++count))[count - 1]).toMatchObject({
      method: "session/prompt", sessionId: fresh.sessionId, text: "after new",
    });

    // Remove the declaration from live discovery, then reattach to the same
    // runner. The existing worker must keep the original execution contract.
    run("plugin", "disable", "agent-of-empires.omp");
    expect(run("plugin", "list")).toMatch(/agent-of-empires\.omp\s+\S+\s+featured\s+disabled/);
    run("serve", "--stop");
    run("serve", "--core-only");
    expect(run("acp", "history", session)).toContain("after new");
    prompt("/clear");
    const pinned = (await wire(record, ++count))[count - 1];
    expect(pinned).toMatchObject({ method: "session/new", pid: initial.pid });
    expect(pinned.sessionId).not.toBe(fresh.sessionId);
    prompt("after reattach");
    const events = await wire(record, ++count);
    expect(events).toHaveLength(count);
    expect(events[count - 1]).toMatchObject({
      method: "session/prompt", sessionId: pinned.sessionId, text: "after reattach",
    });
  }, 180_000);

  for (const control of ["custom", "brokenProxy"] as const) {
    test(`a Featured install does not authorize /clear through ${control}`, async () => {
      const { home, record, run, session } = startSession({ featured: true, [control]: true });
      expect(run("plugin", "list")).toMatch(/agent-of-empires\.omp\s+\S+\s+featured\s+enabled/);
      const launch = await agentReport(record);
      const running = processes(home);
      expect(running.some((line) => line.includes("/src/proxy.ts"))).toBe(false);
      if (control === "custom") expect(launch.args).toEqual(["acp", "--fixture-custom"]);
      else expect(running.some((line) => line.includes("--degraded Oh My Pi"))).toBe(true);
      run("acp", "prompt", session, "/clear");
      const [initial, forwarded] = await wire(record, 2);
      expect(forwarded).toMatchObject({ method: "session/prompt", sessionId: initial.sessionId, text: "/clear" });
    }, 180_000);
  }
}
