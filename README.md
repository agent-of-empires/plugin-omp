# OMP integration for Agent of Empires

Provider-native OMP session status and explicit approval/question replies in AoE's terminal session list. This repository was scaffolded from the [official AoE plugin template](https://github.com/agent-of-empires/plugin-template), then specialized for the paired integration; the template's generic JSON-RPC worker is omitted because this manifest does not declare a worker runtime.

## Separate runtime targets

This repository contains two independently installed artifacts:

- `aoe-plugin.toml` is the AoE plugin manifest. From a checkout, install it with `aoe plugin install --dev .` and approve its `session.integration` capability through AoE's normal install flow. The id sits in the reserved `agent-of-empires.*` namespace, so a plain `aoe plugin install` or `gh:` install is refused until core's featured index pins a release of this repository.
- `omp-extension/` is the provider-native OMP extension. Install it separately with `omp plugin install "$PWD/omp-extension"`. Both artifacts support stable OMP releases from `18.10.4` up to, but excluding, `20.0.0`; `18.10.3` lacks the approval-key API required by the native reply bridge.

Future OMP 18.x and 19.x releases are assumed compatible under SemVer; regressions will be patched as needed. Prereleases are excluded by the version requirements. The disposable-HOME report smoke passed on `18.10.4`, `18.11.1`, `18.11.3`, `18.16.0`, `19.4.8`, and `19.7.1`. The approval reply bridge was exercised end to end on `19.4.8` (broker events and `ctx.resolveToolApproval`), `19.2.0` (the shared-UI `ui.approve` wrap and configured-key replies), and `18.16.0` (the same wrap path); OMP `19.3.0`–`19.4.2` give handlers a per-extension UI wrapper before the approval broker exists, so their approvals stay native. Not every supported release has been individually verified.

This manifest requires an AoE host that accepts `api_version = 34` and reads the `extension_sidecar` capture backend (`agent-of-empires#6060`; the capture backend is declared in `aoe-plugin-api` and consumed in `src/plugin/agent_integration.rs` of the core repo). AoE `1.27.0` is the first release that does: it declares API 35 and includes the backend, so this manifest installs on `1.27.0` and later, nightlies from that release on included. Hosts older than `1.27.0` reject the manifest with an unsupported-API-version or invalid-declaration error and keep the bundled OMP fallback, so an older host cannot load this plugin. An approved, enabled declaration supersedes that fallback for `omp`, which is what makes the released plugin authoritative.

The manifest declares OMP's command, launch flags, sandbox environment, resume and capture behavior, and native-only status detection. The extension writes the provider session ID into the session's AoE integration directory as `session_id.<launch id>`, taken from the `AOE_SESSION_SOURCE` the launch sets, so an earlier launch's id is never read as this launch's conversation; the same ID in reports is correlation only. A sandboxed launch mounts that directory and names it in `AOE_INTEGRATION_DIR`, so the extension writes where the host reads without deriving a path from a uid it does not have.

Install each artifact with its own plugin manager. Existing OMP sessions do not load newly installed extensions; restart the OMP process or start a new OMP session.

## Behavior

The OMP extension publishes schema-1 provider status and prompt snapshots, including the runtime version, provider session correlation ID, live writer PID, monotonically changing revision, and native reply key strings (`F12`). The manifest opts into replies because this adapter has a real interactive bridge; status-only integrations need no fake reply keys. In AoE's session list, select the matching OMP session and press `a` to open the approval or question dialog. AoE validates each reply against the current prompt, then writes it to a private integration sidecar and delivers it through the existing terminal transport. Native completion or cancellation rejects later sidebar answers.

The observation path follows the runtime. OMP 18 through 19.2 hand handlers the UI object the host calls, so the extension wraps `ui.approve` and `ui.askDialog`; approval prompts publish there. Allow replies send the runtime's configured approve keys (`getKeys` through 19.1, `keysFor` from 19.2), falling back to OMP's fixed Ctrl+Enter/Ctrl+Q when `app.approval.approve` is unbound. Deny replies send only the configured `tui.select.cancel` key: cancel has no fixed chord, and guessing one could approve the call when Escape is bound to approve, so an unbound cancel leaves the denial unanswered for OMP's native prompt. OMP `19.3.0`–`19.4.2` emit approval events without the broker fields and expose no resolver, so this bridge cannot publish or answer their approvals; those stay native. OMP `19.4.3` and later report approvals through `tool_approval_requested`/`tool_approval_resolved` with the broker fields and let extensions answer them with `ctx.resolveToolApproval` (`allow` is this call only, `deny` refuses), with the snapshot and reply schema unchanged. The built-in `ask` tool renders through `formDialog` on `19.x` and from `18.18.3`, where this extension does not observe it; the `18.10.4`–`18.18.2` releases route that tool through `ui.askDialog` instead. `ui.askDialog` prompts from extension handlers are published only where the shared-UI wrap is effective (OMP 18–19.2).

OMP remains the approval authority. The extension does not intercept tool execution or approve calls for AoE; there is no AoE approval broker, per-tool gate, or `--auto-approve`. If extension observation or reply delivery fails, OMP's native prompt remains available.

Automatic continuations and pending background work remain running; wherever the extension observes a prompt—an approval on OMP 18–19.2 and `19.4.3`+, a question through the shared UI on OMP 18–19.2—it takes precedence as waiting. AoE must also validate that the report writer belongs to the managed pane: the extension alone cannot prevent an unrelated live process with an inherited instance ID from overwriting the shared report.

The AoE manifest grant authorizes AoE's integration report and reply path; it does not authorize OMP's in-process extension code. The two artifacts are separate trust and runtime targets.

## Development and checks

```bash
cd omp-extension && bun test ../tests
```

Validate the manifest against the pinned AoE schema with `cargo test --locked --manifest-path tests/manifest/Cargo.toml`. The pin is the `v1.27.0` release, the first host that gates `extension_sidecar` at `api_version >= 34`; the test asserts the shipped manifest validates cleanly there, that API 20 rejects the declarations, and that API 33 rejects the sidecar capture backend.

The runtime smoke uses an isolated disposable `HOME`, exercises OMP extension loading and report publication without submitting a prompt to a model, and does not modify the user's OMP configuration:

```bash
OMP_BIN=omp ./tests/omp-native-smoke.sh
```

Set `OMP_BIN` to the command or path of an installed supported OMP release when the default `omp` executable differs.

### OMP release updates

`.github/workflows/omp-updates.yml` checks the latest stable [OMP release](https://github.com/can1357/oh-my-pi/releases) daily or on manual dispatch. It verifies the published Linux binary checksum, runs `scripts/update-omp-compat.ts` to stage a widened range in the working tree, and runs the full Bun suite, the manifest test, and the native startup smoke against that candidate tree. When a release passes, a separate job without the downloaded binary opens or updates the `chore/omp-compat` pull request with the same range change in the manifest, the extension peer requirement, the manifest compatibility test, the native smoke, and this README. When a release fails the checks, it opens or updates an issue for manual compatibility review. The smoke does not exercise interactive replies.

To widen the range for a release you verified by hand, run `bun scripts/update-omp-compat.ts <version>`.

This is a focused OMP example, not a general provider-extension bridge or a marketplace bundle. Coordinated installation, upgrades, and release packaging are out of scope.

## License

MIT
