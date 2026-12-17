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
// version above the verified release.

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

function read(file: string): string {
  return readFileSync(file, "utf8");
}

function replaceExact(file: string, from: string, to: string): void {
  const text = read(file);
  if (!text.includes(from)) {
    console.error(`Could not find ${JSON.stringify(from)} in ${file}`);
    process.exit(1);
  }
  if (from !== to) writeFileSync(file, text.split(from).join(to));
}

const packageText = read(PACKAGE_PATH);
const peer = packageText.match(/"@oh-my-pi\/pi-coding-agent":\s*"(>=(\d+\.\d+\.\d+)\s+<(\d+)\.0\.0)"/);
if (!peer) {
  console.error(`Could not find the OMP peer dependency range in ${PACKAGE_PATH}`);
  process.exit(1);
}
const currentRange = peer[1]!;
const lower = peer[2]!;
const currentUpper = Number(peer[3]);

if (Bun.semver.satisfies(version, currentRange)) {
  console.log(`OMP ${version} is already inside the supported range ${currentRange}.`);
  process.exit(0);
}

const releaseMajor = Number(version.split(".")[0]);
const nextUpper = releaseMajor + 1;
if (!Number.isInteger(releaseMajor) || nextUpper <= currentUpper) {
  console.error(`OMP ${version} cannot be added by widening ${currentRange}.`);
  process.exit(1);
}

const nextRange = `>=${lower} <${nextUpper}.0.0`;

// omp-extension/package.json
replaceExact(PACKAGE_PATH, `"@oh-my-pi/pi-coding-agent": "${currentRange}"`, `"@oh-my-pi/pi-coding-agent": "${nextRange}"`);

// aoe-plugin.toml (comma-separated range)
replaceExact(MANIFEST_PATH, `provider_versions = [">=${lower}, <${currentUpper}.0.0"]`, `provider_versions = [">=${lower}, <${nextUpper}.0.0"]`);

// tests/omp-native-smoke-extension.ts
replaceExact(SMOKE_PATH, `"${currentRange}"`, `"${nextRange}"`);

// tests/manifest/src/lib.rs
const manifestTestText = read(MANIFEST_TEST_PATH);
const acceptedEnd = "\n        ] {\n            assert!(integration.provider_compat(version).is_ok()";
if (!manifestTestText.includes(acceptedEnd)) {
  console.error(`Could not find the accepted version list in ${MANIFEST_TEST_PATH}`);
  process.exit(1);
}
const added = [];
for (let major = currentUpper; major < nextUpper; major++) {
  added.push(`            "${major}.0.0",`, `            "${major}.0.1",`, `            "${major}.99.99",`);
}
const acceptedUpdated = manifestTestText.replace(acceptedEnd, `\n${added.join("\n")}${acceptedEnd}`);
const rejectedPattern = /(for version in \[)([^\]]*)(\] \{\n            assert!\(integration\.provider_compat\(version\)\.is_err\(\))/;
const rejectedMatch = acceptedUpdated.match(rejectedPattern);
if (!rejectedMatch) {
  console.error(`Could not find the rejected version list in ${MANIFEST_TEST_PATH}`);
  process.exit(1);
}
const rejectedPrevious = `"${currentUpper}.0.0"`;
const rejectedNext = `"${nextUpper}.0.0"`;
if (!rejectedMatch[2]!.includes(rejectedPrevious)) {
  console.error(`Could not find ${rejectedPrevious} in ${MANIFEST_TEST_PATH}`);
  process.exit(1);
}
const rejectedUpdated = acceptedUpdated.replace(
  rejectedPattern,
  (_match, head: string, body: string, tail: string) => `${head}${body.replace(rejectedPrevious, rejectedNext)}${tail}`,
);
writeFileSync(MANIFEST_TEST_PATH, rejectedUpdated);

// README.md
const supportedFrom = `\`${lower}\` up to, but excluding, \`${currentUpper}.0.0\``;
const supportedTo = `\`${lower}\` up to, but excluding, \`${nextUpper}.0.0\``;
replaceExact(README_PATH, supportedFrom, supportedTo);
const majorList: string[] = [];
for (let major = Number(lower.split(".")[0]); major < nextUpper; major++) majorList.push(`${major}.x`);
const joinedMajors = majorList.length > 2
  ? `${majorList.slice(0, -1).join(", ")}, and ${majorList.at(-1)}`
  : majorList.join(" and ");
const readmeText = read(README_PATH);
const updatedReadme = readmeText.replace(/Future OMP [0-9.x, and]+ releases are assumed compatible/, `Future OMP ${joinedMajors} releases are assumed compatible`);
if (updatedReadme === readmeText) {
  console.error(`Could not find the future OMP release sentence in ${README_PATH}`);
  process.exit(1);
}
writeFileSync(README_PATH, updatedReadme);

console.log(`Widened the supported OMP range from ${currentRange} to ${nextRange}.`);
