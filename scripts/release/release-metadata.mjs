import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export const ROOT_MANIFEST = "Cargo.toml";
export const LOCKFILE = "Cargo.lock";
export const CHANGELOG = "CHANGELOG.md";
export const RUST_TOOLCHAIN = "rust-toolchain.toml";
export const SERVICE_LOCK = "scripts/contracts/service.lock.json";
export const WORKSPACE_RELEASE_CRATES = [
  { name: "receiver-core", manifest: "crates/receiver-core/Cargo.toml" },
  { name: "receiver-core-ffi", manifest: "crates/receiver-core-ffi/Cargo.toml" },
];
export const VERIFIED_CANDIDATE_MARKER = "\n\n<!-- verified-candidate: ";

const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

export function defaultReadFromRoot(rootDir = DEFAULT_ROOT) {
  return (relPath) => {
    try {
      return readFileSync(join(rootDir, relPath), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
}

export function defaultWriteFromRoot(rootDir = DEFAULT_ROOT) {
  return (relPath, content) => {
    writeFileSync(join(rootDir, relPath), content);
  };
}

export function requireOptionValue(argv, index, optionName) {
  const value = argv[index + 1];
  if (value === undefined || value === "" || value.startsWith("-")) {
    throw new Error(`Missing value for option ${optionName}`);
  }
  return value;
}

export function isStableVersion(version) {
  return typeof version === "string" && STABLE_SEMVER.test(version);
}

export function requireVersion(version, label = "Cargo version") {
  if (!isStableVersion(version)) {
    throw new Error(`Expected stable SemVer ${label} (X.Y.Z), found ${String(version)}`);
  }
  return version;
}

export function requireCommitSha(sha, label = "commit SHA") {
  if (typeof sha !== "string" || !FULL_SHA.test(sha)) {
    throw new Error(`Expected 40-character lowercase ${label}, found ${String(sha)}`);
  }
  return sha;
}

export function validateServiceContract(contract, label = SERVICE_LOCK) {
  const { repository, tag, commit } = contract ?? {};
  if (typeof repository !== "string" || !REPOSITORY_PATTERN.test(repository)) {
    throw new Error(`Invalid service contract repository in ${label}`);
  }
  if (typeof tag !== "string" || !tag.trim()) {
    throw new Error(`Invalid service contract tag in ${label}`);
  }
  requireCommitSha(commit, `service contract commit in ${label}`);
  return { repository, tag, commit };
}

export function compareVersions(left, right) {
  requireVersion(left);
  requireVersion(right);
  const leftParts = left.split(".").map(BigInt);
  const rightParts = right.split(".").map(BigInt);
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] > rightParts[index] ? 1 : -1;
    }
  }
  return 0;
}

export function patchAfter(version) {
  requireVersion(version);
  return version.replace(/\d+$/, (patch) => String(BigInt(patch) + 1n));
}

function tomlSections(text) {
  return (text ?? "").split(/(?=^\[)/m);
}

function sectionWithHeader(text, header, file) {
  const matching = tomlSections(text).filter(
    (section) => section.startsWith(`${header}\n`) || section.startsWith(`${header}\r\n`),
  );
  if (matching.length !== 1) {
    throw new Error(`Expected one ${header} section in ${file}`);
  }
  return matching[0];
}

export function workspacePackageSection(text, file = ROOT_MANIFEST) {
  const section = sectionWithHeader(text, "[workspace.package]", file);
  const version = /^version\s*=\s*"([^"]+)"[ \t]*(?=\r?$)/m.exec(section)?.[1];
  return { section, version: requireVersion(version, `workspace version in ${file}`) };
}

export function updateWorkspaceVersion(text, version, file = ROOT_MANIFEST) {
  requireVersion(version);
  const { section } = workspacePackageSection(text, file);
  const updated = section.replace(
    /^version\s*=\s*"[^"]+"([ \t]*(?=\r?$))/m,
    `version = "${version}"$1`,
  );
  return text.replace(section, () => updated);
}

export function verifyWorkspaceCrateInheritance(text, crateName, file) {
  const section = sectionWithHeader(text, "[package]", file);
  const namePattern = new RegExp(`^name\\s*=\\s*"${crateName}"[ \\t]*\\r?$`, "m");
  if (!namePattern.test(section)) {
    throw new Error(`Expected package "${crateName}" in ${file}`);
  }
  if (/^version\s*=\s*"[^"]*"[ \t]*\r?$/m.test(section)) {
    throw new Error(`${file} must inherit version.workspace = true instead of hardcoding version`);
  }
  if (!/^version\.workspace\s*=\s*true[ \t]*\r?$/m.test(section)) {
    throw new Error(`Expected version.workspace = true in ${file}`);
  }
}

export function lockPackageSection(text, packageName, file = LOCKFILE) {
  const namePattern = new RegExp(`^name\\s*=\\s*"${packageName}"[ \\t]*\\r?$`, "m");
  const matching = tomlSections(text)
    .filter((section) => section.startsWith("[[package]]\n") || section.startsWith("[[package]]\r\n"))
    .filter((section) => namePattern.test(section));
  if (matching.length !== 1) {
    throw new Error(`Expected one "${packageName}" [[package]] entry in ${file}`);
  }
  const section = matching[0];
  const version = /^version\s*=\s*"([^"]+)"[ \t]*(?=\r?$)/m.exec(section)?.[1];
  if (!version) {
    throw new Error(`Missing version for "${packageName}" in ${file}`);
  }
  return { section, version };
}

export function updateLockVersions(text, version, file = LOCKFILE) {
  requireVersion(version);
  let next = text;
  for (const { name } of WORKSPACE_RELEASE_CRATES) {
    const { section } = lockPackageSection(next, name, file);
    const updated = section.replace(
      /^version\s*=\s*"[^"]+"([ \t]*(?=\r?$))/m,
      `version = "${version}"$1`,
    );
    next = next.replace(section, () => updated);
  }
  return next;
}

export function readUniffiVersion(lockText, file = LOCKFILE) {
  const { version } = lockPackageSection(lockText, "uniffi", file);
  return requireVersion(version, `uniffi version in ${file}`);
}

export function readRustToolchain(toolchainText, file = RUST_TOOLCHAIN) {
  const section = sectionWithHeader(toolchainText, "[toolchain]", file);
  const channel = /^channel\s*=\s*"([^"]+)"[ \t]*(?=\r?$)/m.exec(section)?.[1];
  if (!channel) {
    throw new Error(`Expected channel in ${file}`);
  }
  return channel;
}

export function readServiceContract(serviceLockText, file = SERVICE_LOCK) {
  let parsed;
  try {
    parsed = JSON.parse(serviceLockText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}: ${error.message}`);
  }
  return validateServiceContract(parsed, file);
}

export function extractChangelogNotes(changelogText, version) {
  requireVersion(version);
  if (typeof changelogText !== "string") {
    throw new Error(`Missing ${CHANGELOG}`);
  }
  const sections = changelogText.replace(/\r\n/g, "\n").split(/^## /m).slice(1);
  const matching = sections.filter((section) => section.split("\n")[0] === version);
  const notes = matching[0]?.slice(version.length).trim();
  if (matching.length !== 1 || !notes || notes.includes(VERIFIED_CANDIDATE_MARKER)) {
    throw new Error(`Expected one nonempty changelog section for ${version}`);
  }
  return notes;
}

export function renderChangelog(existing, version, entries) {
  requireVersion(version);
  const [preamble, ...sections] = (existing ?? "# Changelog\n")
    .replace(/\r\n/g, "\n")
    .trimEnd()
    .split(/\n+(?=## )/);
  const kept = sections.filter((section) => section.split("\n")[0] !== `## ${version}`);
  return (
    [preamble, `## ${version}`, entries.map((entry) => `- ${entry}`).join("\n"), ...kept].join(
      "\n\n",
    ) + "\n"
  );
}

export function verifyWorkspaceVersion(read, { requireChangelog = false } = {}) {
  const version = workspacePackageSection(read(ROOT_MANIFEST), ROOT_MANIFEST).version;
  for (const { name, manifest } of WORKSPACE_RELEASE_CRATES) {
    verifyWorkspaceCrateInheritance(read(manifest), name, manifest);
  }
  const lockText = read(LOCKFILE);
  for (const { name } of WORKSPACE_RELEASE_CRATES) {
    const locked = requireVersion(
      lockPackageSection(lockText, name, LOCKFILE).version,
      `${name} version in ${LOCKFILE}`,
    );
    if (locked !== version) {
      throw new Error(
        `${name} version in ${LOCKFILE} (${locked}) does not match workspace version (${version})`,
      );
    }
  }
  const notes = requireChangelog ? extractChangelogNotes(read(CHANGELOG), version) : null;
  return { version, notes };
}
