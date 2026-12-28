import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  mkdirSync(dir);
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
    expect(existsSync(path.join(dir, "transcript-turn.2-bad.json"))).toBe(false);
    expect(existsSync(path.join(dir, "transcript-turn.3-broken.json"))).toBe(false);

    const permanent = new TranscriptForwarder({
      root,
      call: async () => { throw Object.assign(new Error("gone"), { kind: "session_not_found" }); },
    });
    await permanent.poll();
    expect(existsSync(path.join(dir, "transcript-turn.1-pending.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
