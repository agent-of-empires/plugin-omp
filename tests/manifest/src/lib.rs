#[cfg(test)]
mod tests {
    use aoe_plugin_api::{
        agent_integration::{
            AgentCaptureBackend, AgentCaptureContext, AgentDetectionMode, AgentIntegrationStatus,
            AgentResumeDeclaration, AgentYoloDeclaration,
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

    /// The pinned host accepts API 39, so the shipped manifest must validate cleanly there.
    #[test]
    fn manifest_matches_omp_agent_contract() {
        let manifest: PluginManifest = toml::from_str(include_str!("../../../aoe-plugin.toml"))
            .expect("plugin manifest must parse against the pinned AoE schema");
        if let Err(error) = manifest.validate() {
            panic!("the manifest must validate against the pinned API 39 host: {error:?}");
        }
        assert_eq!(manifest.api_version, 39);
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
        let mut api33 = manifest.clone();
        api33.api_version = 33;
        match api33.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error
                    .contains("launch.capture.backend = \"extension_sidecar\" requires api_version >= 34")),
                "{errors:?}"
            ),
            result => panic!("expected API 33 to reject the sidecar capture backend: {result:?}"),
        }
        let mut api38 = manifest.clone();
        api38.api_version = 38;
        match api38.validate() {
            Err(ManifestError::Invalid(errors)) => assert!(
                errors.iter().any(|error| error
                    .contains("detection.pane requires api_version >= 39")),
                "{errors:?}"
            ),
            result => panic!("expected API 38 to reject the pane rules: {result:?}"),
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
}
