# OMP integration for Agent of Empires

Provider-native OMP session status, structured pane transcript turns and explicit approval/question replies in AoE's terminal session list, and a pass-through ACP proxy for OMP's structured view. This repository was scaffolded from the [official AoE plugin template](https://github.com/agent-of-empires/plugin-template), then specialized for the paired integration; its worker is a small forwarder for finished OMP turns.

## Separate runtime targets

This repository contains three runtime targets:

- `aoe-plugin.toml` is the AoE plugin manifest. From a checkout, install it with `aoe plugin install --dev .` and approve its `runtime.worker`, `session.integration`, `session.transcript.provide` and `acp.agent.provide` capabilities through AoE's normal install flow. The runtime build step writes two launchers that pin the `node` that ran the build: `.aoe-build/omp-worker` starts `omp-worker/index.mjs`, and `.aoe-build/omp-proxy` starts the ACP proxy. The worker needs a Node that provides `Promise.withResolvers` (Node 22 or newer); if you change Node, rebuild the launchers so they pin the new executable. The id sits in the reserved `agent-of-empires.*` namespace, so a plain `aoe plugin install` or `gh:` install is refused until core's featured index pins a release of this repository.
- `omp-extension/` is the provider-native OMP extension. The manifest declares it under `agent_integrations.extension`, so AoE offers to install `omp-extension/index.ts` as `extensions/agent-of-empires-omp.ts` in OMP's config directory on the first OMP session. You can instead install it manually with `omp plugin install "$PWD/omp-extension"`; use one install path so OMP does not load two copies. Both artifacts support stable OMP releases from `18.10.4` up to, but excluding, `20.0.0`; `18.10.3` lacks the approval-key API required by the native reply bridge.
- `src/proxy.ts` is the ACP proxy for OMP's structured view. See [Structured view (ACP proxy)](#structured-view-acp-proxy).

Future OMP 18.x and 19.x releases are assumed compatible under SemVer; regressions will be patched as needed. Prereleases are excluded by the version requirements. The disposable-HOME report smoke previously passed on `18.10.4`, `18.11.1`, `18.11.3`, and `18.16.0`, and passed on `19.7.1` when that release was added to the supported range. The 19.x range extension was checked against `19.0.1`'s published extension typings, where the extension API this adapter uses (the `VERSION` export, `ExtensionAPI.pi`, `ui.askDialog`, `ui.approve`, `ui.onTerminalInput`, the lifecycle/approval events, and the `app.approval.approve` and `tui.select.cancel` keybindings) is unchanged; not every supported release has been individually verified in the smoke.

This manifest requires AoE `1.32.0` or newer, below `2.0.0`: it declares `api_version = 75` and `aoe_version = ">=1.32.0, <2.0.0"`. AoE `1.32.0` is the first release that accepts API 75, including the `launch.startup_turns` and `launch.fork` declarations; it also accepts the `launch.env`, `launch.managed_argv` and `launch.resume_command` declarations. It also accepts the `session.transcript.provide` grant and the `sessions.transcript.append` RPC (API 47, agent-of-empires#6812), the companion-extension declaration (API 46), the declared pane rules used for status whenever the launch has no fresh report (agent-of-empires#6818, API 39), and the `extension_sidecar` capture backend (agent-of-empires#6060, API 34). Hosts older than `1.32.0` reject the manifest with an unsupported-API-version or incompatible-host-version error and keep the bundled OMP fallback, so an older host cannot load this plugin. An approved, enabled declaration supersedes that fallback for `omp`, which is what makes the released plugin authoritative.

The manifest declares OMP's command, launch flags, argument and startup-turn grammar, fork, sandbox environment, resume and capture behavior, and status detection. The extension declaration relocates its install directory with `PI_CODING_AGENT_DIR` when that variable is set, so a custom store keeps its companion extension beside it. Status is the extension's report whenever a fresh one describes this launch. While the launch has none, which covers both the moment before the first publication and a report that has gone stale, declared pane rules read the screen: the terminal errors and error banner, the ask, approval, selector and question footers, the retry countdown and labels, loader frames carrying an interrupt hint, and the interrupt row above the turn timer. The lowest marker on screen wins, as in the bundled OMP adapter: an error or prompt rule accepts only rows below it that cannot open a newer marker, and an activity rule counts only near the bottom. Nothing matching reads idle. They stay coarser than that adapter, since a rule is a single regex of at most 256 bytes; that approximation applies only while a fresh report is missing. The extension writes the provider session ID into the session's AoE integration directory as `session_id.<launch id>`, taken from the `AOE_SESSION_SOURCE` the launch sets, so an earlier launch's id is never read as this launch's conversation; the same ID in reports is correlation only. A sandboxed launch mounts that directory and names it in `AOE_INTEGRATION_DIR`, so the extension writes where the host reads without deriving a path from a uid it does not have. A rootful container writes these files as root with mode 0644 inside the host-owned 0700 mount, so a non-root host can read them, and the extension accepts the host-owned mount and host-written 0600 reply.

Install the manifest with AoE's plugin manager. Accept AoE's offer to install the companion extension when it first creates an OMP session, or install the extension manually with `omp plugin install "$PWD/omp-extension"`. Use one extension install path. Existing OMP sessions do not load newly installed extensions; restart the OMP process or start a new OMP session.

## Structured view (ACP proxy)

The manifest takes over AoE's built-in `omp` agent in the structured view. AoE starts `.aoe-build/omp-proxy` in front of the same `omp acp` command. The proxy relays that stream unchanged and only adds its hello to the `initialize` result.

When AoE launches the Featured plugin's proxy, `/new` and `/clear` start a fresh OMP conversation in the same AoE Session. AoE does not send either reset command to the model. `/compact` and `/compact <instructions>` go to OMP as standalone turns in the current conversation. OMP's own compaction response is shown, including when there was nothing to compact. A development install, a custom ACP command that takes precedence, or startup fallback does not get the plugin's execution aliases. An existing worker keeps the execution rules it launched with.

- The proxy runs its TypeScript sources with the pinned `node`, which must be 22.18 or newer. The `PATH` at session start does not matter. In a sandboxed session the proxy still runs on the host.
- When the proxy cannot start, AoE starts plain `omp acp` and the session shows an "Oh My Pi features unavailable" notice.
- AoE lists no sessions to import from a proxied agent, so importing an OMP session is unavailable while the plugin is active ([agent-of-empires#7797](https://github.com/agent-of-empires/agent-of-empires/issues/7797)).
- AoE does not probe a proxied agent, so its model and mode choices appear after the first OMP session.

## Behavior

Only the top-level OMP session publishes the managed pane's status and conversation identity. A quiet launch or session switch reports idle.

Each finished top-level OMP turn is also recorded for AoE's structured surface. While a turn runs, the extension collects the opening user prompt, each assistant message's text, and every finished tool call, with an argument preview and its result text. A turn is limited to 127 entries and 1 MiB of stored text; text and tool results are truncated to their per-entry limits. When a turn reaches either limit, the collector evicts the oldest tool entries and, if needed, the oldest earlier assistant entries, so the opening user prompt and the final assistant answer are kept. A long turn can therefore omit some earlier tool calls and text, and the recorded transcript is not necessarily complete. When the terminal `agent_end` arrives, the extension writes the turn as `transcript-turn.<timestamp>-<turn id>.json` beside the status report in the session's integration directory. The plugin worker watches that directory on the host, takes the session id from its name (`AOE_INSTANCE_ID`), and calls `sessions.transcript.append` for each turn file. A turn file is removed once the host accepts the turn or reports it as a duplicate, and on permanent refusals; retryable refusals such as `handoff_pending` keep it for the next poll and hold back that session's later turns so appends stay in order. The worker reads only a hooks root and session directories that are real directories, owned by its uid, with mode 0700. `session.transcript.provide` makes the host report `structured.transcript: plugin` on the session's surfaces document, so a device opted into structured view draws the turns as cards. That render needs an AoE `1.31.0` or newer client: AoE `1.30.0` accepts the grant, the appended turns and the same surfaces document, but its web dashboard has no per-device structured view, so a `1.30.0` client shows no cards.

The OMP extension observes the approval and question prompts OMP exposes to it through the shared terminal UI and, from OMP `19.4.3`, through the approval broker, and publishes schema-1 provider status and prompt snapshots, including the runtime version, provider session correlation ID, live writer PID, monotonically changing revision, and native reply key strings (`F12`). The manifest opts into replies because this adapter has a real interactive bridge; status-only integrations need no fake reply keys. In AoE's session list, select the matching OMP session and press `a` to open the approval or question dialog. AoE validates each reply against the current prompt, then writes it to a private integration sidecar and delivers it through the existing terminal transport. The OMP extension maps approval/cancel replies to OMP's configured keybindings and submits question answers through OMP's native dialog. Native completion or cancellation rejects later sidebar answers.

Which prompts those are follows the runtime. OMP 18 through 19.2 hand handlers the UI object the host calls, so `ui.approve` and `ui.askDialog` prompts publish there, and extension-handler `ui.askDialog` prompts publish only where that shared-UI wrap is effective (OMP 18–19.2). OMP `19.4.3` and later report approvals through `tool_approval_requested`/`tool_approval_resolved` with the broker fields and answer them with `ctx.resolveToolApproval`. The built-in `ask` tool renders through `formDialog` from OMP `18.18.3` and on `19.x`, where this extension does not observe the dialog itself; `18.10.4`–`18.18.2` route that tool through `ui.askDialog` instead. To keep status accurate on every supported runtime, the extension tracks the `ask` tool execution lifecycle and publishes `waiting` without a reply prompt while the question is open. OMP `19.3.0`–`19.4.2` approvals stay native: those versions emit approval events without the broker fields and expose no resolver, so this bridge cannot publish or answer them. Prompts that stay native are answered in OMP's terminal.

OMP remains the approval authority. The extension does not intercept tool execution or approve calls for AoE; there is no AoE approval broker, per-tool gate, or `--auto-approve`. If extension observation or reply delivery fails, OMP's native prompt remains available.

Automatic continuations and pending background work remain running; wherever the extension observes a prompt, it takes precedence as waiting: an approval on OMP 18–19.2 and `19.4.3`+, or a question the extension sees through the shared UI (the built-in `ask` on `18.10.4`–`18.18.2`, extension-handler `ui.askDialog` prompts on OMP 18–19.2). The built-in `ask` tool from `18.18.3` and on `19.x` publishes `waiting` through its in-flight tool call, without a reply prompt, so it stays answerable in OMP's terminal. OMP emits the tool start event before `ask` waits for earlier tools in the same batch, so a batched question can report `waiting` briefly before its dialog opens. Approvals on `19.3.0`–`19.4.2` stay native and do not necessarily report waiting, and a fresh activity report outranks the pane rules, so the fallback cannot correct that status while one is current. AoE must also validate that the report writer belongs to the managed pane: the extension alone cannot prevent an unrelated live process with an inherited instance ID from overwriting the shared report.

The AoE manifest grant authorizes AoE's integration report and reply path; it does not authorize OMP's in-process extension code. The two artifacts are separate trust and runtime targets.

## Development and checks

```bash
cd omp-extension && bun test ../tests
```

`src/proxy-sdk/` is copied from [plugin-claude](https://github.com/agent-of-empires/plugin-claude/tree/c3c2fa6/src/proxy-sdk). The changes are `.ts` import paths and no constructor parameter properties, so node can strip the types, and a line splitter that copies a long line once. `tests/aoe-e2e.ts` runs the proxy on a released AoE with a fake `omp` and its own `HOME`. It needs tmux:

```bash
AOE_BIN=/path/to/aoe-1.32.0 bun test ./tests/aoe-e2e.ts
```

To exercise the Featured-only commands, use a debug binary built from an unmodified AoE release tag and point the same fixture at a clean plugin source snapshot. It pins the snapshot hash in an isolated test index and installs from a local Git fixture. Published binaries ignore the index override and exercise only the negative controls.

```bash
AOE_BIN=/path/to/tag-build/aoe AOE_FEATURED_E2E_TREE=/path/to/plugin-source \
  bun test ./tests/aoe-e2e.ts --test-name-pattern Featured
```

Validate the manifest against the pinned AoE API 75 schema with `cargo test --locked --manifest-path tests/manifest/Cargo.toml`. The pin is AoE `v1.32.0`, the first release whose host accepts API 75, so the test asserts the shipped manifest validates cleanly there, that the declarations are rejected at `api_version = 20`, that the pane rules are rejected at `api_version = 38`, that the extension declaration is rejected at `api_version = 45`, that the `session.transcript.provide` grant is rejected at `api_version = 46`, and that startup turns are rejected at `api_version = 74`. It also asserts the worker runtime declaration and its launcher build step. The Bun suite covers the turn collector (including eviction at the entry and 1 MiB limits), the turn file the extension writes on `agent_end`, and the worker's turn forwarding, retry order, directory ownership checks and rotating scan rules.

The runtime smoke uses an isolated disposable `HOME`, exercises OMP extension loading and report publication without submitting a prompt to a model, and does not modify the user's OMP configuration:

```bash
OMP_BIN=omp ./tests/omp-native-smoke.sh
```

Set `OMP_BIN` to the command or path of an installed supported OMP release when the default `omp` executable differs.

### OMP release updates

`.github/workflows/omp-updates.yml` checks the latest stable [OMP release](https://github.com/can1357/oh-my-pi/releases) daily or on manual dispatch. It verifies the published Linux binary checksum, runs `scripts/update-omp-compat.ts` to stage a widened range in the working tree, and runs the full Bun suite, the manifest test, and the native startup smoke against that candidate tree. When a release passes, a separate job without the downloaded binary opens or updates the `chore/omp-compat` pull request with the same range change in the manifest, the extension peer requirement, the manifest compatibility test, the native smoke, and this README. When a release fails the checks, it opens or updates an issue for manual compatibility review. The smoke does not exercise interactive replies.

To widen the range for a release you verified by hand, run `bun scripts/update-omp-compat.ts <version>`.

This is a focused OMP example, not a general provider-extension bridge or a marketplace bundle. Coordinated installation, upgrades, and release packaging are out of scope.

## Release

Release Please opens a PR with the next version and changelog. If GitHub
requests approval to run the bot's checks, select **Approve workflows to run**
on the latest commit. Review the release PR and merge after CI passes.

Before using this workflow, enable a tag ruleset that covers stable release
tags and blocks updates and deletions without bypass, while allowing Release
Please to create tags. The publisher cannot lock a tag during publication.

A retry leaves invalid or unexpected draft assets untouched. Ask a maintainer
to inspect the draft if publication stops for this reason or if workflow files
changed on `main` after the tagged commit. A retry of an older version does not
replace a newer stable release as Latest. If a newer run supersedes a pending
publisher, retry the unpublished draft from `main`.

The merge tags the release commit and creates a draft. GitHub Actions checks
that exact commit and uploads the source archive and SHA-256 before making
it public. Retry an unpublished draft with
`gh workflow run release.yml --ref main -f tag=vX.Y.Z`. Do not move release tags
or use this workflow to change an already published release.

If Release Please fails before creating a draft, fix the failure and rerun
**Release Please** from `main` (`gh workflow run release-please.yml --ref main`).
Use `release.yml` only after a draft exists. If a tag exists but the draft
cannot be recovered, leave the tag unchanged and ask a maintainer to recover
the draft for that exact commit.

## License

MIT
