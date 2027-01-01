# Changelog

All notable changes to OMP Integration will be documented in this file.

The format follows [Conventional Commits](https://www.conventionalcommits.org/).

## [0.10.0](https://github.com/agent-of-empires/plugin-omp/compare/v0.9.1...v0.10.0) (2027-01-01)


### Features

* **acp:** add an OMP pass-through proxy ([#57](https://github.com/agent-of-empires/plugin-omp/issues/57)) ([bc7c7fb](https://github.com/agent-of-empires/plugin-omp/commit/bc7c7fb58c58b3409801b876ab5d890055af51ca))
* declare OMP store route and launch grammar ([#62](https://github.com/agent-of-empires/plugin-omp/issues/62)) ([e268e42](https://github.com/agent-of-empires/plugin-omp/commit/e268e42ae2f897eb336871c04e28e007ec6f7617))
* declare pane transcript turns at API 47 ([#52](https://github.com/agent-of-empires/plugin-omp/issues/52)) ([b20155d](https://github.com/agent-of-empires/plugin-omp/commit/b20155d3eee37a1e181a157c6b48bc18948652bb))


### Bug Fixes

* **hooks:** allow Git merge and autosquash messages ([#55](https://github.com/agent-of-empires/plugin-omp/issues/55)) ([8fdff93](https://github.com/agent-of-empires/plugin-omp/commit/8fdff9305f3d1d16375576f073aefe8635e5eb3a))
* **release:** preserve the verified tag when publishing ([#58](https://github.com/agent-of-empires/plugin-omp/issues/58)) ([a2da7da](https://github.com/agent-of-empires/plugin-omp/commit/a2da7da0d0acb14888c49255951dd12114b150b0))

## [0.9.1](https://github.com/agent-of-empires/plugin-omp/compare/v0.9.0...v0.9.1) (2026-12-22)


### Bug Fixes

* let the lowest marker on screen decide the pane-rule status ([#41](https://github.com/agent-of-empires/plugin-omp/issues/41)) ([74d81be](https://github.com/agent-of-empires/plugin-omp/commit/74d81bea2a017ad280c864fb313d980fe0cc5ee8))

## [0.9.0](https://github.com/agent-of-empires/plugin-omp/compare/v0.8.1...v0.9.0) (2026-12-19)


### Features

* **ci:** update OMP compatibility automatically ([#35](https://github.com/agent-of-empires/plugin-omp/issues/35)) ([0fb02f9](https://github.com/agent-of-empires/plugin-omp/commit/0fb02f92338b21a5f3cd6b7c957d1d901dd35fcf))


### Bug Fixes

* **omp:** detect the built-in ask prompt waiting state ([#38](https://github.com/agent-of-empires/plugin-omp/issues/38)) ([0450f9c](https://github.com/agent-of-empires/plugin-omp/commit/0450f9cdd010f1d40902c9040f6a5b24ebc11fba))
* **omp:** keep pane status tied to the root session ([#39](https://github.com/agent-of-empires/plugin-omp/issues/39)) ([f9a8d02](https://github.com/agent-of-empires/plugin-omp/commit/f9a8d02a696bb1b640fd2333d30a274c0547568d))

## [0.8.1](https://github.com/agent-of-empires/plugin-omp/compare/v0.7.0...v0.8.1) (2026-12-18)


### Features

* declare the pane fallback at API 39 ([#32](https://github.com/agent-of-empires/plugin-omp/issues/32)) ([e8b8f4a](https://github.com/agent-of-empires/plugin-omp/commit/e8b8f4a19597c291c68ef578e327d2fbad2e7a4d))

## [0.7.0](https://github.com/agent-of-empires/plugin-omp/compare/v0.6.1...v0.7.0) (2026-12-11)


### Features

* publish the OMP session id for host-side capture ([#28](https://github.com/agent-of-empires/plugin-omp/issues/28)) ([443ce2a](https://github.com/agent-of-empires/plugin-omp/commit/443ce2ac89580a16f86ae23e001a5118e631e58b))

## [0.6.1](https://github.com/agent-of-empires/plugin-omp/compare/v0.6.0...v0.6.1) (2026-12-11)


### Bug Fixes

* **omp:** bridge OMP 19 tool approvals ([c4daf75](https://github.com/agent-of-empires/plugin-omp/commit/c4daf751eac1db844f995c441346e667f431e2e3)), closes [#30](https://github.com/agent-of-empires/plugin-omp/issues/30)
* **test:** compare manifest version against package.json ([#33](https://github.com/agent-of-empires/plugin-omp/issues/33)) ([60ad8b3](https://github.com/agent-of-empires/plugin-omp/commit/60ad8b375679019517722f3ed2fee8b57cc6b614))

## [0.6.0] - 2026-11-22

### Changed
- Accept stable OMP 19.x releases by widening the manifest provider range and the extension peer requirement to `>=18.10.4, <20.0.0`, and update the native smoke's version check. OMP `19.0.1` keeps every extension API this adapter uses, so no code change was needed.

## [0.5.0] - 2026-11-16

### Changed
- **Breaking:** Require AoE `1.24.0` or newer for launch and detection declarations. Older hosts reject the manifest and keep the bundled OMP fallback.
- **Breaking:** Rename the plugin id from `omp.agent-of-empires` to `agent-of-empires.omp`, which changes the report sidecar names and does not upgrade an existing 0.4.x install. Uninstall the old id before installing 0.5.0.
- Match the OMP extension package version to the release so the 0.4.x and 0.5.0 extensions, which write different report sidecar names, no longer share one version string.
- Accept stable OMP releases from 18.10.4 through major version 18 in both the manifest and extension peer requirements, and update the native smoke's version check.
- Declare core's OMP launch, resume, capture, YOLO, sandbox environment, and native status detection through AoE agent declarations.
- Declare bounded provider versions, the OMP launch command, and explicit native reply capability.
- Read the loaded OMP package version and align provider support bounds with the native reply API.
- Match schema-1 report fields and reject external question answers after parent cancellation.
- Run the disposable-HOME native smoke without a model turn.
- Check supported stable OMP releases with compatibility tests and the native startup smoke; flag out-of-range releases for manual review.

### Fixed
- Validate the manifest against AoE `1.24.0`, the first released host that accepts API 21, instead of a staged schema that rejects it, and replace the README's stale "current hosts cannot load this manifest" note with the `1.24.0` requirement.
- Replace unsupported `resume_arg` metadata with the agent resume declaration.
- Replace the stale host-merge warning with the actual launch/discovery and report/reply installation requirements.
- Keep automatic continuations running and preserve waiting while a native question or approval is open.
