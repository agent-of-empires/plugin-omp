#[cfg(test)]
mod tests {
    use aoe_plugin_api::{
        agent_integration::{
            AcpFailurePolicy, AgentCaptureBackend, AgentCaptureContext, AgentDetectionMode,
            AgentIntegrationStatus, AgentPaneRuleDeclaration, AgentResumeDeclaration,
            AgentYoloDeclaration, PaneRuleMatcher,
        },
        ManifestError, PluginManifest,
    };

    /// The version release-please writes into the OMP extension's package.json.
    fn extension_version() -> String {
        let package: serde_json::Value =
            serde_json::from_str(include_str!("../../../omp-extension/package.json"))
                .expect("omp-extension/package.json must parse");
        package["version"]
            .as_str()
            .expect("omp-extension/package.json must declare a version")
            .to_owned()
    }

    /// The pinned host accepts API 75, so the shipped manifest must validate cleanly there.
    #[test]
    fn manifest_matches_omp_agent_contract() {
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse against the pinned AoE schema");
        if let Err(error) = manifest.validate() {
            panic!("the manifest must validate against the pinned API 75 host: {error:?}");
        }
        assert_eq!(manifest.api_version, 75);
        assert_eq!(manifest.aoe_version.as_deref(), Some(">=1.32.0, <2.0.0"));
        assert!(manifest.host_compat("1.32.0").is_ok());
        assert!(manifest.host_compat("1.31.0").is_err());
        assert!(manifest.host_compat("2.0.0").is_err());
        // Both files are bumped together by release-please, so compare them instead of
        // pinning a literal that goes stale on every release.
        assert_eq!(
            manifest.version,
            extension_version(),
            "aoe-plugin.toml and omp-extension/package.json versions must match"
        );
        let mut api20 = manifest.clone();
        api20.api_version = 20;
        match api20.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error.contains("declarations require api_version >= 21")),
                "{errors:?}"
            ),
            result => panic!("expected API 20 declarations to be rejected: {result:?}"),
        }
        let mut api38 = manifest.clone();
        api38.api_version = 38;
        match api38.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error.contains("detection.pane requires api_version >= 39")),
                "{errors:?}"
            ),
            result => panic!("expected API 38 to reject the pane rules: {result:?}"),
        }
        let mut api45 = manifest.clone();
        api45.api_version = 45;
        match api45.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error.contains("extension requires api_version >= 46")),
                "{errors:?}"
            ),
            result => panic!("expected API 45 to reject the extension declaration: {result:?}"),
        }
        let mut api46 = manifest.clone();
        api46.api_version = 46;
        match api46.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error.contains(
                    "session.transcript.provide capability requires api_version >= 47"
                )),
                "{errors:?}"
            ),
            result => panic!("expected API 46 to reject the transcript grant: {result:?}"),
        }
        let mut api74 = manifest.clone();
        api74.api_version = 74;
        match api74.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error.contains(
                    "launch.startup_turns requires api_version >= 75"
                )),
                "{errors:?}"
            ),
            result => panic!("expected API 74 to reject startup turns: {result:?}"),
        }
        for capability in [
            "runtime.worker",
            "session.integration",
            "session.transcript.provide",
            "acp.agent.provide",
        ] {
            assert!(
                manifest.capabilities.iter().any(|cap| cap.as_str() == capability),
                "missing capability {capability}"
            );
        }
        match manifest.runtime.as_ref().expect("worker runtime") {
            aoe_plugin_api::RuntimeSpec::Command { command, build, .. } => {
                assert_eq!(command, &[".aoe-build/omp-worker".to_string()]);
                assert_eq!(build.len(), 1);
                assert_eq!(
                    build[0].command,
                    &["node".to_string(), "scripts/write-worker-launcher.mjs".to_string()]
                );
            }
            other => panic!("expected a command runtime, got {other:?}"),
        }
        let [integration] = manifest.agent_integrations.as_slice() else {
            panic!("expected one integration")
        };
        assert_eq!(integration.tool, "omp");
        assert_eq!(integration.command.as_deref(), Some("omp"));
        assert!(integration.replies);
        for version in [
            "18.10.4",
            "18.11.1",
            "18.11.2",
            "18.11.3",
            "18.16.0",
            "18.17.0",
            "18.99.99",
            "19.0.0",
            "19.0.1",
            "19.99.99",
        ] {
            assert!(integration.provider_compat(version).is_ok(), "{version}");
        }
        for version in ["18.10.3", "20.0.0", "19.0.1-rc.1", "18.17.0-rc.1", "invalid"] {
            assert!(integration.provider_compat(version).is_err(), "{version}");
        }
        let launch = integration.launch.as_ref().expect("launch");
        assert_eq!(launch.oneshot_flag.as_deref(), Some("-p"));
        assert_eq!(
            launch.instruction_flag.as_deref(),
            Some("--append-system-prompt {}")
        );
        assert_eq!(launch.model_flag.as_deref(), Some("--model"));
        assert_eq!(
            launch.install_hint.as_deref(),
            Some("curl -fsSL https://omp.sh/install | sh")
        );
        assert_eq!(
            launch
                .container_env
                .get("PI_CODING_AGENT_DIR")
                .map(String::as_str),
            Some("/root/.omp/agent")
        );
        assert!(
            !launch.env.contains_key("PI_CODING_AGENT_DIR"),
            "launch.env must not override a user-configured OMP store root"
        );
        assert_eq!(
            launch.fork.as_ref().map(|fork| fork.args.as_str()),
            Some("--fork {parent}")
        );
        let managed_argv = launch.managed_argv.as_ref().expect("managed argv");
        for option in ["--session-dir", "--profile", "--cwd"] {
            assert!(
                managed_argv.value_options.iter().any(|value| value == option),
                "managed argv must declare {option}"
            );
        }
        let startup_turns = launch.startup_turns.as_ref().expect("startup turns");
        for option in ["--profile", "--resume", "--session-dir", "--cwd"] {
            assert!(
                startup_turns
                    .value_options
                    .iter()
                    .chain(&startup_turns.optional_value_options)
                    .any(|value| value == option),
                "startup turns must declare {option}"
            );
        }
        assert_eq!(
            launch.yolo,
            Some(AgentYoloDeclaration::Flag {
                flag: "--auto-approve".into()
            })
        );
        assert_eq!(
            launch.resume,
            Some(AgentResumeDeclaration::Flag {
                flag: "--resume".into()
            })
        );
        let capture = launch.capture.as_ref().expect("capture");
        assert_eq!(capture.backend, AgentCaptureBackend::ExtensionSidecar);
        assert_eq!(capture.host, AgentCaptureContext::PaneScoped);
        assert_eq!(capture.sandbox, AgentCaptureContext::PaneScoped);
        let extension = integration.extension.as_ref().expect("extension");
        assert_eq!(extension.config_dir, ".omp/agent");
        assert_eq!(
            extension.config_dir_env_var.as_deref(),
            Some("PI_CODING_AGENT_DIR"),
            "extension installation must honor a user-configured OMP store root"
        );
        assert_eq!(extension.files.len(), 1);
        assert_eq!(extension.files[0].source, "omp-extension/index.ts");
        assert_eq!(
            extension.files[0].target,
            "extensions/agent-of-empires-omp.ts"
        );
        let detection = integration.detection.as_ref().expect("detection");
        assert_eq!(detection.mode, AgentDetectionMode::NativeOrPane);
        let pane = detection.pane.as_deref().expect("pane rules");
        for (index, rule) in pane.iter().enumerate() {
            assert!(
                rule.matcher().is_ok(),
                "pane rule {index} must carry exactly one matcher"
            );
        }
        assert!(integration.reply_fallback.is_none());
    }

    #[test]
    fn acp_profile_declares_driven_reset_and_native_compaction() {
        let manifest = PluginManifest::from_toml_str(include_str!("../../../aoe-plugin.toml"))
            .expect("profile validates on the API 75 host");
        let profile = manifest.agent_integrations[0]
            .profile
            .as_ref()
            .expect("OMP ACP profile");
        assert_eq!(profile.clear_aliases, ["/new", "/clear"]);
        assert_eq!(profile.clear_requires_driven_reset, Some(true));
        assert_eq!(profile.compact_aliases, ["/compact"]);
    }

    /// The proxy takes over core's built-in `omp` agent and wraps the same `omp acp`.
    #[test]
    fn acp_declaration_wraps_the_built_in_omp_agent() {
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse against the pinned AoE schema");
        let integration = &manifest.agent_integrations[0];
        let acp = integration.acp.as_ref().expect("acp");
        // Core only lets a takeover use the tool's own id.
        assert_eq!(acp.id, integration.tool);
        // An adapter or adapter arguments would replace the bundled `omp acp`.
        assert!(acp.adapter.is_none() && acp.adapter_args.is_empty());
        assert_eq!(acp.failure_policy, AcpFailurePolicy::NeutralBoot);
        assert_eq!(
            acp.compat
                .as_ref()
                .and_then(|compat| compat.expected_agent_name.as_deref()),
            Some("omp")
        );
        // Written by the runtime build step, beside the worker launcher.
        assert_eq!(acp.proxy.command, ".aoe-build/omp-proxy");
    }

    /// The pinned host reads `contains` against the lowered capture and `regex`
    /// against it as written, takes the first rule that matches, and reads idle
    /// when none does. Every screen here is shorter than its recent-line window.
    fn declared_status(
        pane: &[AgentPaneRuleDeclaration],
        screen: &str,
    ) -> Option<AgentIntegrationStatus> {
        let lowered = screen.to_lowercase();
        pane.iter().find_map(|rule| {
            let matched = match rule.matcher().expect("one matcher per rule") {
                PaneRuleMatcher::Contains(text) => lowered.contains(&text.to_lowercase()),
                PaneRuleMatcher::Regex(pattern) => regex::Regex::new(pattern)
                    .expect("the manifest's regex compiles")
                    .is_match(screen),
            };
            matched.then_some(rule.status)
        })
    }

    #[test]
    fn declared_pane_rules_read_the_screens_they_describe() {
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse against the pinned AoE schema");
        let pane = manifest.agent_integrations[0]
            .detection
            .as_ref()
            .and_then(|detection| detection.pane.as_deref())
            .expect("pane rules");
        for (screen, expected) in [
            (
                "Error: retry budget exhausted",
                Some(AgentIntegrationStatus::Error),
            ),
            (
                "error: retry failed after 10 attempts",
                Some(AgentIntegrationStatus::Error),
            ),
            (
                "the current prompt to answer",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "enter select · n note",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "space toggle · enter to confirm",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "enter submit · ↑/↓ scroll",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "│ ↑/↓ navigate · esc cancel │",
                Some(AgentIntegrationStatus::Waiting),
            ),
            // OMP 19.5 ask-form footers, with fixed words around themed keys.
            (
                "⏎ submit · n note · ↑/↓ move · ⇥ next field · ⎋ composer",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "␣ toggle · ⏎ next · n note · ↑/↓ move · ⇥ next field · ⎋ composer",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "↑/↓ highlight · ⏎ choose · n note · ⎋ close",
                Some(AgentIntegrationStatus::Waiting),
            ),
            // Other footer variants: ASCII key names, extra field actions, and hide/question hints.
            (
                "Enter submit · Up/Down move · Tab next field · Esc composer",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "Space toggle · Enter next · n note · Up/Down move · Tab next field · Esc composer · alt+h hide",
                Some(AgentIntegrationStatus::Waiting),
            ),
            (
                "type your own · Enter next · Up/Down move · Tab next field · Esc composer",
                Some(AgentIntegrationStatus::Waiting),
            ),
            // The footer words alone, or prose that resembles them, are not a prompt.
            ("move composer submit", None),
            (
                "Next steps · move Composer into the tools directory.",
                None,
            ),
            (
                "Highlight the changes · choose which files to close.",
                None,
            ),
            // Neither prose example may mask a live loader.
            (
                "⠋ Working… ⟦esc⟧\nNext steps · move Composer into the tools directory.",
                Some(AgentIntegrationStatus::Running),
            ),
            (
                "⠋ Working… ⟦esc⟧\nHighlight the changes · choose which files to close.",
                Some(AgentIntegrationStatus::Running),
            ),
            (
                "retrying (2/3) in 30s",
                Some(AgentIntegrationStatus::Running),
            ),
            ("⠋ Working… ⟦esc⟧", Some(AgentIntegrationStatus::Running)),
            // The interrupt hint must share the loader's line: a loader glyph
            // on the line above a hint does not read running.
            ("⠋\nWorking… ⟦esc⟧", None),
            // ASCII pipes are not modal borders, and "esc" inside a word is not
            // the key name.
            ("| Select a mode | description |", None),
            ("│ open file │ escape hatch │", None),
            // Neither false waiting verdict may mask a live loader.
            (
                "⠋ Working… ⟦esc⟧\n| Select a mode | description |",
                Some(AgentIntegrationStatus::Running),
            ),
            (
                "⠋ Working… ⟦esc⟧\n│ open file │ escape hatch │",
                Some(AgentIntegrationStatus::Running),
            ),
            ("esc working", Some(AgentIntegrationStatus::Running)),
            ("Processing… ⟦esc⟧", Some(AgentIntegrationStatus::Running)),
            // A stale countdown under a live modal footer: the footer is declared
            // first, so the modal wins.
            (
                "retrying (1/3) in 20\n│ ↑/↓ navigate · esc cancel │",
                Some(AgentIntegrationStatus::Waiting),
            ),
            // A parked composer: nothing matches, so the pane reads idle.
            ("╭────────────╮\n│ >          │\n╰────────────╯", None),
        ] {
            assert_eq!(declared_status(pane, screen), expected, "{screen:?}");
        }
    }

    /// Screens built from core's omp detector tests, read as core reads them without a
    /// pane title. Groups 1 to 7 are the misreads of plugin-omp#40, each with the
    /// opposite order beside it; the later groups say where core has no answer.
    #[test]
    fn pane_rules_read_screens_as_core_does() {
        use AgentIntegrationStatus::{Error, Idle, Running, Waiting};
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse");
        let pane = manifest.agent_integrations[0]
            .detection
            .as_ref()
            .and_then(|detection| detection.pane.as_deref())
            .expect("pane rules");
        let composer = "╭── π  > GPT-5.6 Sol ─╮\n╰─                   ─╯";
        let approval = "╭─ Allow tool: bash ───────────────────────────────────────╮\n│                                                          │\n│ Command: echo approval-probe                             │\n│                                                          │\n│  ❯ Approve                                               │\n│    Deny                                                  │\n│                                                          │\n│ up/down navigate  enter select  esc cancel               │\n│                                                          │\n╰──────────────────────────────────────────────────────────╯";
        let confirm = "╭─ Confirm operation ─────────────────────────────────────╮\n│                                                         │\n│  ❯ Yes                                                  │\n│    No                                                   │\n│                                                         │\n│ ↑/↓ navigate  ⏎ select  ⎋ cancel                        │\n│                                                         │\n╰─────────────────────────────────────────────────────────╯";
        let selector = "│ ❯ Approve │\n│ Deny │\n│ up/down navigate  enter select  esc cancel │";
        let statusline = "⎋ Working…\n⠏ 1s · 🖥 host";
        let band = "⎋ Working…\n⠸ 1s > model status";
        let error = "Error: Retry budget exhausted after 10 retries";
        let dismissed = " Dismissed when you send your next message.";
        let rule = "─".repeat(24);
        let over = |lines: &str| format!("{lines}\n{composer}");
        let sym = "◐ Locating audit config files ⟦esc⟧";
        let failed = "Error: Retry failed after 10 attempts";
        let ask = "╭─ Ask ────────────────────────────────────────╮\n│ Enter select · n note · ↑/↓ move · Esc       │\n╰──────────────────────────────────────────────╯";
        let ascii = "+-- Continue? ----------------+\n| > Yes                      |\n|   No                       |\n| up/down navigate  enter select  esc cancel |\n+----------------------------+";
        let question = "╭─ Question ─────╮\n│ > Proceed     │\n│   Stop        │\n│ Enter submit  Esc cancel │\n╰───────────────╯";
        let form = "⏎ submit · n note · ↑/↓ move · ⇥ next field · ⎋ composer";
        let choice = "↑/↓ highlight · ⏎ choose · n note · ⎋ close";
        let plugin = "PLUGIN\n".repeat(12);
        let footer = "│ Enter submit · ↑/↓ scroll │\n╰──────────────╯";
        let cases: Vec<(&str, String, Option<AgentIntegrationStatus>)> = vec![
            // 1. An interrupt row other than `⎋ Working…`, above the turn timer.
            ("interrupt row", "  ⎋ Running tests\n── ⚙ 1 · Test · ⏱ 4s ──\n❯\n⠦ 5s · 🖥 host".into(), Some(Running)),
            ("interrupt row over band", "  ⎋ Working…\n ⠦ 6s > ⬢ Sonnet > 🗺 Plan\n╰─ Ask anything ─╯".into(), Some(Running)),
            // 2. An answered approval with newer activity, or the composer, below it.
            ("activity below answered selector", format!("{selector}\n⎋ Running tests\n❯\n───────────────\n ⠏ 28s · 🖥 host"), Some(Running)),
            ("loader below answered approval", format!("{approval}\n⠋ Working… ⟦esc⟧\n{composer}"), Some(Running)),
            ("composer below answered selector", format!("{confirm}\n╭── π > GPT-6-Sol ─╮\n╰─ ─╯"), None),
            ("live selector below interrupt row", format!("⎋ Running tests\n{selector}\n❯\n───────────────\n ⠏ 28s · 🖥 host"), Some(Waiting)),
            ("live approval below loader", format!("⠸ Working… ⟦esc⟧\n{approval}"), Some(Waiting)),
            ("live selector above blocked band", format!("{confirm}\n  ⎋ Waiting\n╭── ⠋ 16s > model status ─╮\n╰─"), Some(Waiting)),
            // 3. A new turn below an old terminal error.
            ("statusline below error", format!("{error}\n{statusline}\n❯\n╰─"), Some(Running)),
            ("band below error", format!("{error}\n{band}\n╰─"), Some(Running)),
            ("loader below error", format!("{error}\n⠹ Reading audit fixtures ⟨esc⟩\n╭── π ─╮\n╰─ ─╯"), Some(Running)),
            ("error below statusline", format!("{statusline}\n╰─\n{error}"), Some(Error)),
            ("error below loader", format!("⠹ Reading audit fixtures ⟨esc⟩\n{error}"), Some(Error)),
            ("live approval below error", format!(" {error}: …\n{approval}"), Some(Waiting)),
            ("error below approval", format!("{approval}\n{error}"), Some(Error)),
            // 4. A symbolic loader frame, and one whose hint wraps.
            ("symbolic loader", over("◐ Locating audit config files ⟦esc⟧"), Some(Running)),
            ("wrapped symbolic loader", over("◐ Locating audit config files in parent tree\n ⟦esc⟧"), Some(Running)),
            ("wrapped maintenance", over("⠼ Compacting context...\n (esc to cancel)"), Some(Running)),
            ("bullet before hint", over("• The interrupt key is [esc]"), None),
            ("recap before hint", over("※ Working… ⟦esc⟧"), None),
            ("sentence before wrapped hint", over("✓ Done with step 3.\n See docs: press [esc]"), None),
            ("blank row before hint", over("→ Some heading\n\n The cancel key is [esc]"), None),
            ("symbolic prose", over("◐ Working through the explanation"), None),
            // 5. The provider error banner and omp's retry labels.
            ("retry label", over("retrying 2/3 in 5.0s: 429 Too Many Requests (rate limited)."), Some(Running)),
            ("retry label now", over("└─ retrying 2/3 now: 429 Too Many Requests (rate limited)."), Some(Running)),
            ("countdown below banner", format!("{rule}\n ✖ 429 Too Many Requests.\n{dismissed}\n{rule}\n⠋ Retrying (2/3) in 30s… (esc to cancel)\n{composer}"), Some(Running)),
            ("banner", format!("{rule}\n ✖ 429 Too Many Requests.\n{dismissed}\n{rule}\n{composer}"), Some(Error)),
            ("banner below label", over(&format!("retrying 2/3 now: 429…\n ✖ 429 Too Many Requests.\n{dismissed}")), Some(Error)),
            ("retry prose", over("I keep retrying 2/3 in my tests: still failing"), None),
            ("old banner", over(&format!("{dismissed}\n l1\n l2\n l3\n l4")), None),
            // 6. A question dialog's `submit  cancel` footer and an ASCII-border selector.
            ("question dialog", "╭─ Question ─────╮\n│ > Proceed     │\n│   Stop        │\n│ Enter submit  Esc cancel │\n╰───────────────╯".into(), Some(Waiting)),
            ("input dialog", "╭────────────────────╮\n│ >                  │\n│ ⏎ submit  ⎋ cancel │\n│                    │\n╰────────────────────╯\nCAVEMAN".into(), Some(Waiting)),
            ("ascii confirmation", "+-- Continue? ----------------+\n| > Yes                      |\n|   No                       |\n| up/down navigate  enter select  esc cancel |\n+----------------------------+".into(), Some(Waiting)),
            ("draft with footer words", "╭────────────────────╮\n│ Normal draft       │\n│ Enter submit · Esc cancel │\n╰─ Other draft      ─╯".into(), None),
            // 7. An old error line after a later turn finished.
            ("old error", over(" Error: Retry failed after 10 attempts: …\n OK\n Done.\n Next\n Final"), None),
            ("recent error", over(" Error: Retry failed after 10 attempts: …\n OK"), Some(Error)),
            // Two or three markers on one screen: the lowest decides.
            ("selector, activity, selector", format!("{selector}\n⎋ Running tests\n{selector}"), Some(Waiting)),
            ("error, selector, activity, selector", format!("{error}\n{selector}\n⎋ Running tests\n{selector}"), Some(Waiting)),
            ("approval, loader, approval", format!("{approval}\n⠋ Working… ⟦esc⟧\n{approval}"), Some(Waiting)),
            ("selector then composer", format!("{selector}\n{composer}"), None),
            ("selector, error, OK, composer", format!("{selector}\n{error}\n OK\n{composer}"), Some(Error)),
            ("approval, error, OK, composer", format!("{approval}\n{error}\n OK\n{composer}"), Some(Error)),
            ("failed then symbolic", format!("{failed}\n{sym}"), Some(Running)),
            ("error then symbolic", format!("{error}\n{sym}"), Some(Running)),
            ("error then wrapped symbolic", format!("{error}\n◐ Locating audit config files\n ⟦esc⟧"), Some(Running)),
            ("error, symbolic, composer", format!("{error}\n{sym}\n{composer}"), Some(Running)),
            ("banner then symbolic", format!("{dismissed}\n{sym}"), Some(Running)),
            ("error then ascii loader", format!("{error}\n/ Running requested echo probe [esc]"), Some(Running)),
            ("error then star loader", format!("{failed}\n✦ Locating audit config files ⟦esc⟧"), Some(Running)),
            ("error then dash loader", format!("{failed}\n- Locating audit config files ⟦esc⟧"), Some(Running)),
            ("error then pipe loader", format!("{failed}\n| Locating audit config files ⟦esc⟧"), Some(Running)),
            ("error then backslash loader", format!("{failed}\n\\ Locating audit config files ⟦esc⟧"), Some(Running)),
            ("star loader then error", format!("✦ Locating audit config files ⟦esc⟧\n{failed}"), Some(Error)),
            ("loader then narrow ask panel", "⠹ Reading audit fixtures ⟨esc⟩\n│ Enter submit · ↑/↓ scroll · Esc              │\n╰──────────────────────────────────────────────╯".into(), Some(Waiting)),
            ("star loader then approval", format!("✦ Locating audit config files ⟦esc⟧\n{approval}"), Some(Waiting)),
            ("symbolic then error", format!("{sym}\n{error}"), Some(Error)),
            ("approval, symbolic, composer", format!("{approval}\n{sym}\n{composer}"), Some(Running)),
            ("selector then two-row activity", format!("{selector}\n{statusline}"), Some(Running)),
            ("selector, error, activity", format!("{selector}\n{error}\n{statusline}\n❯\n╰─"), Some(Running)),
            ("ask above composer", format!("{ask}\n{composer}"), Some(Waiting)),
            ("ask, loader, composer", format!("{ask}\n⠋ Working… ⟦esc⟧\n{composer}"), Some(Running)),
            ("ascii then composer", format!("{ascii}\n{composer}"), None),
            ("ascii, loader, composer", format!("{ascii}\n⠋ Working… ⟦esc⟧\n{composer}"), Some(Running)),
            ("question then composer", format!("{question}\n{composer}"), None),
            ("question, loader, composer", format!("{question}\n⠋ Working… ⟦esc⟧\n{composer}"), Some(Running)),
            ("error then question", format!("{error}\n{question}"), Some(Waiting)),
            ("selector then retry label", format!("{selector}\nretrying 2/3 now: 429 Too Many Requests"), Some(Running)),
            // OMP 19.5 ask forms, which core's detector does not name: live above the
            // composer, answered once a newer marker is below.
            ("form above composer", format!("{form}\n{composer}"), Some(Waiting)),
            ("choice above composer", format!("{choice}\n{composer}"), Some(Waiting)),
            ("loader above form", format!("⠋ Working… ⟦esc⟧\n{form}"), Some(Waiting)),
            ("form then statusline", format!("{form}\n{statusline}"), Some(Running)),
            ("form then interrupt row", format!("{form}\n  ⎋ Running tests\n── ⚙ 1 · Test · ⏱ 4s ──\n⠦ 5s · 🖥 host"), Some(Running)),
            ("form then retry label", format!("{form}\nretrying 2/3 now: 429 Too Many Requests"), Some(Running)),
            ("form then processing", format!("{form}\nProcessing… ⟦esc⟧"), Some(Running)),
            ("form then loader", format!("{form}\n⠋ Working… ⟦esc⟧\n{composer}"), Some(Running)),
            ("form then ascii loader", format!("{form}\n- Running requested echo probe [esc]"), Some(Running)),
            ("form then error", format!("{form}\n{error}"), Some(Error)),
            ("choice then statusline", format!("{choice}\n{statusline}"), Some(Running)),
            // A question the user hid stays pending until a new turn runs.
            ("hidden ask", format!("  Esc Busy\nAsk hidden: Continue? · Finish or clear the current prompt to answer · Alt+J show · Esc cancel\n{composer}"), Some(Waiting)),
            ("hidden ask, short", format!("  Esc Busy\nAsk hidden: Continue? · Alt+H/Enter show · Esc cancel\n{composer}"), Some(Waiting)),
            ("hidden timed ask", format!("  Esc Busy\nAsk (60s) hidden: ……\n{composer}"), Some(Waiting)),
            ("activity below hidden ask", "Ask hidden: Continue? · Alt+H/Enter show · Esc cancel\n\n  Esc New work\n ⠋ 2s > model\n╰─".into(), Some(Running)),
            ("hidden ask above blocked band", "  Esc Busy\nAsk hidden: Continue? · Alt+H/Enter show · Esc cancel\n ⠋ 1s > model\n╰─ Draft".into(), Some(Waiting)),
            // Any loader below any prompt footer is a new turn; a prompt below it is live.
            ("ask footer then star loader", format!("{footer}\n✦ Locating files ⟦esc⟧"), Some(Running)),
            ("form then star loader", format!("{form}\n✦ Locating files ⟦esc⟧\n{composer}"), Some(Running)),
            ("form then slash loader", format!("{form}\n/ Locating files [esc]\n{composer}"), Some(Running)),
            ("form then pipe loader", format!("{form}\n| Locating files [esc]\n{composer}"), Some(Running)),
            ("selector then processing", format!("{selector}\nProcessing… ⟦esc⟧"), Some(Running)),
            ("selector then nerd font interrupt row", format!("{selector}\n\u{f12b7} Running tests\n⠏ 1s · 🖥 host"), Some(Running)),
            ("processing then selector", format!("Processing… ⟦esc⟧\n{selector}"), Some(Waiting)),
            ("selector above nerd font blocked band", format!("{selector}\n  \u{f12b7} Waiting\n╭── ⠋ 16s > model status ─╮\n╰─"), Some(Waiting)),
            ("ask footer then banner", format!("{footer}\n ✖ 429 Too Many Requests.\n{dismissed}"), Some(Error)),
            // Extension footer rows below the composer push every marker up.
            ("ascii ask above footer rows", format!("+- Ask --------+\n| preview line |\n+--------------+\n| Space toggle · Enter next · Tab/Left/Right question · Esc cancel |\n+--------------+\n{plugin}"), Some(Waiting)),
            ("nerd font ask above footer rows", format!("╭─ Ask (9s) ───╮\n│ preview line │\n├──────────────┤\n│ \u{f1050} toggle · \u{f0311} next · \u{f12b7} cancel │\n╰──────────────╯\n{plugin}"), Some(Waiting)),
            ("resume picker above footer rows", format!("╭─ Resume Session ───╮\n│ > Saved task │\n│ [⏎ select · ⇥ current folder · ⎋ cancel] │\n╰────────────────────╯\n{plugin}"), Some(Waiting)),
            ("paste question above footer rows", format!("  Esc Busy\n╭─ Question ─────╮\n│ > Proceed     │\n│ Esc to paste inline │\n╰───────────────╯\n{plugin}"), Some(Waiting)),
            ("wrapped dismissal above footer rows", format!("--------------------\n ✘ Provider denied request\n Dismissed when you\n send your next\n message.\n--------------------\n pi > model\n╰─\n{plugin}"), Some(Error)),
            ("long countdown below banner", format!("--------------------\n AOE failure\n{dismissed}\n--------------------\n\n ⠋ Retrying (1/2) in 2h30m…\n\n╰─\n{plugin}"), Some(Running)),
            ("compaction below banner", format!("--------------------\n AOE failure\n{dismissed}\n--------------------\n\n ⠋ Auto server compaction…\n\n╰─\n{plugin}"), Some(Running)),
            ("remapped cancel hint below banner", format!("--------------------\n AOE failure\n{dismissed}\n--------------------\n\n ⠋ Compacting context... (q to cancel)\n π > model\n╰─\n{plugin}"), Some(Running)),
            ("interrupt row without timer", format!("Output\n\n  ⎋ Any activity label\n\n╰─\n{plugin}"), Some(Running)),
            ("timer above footer rows", format!("Output\n\n  Esc Busy\n ⠋ 1s > model\n╰─\n{plugin}"), Some(Running)),
            ("retry key hint", format!("Output\n\n  Ctrl+R to retry\n\n╰─\n{plugin}"), None),
            ("error quoted in a draft", format!("╭── pi > model ──╮\n│ Error: Retry budget exhausted after 10 retries │\n╰─ F5 to retry ─╯\n{plugin}"), None),
        ];
        // An idle rule and no match both read idle on the host.
        for (name, screen, expected) in cases {
            assert_eq!(
                declared_status(pane, &screen).unwrap_or(Idle),
                expected.unwrap_or(Idle),
                "{name}:\n{screen}"
            );
        }
    }
}
