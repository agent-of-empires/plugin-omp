import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseTurn, TranscriptForwarder } from "../omp-worker/index.mjs";

const turn = {
  turn_id: "turn-1",
  entries: [
    { kind: "user", text: "hello" },
    { kind: "agent", text: "hi" },
    { kind: "tool", id: "call-1", name: "read", args_preview: "{}", content: "ok" },
  ],
};

function sessionDir(sessionId = "session-a") {
  const root = mkdtempSync(path.join(tmpdir(), "omp-worker-"));
  const dir = path.join(root, sessionId);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  chmodSync(root, 0o700);
  return { root, dir };
}

function writeTurn(dir: string, name: string, body: unknown) {
  writeFileSync(path.join(dir, name), JSON.stringify(body));
}

test("parseTurn accepts a normalized turn and rejects malformed files", () => {
  expect(parseTurn(JSON.stringify(turn))).toEqual(turn);
  expect(parseTurn("not json")).toBeUndefined();
  expect(parseTurn(JSON.stringify({ ...turn, turn_id: "" }))).toBeUndefined();
  expect(parseTurn(JSON.stringify({ ...turn, entries: [] }))).toBeUndefined();
  expect(parseTurn(JSON.stringify({ turn_id: "x", entries: [{ kind: "user", text: "" }] }))).toBeUndefined();
  expect(parseTurn(JSON.stringify({ turn_id: "x", entries: [{ kind: "agent", text: "ok" }] }))).toBeDefined();
  expect(parseTurn(JSON.stringify({ turn_id: "x", entries: [{ kind: "other" }] }))).toBeUndefined();
});

test("forwards each turn file to the host using the session directory name", async () => {
  const { root, dir } = sessionDir();
  try {
    writeTurn(dir, "transcript-turn.0000000000001-turn-1.json", turn);
    const calls: { method: string; params: unknown }[] = [];
    const forwarder = new TranscriptForwarder({
      root,
      call: async (method: string, params: unknown) => { calls.push({ method, params }); return { appended: true, last_seq: 1 }; },
    });
    await forwarder.poll();
    expect(calls).toEqual([{ method: "sessions.transcript.append", params: { session_id: "session-a", turn_id: "turn-1", entries: turn.entries } }]);
    expect(existsSync(path.join(dir, "transcript-turn.0000000000001-turn-1.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps a turn for retry on handoff_pending and drops permanent refusals and malformed files", async () => {
  const { root, dir } = sessionDir();
  try {
    writeTurn(dir, "transcript-turn.1-pending.json", { ...turn, turn_id: "pending" });
    writeTurn(dir, "transcript-turn.2-bad.json", { turn_id: "bad", entries: [] });
    writeFileSync(path.join(dir, "transcript-turn.3-broken.json"), "{");
    let calls = 0;
    const forwarder = new TranscriptForwarder({
      root,
      call: async () => { calls++; throw Object.assign(new Error("handoff"), { kind: "handoff_pending" }); },
    });
    await forwarder.poll();
    expect(calls).toBe(1);
    expect(existsSync(path.join(dir, "transcript-turn.1-pending.json"))).toBe(true);
    // A retryable failure stops this session, so later files wait for the next poll.
    expect(existsSync(path.join(dir, "transcript-turn.2-bad.json"))).toBe(true);
    expect(existsSync(path.join(dir, "transcript-turn.3-broken.json"))).toBe(true);

    const permanent = new TranscriptForwarder({
      root,
      call: async () => { throw Object.assign(new Error("gone"), { kind: "session_not_found" }); },
    });
    await permanent.poll();
    expect(existsSync(path.join(dir, "transcript-turn.1-pending.json"))).toBe(false);
    expect(existsSync(path.join(dir, "transcript-turn.2-bad.json"))).toBe(false);
    expect(existsSync(path.join(dir, "transcript-turn.3-broken.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stops a session after a retryable failure so later turns stay in order", async () => {
  const { root, dir } = sessionDir();
  try {
    writeTurn(dir, "transcript-turn.1-first.json", { ...turn, turn_id: "first" });
    writeTurn(dir, "transcript-turn.2-second.json", { ...turn, turn_id: "second" });
    const attempted: string[] = [];
    let failFirst = true;
    const forwarder = new TranscriptForwarder({
      root,
      call: async (_method: string, params: { turn_id: string }) => {
        attempted.push(params.turn_id);
        if (params.turn_id === "first" && failFirst) {
          failFirst = false;
          throw Object.assign(new Error("timed out"), { kind: "timeout" });
        }
        return {};
      },
    });
    await forwarder.poll();
    expect(attempted).toEqual(["first"]);
    expect(existsSync(path.join(dir, "transcript-turn.1-first.json"))).toBe(true);
    expect(existsSync(path.join(dir, "transcript-turn.2-second.json"))).toBe(true);

    await forwarder.poll();
    expect(attempted).toEqual(["first", "first", "second"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("treats invalid_params (-32602) as a permanent refusal", async () => {
  const { root, dir } = sessionDir();
  try {
    writeTurn(dir, "transcript-turn.1-bad.json", { ...turn, turn_id: "bad" });
    let calls = 0;
    const forwarder = new TranscriptForwarder({
      root,
      call: async () => { calls++; throw Object.assign(new Error("invalid params"), { code: -32602 }); },
    });
    await forwarder.poll();
    expect(calls).toBe(1);
    expect(existsSync(path.join(dir, "transcript-turn.1-bad.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads only owned 0700 session directories under an owned 0700 root", async () => {
  const { root, dir } = sessionDir();
  const openDir = path.join(root, "open-session");
  mkdirSync(openDir, { mode: 0o755 });
  chmodSync(openDir, 0o755);
  const linkDir = path.join(root, "link-session");
  symlinkSync(dir, linkDir);
  try {
    writeTurn(dir, "transcript-turn.1-ok.json", { ...turn, turn_id: "ok" });
    writeTurn(openDir, "transcript-turn.1-open.json", { ...turn, turn_id: "open" });
    const calls: string[] = [];
    const forwarder = new TranscriptForwarder({ root, call: async (_method: string, params: { turn_id: string }) => { calls.push(params.turn_id); return {}; } });
    await forwarder.poll();
    expect(calls).toEqual(["ok"]);

    const foreign = new TranscriptForwarder({ root, uid: (process.getuid?.() ?? 0) + 1, call: async () => { calls.push("foreign"); return {}; } });
    await foreign.poll();
    expect(calls).toEqual(["ok"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rotates the bounded directory scan between polls", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omp-worker-"));
  try {
    chmodSync(root, 0o700);
    for (let index = 0; index < 512; index++) {
      mkdirSync(path.join(root, `session-${String(index).padStart(4, "0")}`), { mode: 0o700 });
    }
    const last = path.join(root, "z-session");
    mkdirSync(last, { mode: 0o700 });
    writeTurn(last, "transcript-turn.1-late.json", { ...turn, turn_id: "late" });
    const calls: string[] = [];
    const forwarder = new TranscriptForwarder({ root, call: async (_method: string, params: { turn_id: string }) => { calls.push(params.turn_id); return {}; } });
    await forwarder.poll();
    expect(calls).toEqual([]);
    await forwarder.poll();
    expect(calls).toEqual(["late"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("ignores other files and directories in the hooks root", async () => {
  const { root, dir } = sessionDir();
  try {
    writeFileSync(path.join(dir, "integration-agent-of-empires.omp.json"), "{}");
    writeFileSync(path.join(root, "session_id"), "x");
    const calls: unknown[] = [];
    const forwarder = new TranscriptForwarder({ root, call: async (...args: unknown[]) => { calls.push(args); return {}; } });
    await forwarder.poll();
    expect(calls).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
