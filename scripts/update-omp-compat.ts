// Widens the supported OMP range so it covers a verified stable OMP release.
// Usage: bun scripts/update-omp-compat.ts <version>
//
// Every file that pins the OMP provider range is updated together:
//   - omp-extension/package.json (peerDependencies)
//   - aoe-plugin.toml (agent_integrations.provider_versions)
//   - tests/omp-native-smoke-extension.ts (smoke version check)
//   - tests/manifest/src/lib.rs (manifest compatibility test)
//   - README.md (supported range text)
// The range keeps its lower bound and widens the upper bound to the next major
// version above the verified release. All files are validated and prepared in
// memory before any file is written, so a mismatch leaves every file unchanged.

import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("usage: bun scripts/update-omp-compat.ts <stable-version>");
  process.exit(2);
}

const PACKAGE_PATH = "omp-extension/package.json";
const MANIFEST_PATH = "aoe-plugin.toml";
const SMOKE_PATH = "tests/omp-native-smoke-extension.ts";
const MANIFEST_TEST_PATH = "tests/manifest/src/lib.rs";
const README_PATH = "README.md";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function replaceIn(file: string, text: string, from: string, to: string): string {
  if (!text.includes(from)) fail(`Could not find ${JSON.stringify(from)} in ${file}`);
  return text.split(from).join(to);
}

const original = new Map<string, string>([
  PACKAGE_PATH,
  MANIFEST_PATH,
  SMOKE_PATH,
  MANIFEST_TEST_PATH,
  README_PATH,
].map(file => [file, readFileSync(file, "utf8")]));

const packageText = original.get(PACKAGE_PATH)!;
const peer = packageText.match(/"@oh-my-pi\/pi-coding-agent":\s*"(>=(\d+\.\d+\.\d+)\s+<(\d+)\.0\.0)"/);
if (!peer) fail(`Could not find the OMP peer dependency range in ${PACKAGE_PATH}`);
const currentRange = peer[1]!;
const lower = peer[2]!;
const currentUpper = Number(peer[3]);

// Validate that every file declares the same range before deciding it is current.
const manifestText = original.get(MANIFEST_PATH)!;
const manifestRange = `provider_versions = [">=${lower}, <${currentUpper}.0.0"]`;
if (!manifestText.includes(manifestRange)) fail(`${MANIFEST_PATH} does not declare ${manifestRange}`);
const smokeText = original.get(SMOKE_PATH)!;
if (!smokeText.includes(`"${currentRange}"`)) fail(`${SMOKE_PATH} does not declare ${currentRange}`);
const manifestTestText = original.get(MANIFEST_TEST_PATH)!;
const rejectedPattern = /(for version in \[)([^\]]*)(\] \{\n            assert!\(integration\.provider_compat\(version\)\.is_err\(\))/;
const rejected = manifestTestText.match(rejectedPattern);
if (!rejected || !rejected[2]!.includes(`"${currentUpper}.0.0"`)) {
  fail(`${MANIFEST_TEST_PATH} does not reject ${currentUpper}.0.0`);
}
const acceptedPattern =
  /(for version in \[\n)([\s\S]*?)(\n        \] \{\n            assert!\(integration\.provider_compat\(version\)\.is_ok\(\))/;
const accepted = manifestTestText.match(acceptedPattern);
if (!accepted || !accepted[2]!.includes(`"${currentUpper - 1}.99.99"`)) {
  fail(`${MANIFEST_TEST_PATH} does not accept ${currentUpper - 1}.99.99`);
}
const readmeText = original.get(README_PATH)!;
const supportedFrom = `\`${lower}\` up to, but excluding, \`${currentUpper}.0.0\``;
if (!readmeText.includes(supportedFrom)) fail(`${README_PATH} does not declare ${supportedFrom}`);
const futurePattern = /Future OMP [0-9.x, and]+ releases are assumed compatible/;
if (!futurePattern.test(readmeText)) fail(`${README_PATH} does not state the future OMP range`);

if (Bun.semver.satisfies(version, currentRange)) {
  console.log(`OMP ${version} is already inside the supported range ${currentRange}.`);
  process.exit(0);
}

const releaseMajor = Number(version.split(".")[0]);
const nextUpper = releaseMajor + 1;
if (!Number.isInteger(releaseMajor) || nextUpper <= currentUpper) {
  fail(`OMP ${version} cannot be added by widening ${currentRange}.`);
}

const nextRange = `>=${lower} <${nextUpper}.0.0`;
const updated = new Map(original);

// omp-extension/package.json
updated.set(
  PACKAGE_PATH,
  replaceIn(PACKAGE_PATH, packageText, `"@oh-my-pi/pi-coding-agent": "${currentRange}"`, `"@oh-my-pi/pi-coding-agent": "${nextRange}"`),
);

// aoe-plugin.toml (comma-separated range)
updated.set(
  MANIFEST_PATH,
  replaceIn(MANIFEST_PATH, manifestText, manifestRange, `provider_versions = [">=${lower}, <${nextUpper}.0.0"]`),
);

// tests/omp-native-smoke-extension.ts
updated.set(SMOKE_PATH, replaceIn(SMOKE_PATH, smokeText, `"${currentRange}"`, `"${nextRange}"`));

// tests/manifest/src/lib.rs
const added: string[] = [];
for (let major = currentUpper; major < nextUpper; major++) {
  added.push(`            "${major}.0.0",`, `            "${major}.0.1",`, `            "${major}.99.99",`);
}
const acceptedEnd = "\n        ] {\n            assert!(integration.provider_compat(version).is_ok()";
const acceptedUpdated = replaceIn(
  MANIFEST_TEST_PATH,
  manifestTestText,
  acceptedEnd,
  `\n${added.join("\n")}${acceptedEnd}`,
);
const rejectedUpdated = acceptedUpdated.replace(
  rejectedPattern,
  (_match, head: string, body: string, tail: string) =>
    `${head}${body.replace(`"${currentUpper}.0.0"`, `"${nextUpper}.0.0"`)}${tail}`,
);

// README.md
const majorList: string[] = [];
for (let major = Number(lower.split(".")[0]); major < nextUpper; major++) majorList.push(`${major}.x`);
const joinedMajors = majorList.length > 2
  ? `${majorList.slice(0, -1).join(", ")}, and ${majorList.at(-1)}`
  : majorList.join(" and ");
const readmeUpdated = replaceIn(
  README_PATH,
  readmeText,
  supportedFrom,
  `\`${lower}\` up to, but excluding, \`${nextUpper}.0.0\``,
).replace(futurePattern, `Future OMP ${joinedMajors} releases are assumed compatible`);

// The manifest test's rejected list is updated within its own array above, so
// verify the accepted list gained the new major and the rejected list lost it.
if (!acceptedUpdated.includes(`"${currentUpper}.99.99"`) || !rejectedUpdated.includes(`"${nextUpper}.0.0"`)) {
  fail(`Could not update the version lists in ${MANIFEST_TEST_PATH}`);
}
updated.set(MANIFEST_TEST_PATH, rejectedUpdated);
updated.set(README_PATH, readmeUpdated);

for (const [file, text] of updated) {
  if (text !== original.get(file)) writeFileSync(file, text);
}
console.log(`Widened the supported OMP range from ${currentRange} to ${nextRange}.`);
