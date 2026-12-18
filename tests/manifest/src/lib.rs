#[cfg(test)]
mod tests {
    use aoe_plugin_api::{
        agent_integration::{
            AgentCaptureBackend, AgentCaptureContext, AgentDetectionMode, AgentIntegrationStatus,
            AgentPaneRuleDeclaration, AgentResumeDeclaration, AgentYoloDeclaration,
            PaneRuleMatcher,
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

    /// The pinned host accepts API 46, so the shipped manifest must validate cleanly there.
    #[test]
    fn manifest_matches_omp_agent_contract() {
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse against the pinned AoE schema");
        if let Err(error) = manifest.validate() {
            panic!("the manifest must validate against the pinned API 46 host: {error:?}");
        }
        assert_eq!(manifest.api_version, 46);
        assert_eq!(manifest.aoe_version.as_deref(), Some(">=1.29.0"));
        assert!(manifest.host_compat("1.29.0").is_ok());
        assert!(manifest.host_compat("1.28.0").is_err());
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
        assert!(manifest
            .capabilities
            .iter()
            .any(|cap| cap.as_str() == "session.integration"));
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
            Some("PI_CODING_AGENT_DIR")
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
        // Error, then the modal footers, then the activity hints, in that order:
        // a live prompt is answered before a stale countdown is believed.
        let statuses: Vec<_> = pane.iter().map(|rule| rule.status).collect();
        let expected = [
            AgentIntegrationStatus::Error,
            AgentIntegrationStatus::Error,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Waiting,
            AgentIntegrationStatus::Running,
            AgentIntegrationStatus::Running,
            AgentIntegrationStatus::Running,
            AgentIntegrationStatus::Running,
        ];
        assert_eq!(statuses, expected);
        for (index, rule) in pane.iter().enumerate() {
            assert!(
                rule.matcher().is_ok(),
                "pane rule {index} must carry exactly one matcher"
            );
        }
        for marker in [
            "error: retry budget exhausted",
            "error: retry failed after",
            "current prompt to answer",
            "enter select · n note",
            "space toggle · enter ",
            "enter submit · ↑/↓ scroll",
        ] {
            assert!(
                pane.iter()
                    .any(|rule| rule.contains.as_deref() == Some(marker)),
                "the manifest must keep the {marker:?} marker"
            );
        }
        assert!(integration.reply_fallback.is_none());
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
}
