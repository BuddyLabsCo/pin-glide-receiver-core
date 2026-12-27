import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkVersion, parseCliArgs, selectVersion, updateProposal } from "./auto-release-pr.mjs";
import {
  DEFAULT_ROOT,
  compareVersions,
  extractChangelogNotes,
  readRustToolchain,
  readServiceContract,
  readUniffiVersion,
  requireVersion,
  updateLockVersions,
  updateWorkspaceVersion,
} from "./release-metadata.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./auto-release-pr.mjs", import.meta.url));
const SHA_BEFORE = "1111111111111111111111111111111111111111";
const SHA_AFTER = "2222222222222222222222222222222222222222";
const SHA_PREV_RELEASE = "3333333333333333333333333333333333333333";
const SHA_TAG = "4444444444444444444444444444444444444444";
const SHA_PROPOSAL = "5555555555555555555555555555555555555555";
const SHA_STALE_REMOTE = "6666666666666666666666666666666666666666";

function sampleRootManifest(version = "0.1.0") {
  return `[workspace]
members = [
    "crates/receiver-core",
    "crates/receiver-core-ffi",
    "generated/http-client",
    "generated/wss-models",
]
resolver = "3"

[workspace.package]
version = "${version}"
edition = "2024"
rust-version = "1.99.1"
publish = false
`;
}

function sampleCrateManifest(name, versionLine = "version.workspace = true") {
  return `[package]
name = "${name}"
${versionLine}
edition.workspace = true
`;
}

function sampleLockfile(coreVersion = "0.1.0", ffiVersion = coreVersion) {
  return `version = 4

[[package]]
name = "pin-glide-http"
version = "1.0.4"

[[package]]
name = "pin-glide-wss"
version = "1.0.4"

[[package]]
name = "receiver-core"
version = "${coreVersion}"
dependencies = [
 "pin-glide-http",
 "pin-glide-wss",
]

[[package]]
name = "receiver-core-ffi"
version = "${ffiVersion}"
dependencies = [
 "receiver-core",
 "uniffi",
]

[[package]]
name = "uniffi"
version = "0.33.0"
`;
}

function sampleFiles({
  version = "0.1.0",
  coreLockVersion = version,
  ffiLockVersion = version,
  changelog = "# Changelog\n\n## 0.1.0\n\n- Initial release\n",
} = {}) {
  return new Map([
    ["Cargo.toml", sampleRootManifest(version)],
    ["crates/receiver-core/Cargo.toml", sampleCrateManifest("receiver-core")],
    ["crates/receiver-core-ffi/Cargo.toml", sampleCrateManifest("receiver-core-ffi")],
    ["Cargo.lock", sampleLockfile(coreLockVersion, ffiLockVersion)],
    ["CHANGELOG.md", changelog],
  ]);
}

function createHarness({
  files = sampleFiles(),
  changedPaths = ["crates/receiver-core/src/lib.rs"],
  tags = [],
  tagCommit = SHA_TAG,
  firstParentLog = [],
  mergeBases = null,
  mergedPrs = [],
  openPrs = [],
  previousBranchHead = "",
  remoteAutoReleaseHead = previousBranchHead,
  proposedVersionOnBranch = null,
  commits = ["feat: add portable host callback"],
  remoteRefs = null,
  onLsRemote = null,
  onPrList = null,
} = {}) {
  const initialSnapshot = new Map(files);
  const stagedPaths = new Set();
  let head = SHA_AFTER;
  let lsRemoteCalls = 0;
  let prListCalls = 0;
  let currentRemoteAutoRelease = remoteAutoReleaseHead;
  const gitCalls = [];
  const ghCalls = [];

  const read = (path) => (files.has(path) ? files.get(path) : null);
  const write = (path, content) => {
    files.set(path, content);
  };

  const defaultMergeBases = new Map([
    [`${SHA_AFTER}:${SHA_AFTER}`, SHA_AFTER],
    [`${tagCommit}:${SHA_AFTER}`, tagCommit],
    [`${SHA_AFTER}:${tagCommit}`, tagCommit],
    [`${SHA_BEFORE}:${SHA_AFTER}`, SHA_BEFORE],
    [`${SHA_AFTER}:${SHA_BEFORE}`, SHA_BEFORE],
  ]);
  if (mergeBases) {
    for (const [key, value] of mergeBases) defaultMergeBases.set(key, value);
  }

  const currentRemoteRefs = () =>
    remoteRefs ??
    new Map([
      ["refs/heads/main", SHA_AFTER],
      ...(currentRemoteAutoRelease ? [["refs/heads/auto-release", currentRemoteAutoRelease]] : []),
    ]);

  const git = (...args) => {
    gitCalls.push(args);
    const [cmd, ...rest] = args;
    if (cmd === "branch" && rest[0] === "--show-current") return "main";
    if (cmd === "status" && rest[0] === "--porcelain") return "";
    if (cmd === "rev-parse" && rest[0] === "HEAD") return head;
    if (cmd === "rev-parse" && rest[0].endsWith("^{commit}")) return tagCommit;
    if (cmd === "merge-base") {
      const [left, right] = rest;
      if (left === right) return left;
      const resolved = defaultMergeBases.get(`${left}:${right}`);
      if (!resolved) {
        throw new Error(`Unconfigured merge-base pair in test harness: ${left} vs ${right}`);
      }
      return resolved;
    }
    if (cmd === "diff" && rest.includes("--name-only") && rest.includes("-z")) {
      return changedPaths.join("\0");
    }
    if (cmd === "ls-tree") return changedPaths.join("\0");
    if (cmd === "tag" && rest[0] === "--list") return tags.join("\n");
    if (cmd === "log" && rest.includes("--first-parent")) return firstParentLog.join("\n");
    if (cmd === "log" && rest.includes("--no-merges")) return commits.join("\n");
    if (cmd === "for-each-ref") return previousBranchHead;
    if (cmd === "show" && rest[0].endsWith(":Cargo.toml")) {
      return sampleRootManifest(proposedVersionOnBranch ?? "0.1.0");
    }
    if (cmd === "add") {
      for (const path of rest.slice(rest.indexOf("--") + 1)) {
        stagedPaths.add(path);
      }
      return "";
    }
    if (cmd === "diff" && rest[0] === "--cached") {
      const changed = [...stagedPaths].filter(
        (path) => files.get(path) !== initialSnapshot.get(path),
      );
      return changed.join("\n");
    }
    if (cmd === "-c") {
      head = SHA_PROPOSAL;
      return "";
    }
    if (cmd === "ls-remote") {
      lsRemoteCalls += 1;
      const requested = new Set(rest.slice(1));
      const refs = onLsRemote ? onLsRemote(lsRemoteCalls, currentRemoteRefs()) : currentRemoteRefs();
      return [...refs.entries()]
        .filter(([ref]) => requested.size === 0 || requested.has(ref))
        .map(([ref, oid]) => `${oid}\t${ref}`)
        .join("\n");
    }
    if (cmd === "push") {
      if (remoteRefs) {
        remoteRefs.set("refs/heads/auto-release", head);
      } else {
        currentRemoteAutoRelease = head;
      }
      return "";
    }
    throw new Error(`Unexpected git call: ${args.join(" ")}`);
  };

  const gh = (args, input) => {
    ghCalls.push({ args, input });
    if (args[0] === "pr" && args[1] === "list") {
      prListCalls += 1;
      const stateIndex = args.indexOf("--state");
      const state = args[stateIndex + 1];
      if (onPrList) return JSON.stringify(onPrList(prListCalls, state));
      return JSON.stringify(state === "merged" ? mergedPrs : openPrs);
    }
    if (args[0] === "pr" && (args[1] === "create" || args[1] === "edit")) {
      return "https://github.com/BuddyLabsCo/pin-glide-receiver-core/pull/99";
    }
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };

  return { files, read, write, git, gh, gitCalls, ghCalls };
}

test("SemVer validation accepts components > 65535 and rejects prereleases and leading zeros", () => {
  assert.equal(requireVersion("0.1.0"), "0.1.0");
  assert.equal(requireVersion("1.70000.999999"), "1.70000.999999");
  assert.equal(compareVersions("1.70000.0", "1.65535.99999"), 1);
  assert.equal(selectVersion(null, "0.0.1"), "0.1.0");
  assert.equal(selectVersion("0.1.0", "0.1.0"), "0.1.1");
  assert.equal(selectVersion("0.1.0", "1.0.0"), "1.0.0");

  for (const invalid of ["0.1.0-alpha.1", "0.1.0+build.1", "01.0.0", "1.0", "v0.1.0", ""]) {
    assert.throws(() => requireVersion(invalid), /Expected stable SemVer/);
  }
});

test("metadata readers parse uniffi version, rust toolchain, service contract, and changelog notes", () => {
  assert.equal(readUniffiVersion(sampleLockfile()), "0.33.0");
  assert.equal(
    readRustToolchain('[toolchain]\nchannel = "1.99.1"\ncomponents = ["clippy"]\n'),
    "1.99.1",
  );
  assert.deepEqual(
    readServiceContract(
      JSON.stringify({
        repository: "BuddyLabsCo/pin-glide-service",
        tag: "v1.0.4",
        commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
      }),
    ),
    {
      repository: "BuddyLabsCo/pin-glide-service",
      tag: "v1.0.4",
      commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
    },
  );
  assert.equal(
    extractChangelogNotes("# Changelog\n\n## 0.1.0\n\n- Initial release\n", "0.1.0"),
    "- Initial release",
  );
  assert.throws(
    () => extractChangelogNotes("# Changelog\n\n## 0.1.0\n\n", "0.1.0"),
    /nonempty changelog section/,
  );
});

test("checkVersion verifies root workspace version, crate inheritance, dual-crate Cargo.lock lockstep, and optional changelog", () => {
  const valid = sampleFiles({ version: "0.2.0", changelog: "# Changelog\n\n## 0.2.0\n\n- Add FFI\n" });
  const readValid = (file) => valid.get(file) ?? null;
  assert.equal(checkVersion(readValid).version, "0.2.0");
  assert.equal(checkVersion(readValid, { requireChangelog: true }).notes, "- Add FFI");

  const lockDrift = sampleFiles({ version: "0.2.0", coreLockVersion: "0.2.0", ffiLockVersion: "0.1.0" });
  assert.throws(
    () => checkVersion((file) => lockDrift.get(file) ?? null),
    /receiver-core-ffi version in Cargo\.lock \(0\.1\.0\) does not match workspace version \(0\.2\.0\)/,
  );

  const hardcodedCrate = sampleFiles({ version: "0.2.0" });
  hardcodedCrate.set(
    "crates/receiver-core-ffi/Cargo.toml",
    sampleCrateManifest("receiver-core-ffi", 'version = "0.2.0"'),
  );
  assert.throws(
    () => checkVersion((file) => hardcodedCrate.get(file) ?? null),
    /must inherit version\.workspace = true/,
  );

  const missingChangelog = sampleFiles({ version: "0.2.0", changelog: "# Changelog\n\n## 0.1.0\n\n- Old\n" });
  assert.throws(
    () => checkVersion((file) => missingChangelog.get(file) ?? null, { requireChangelog: true }),
    /Expected one nonempty changelog section for 0\.2\.0/,
  );
});

test("CLI check-version and check-release-metadata work from a subdirectory and reject unknown flags", () => {
  assert.deepEqual(parseCliArgs(["check-version"]), { command: "check-version", requireChangelog: false });
  assert.deepEqual(parseCliArgs(["check-version", "--require-changelog"]), {
    command: "check-version",
    requireChangelog: true,
  });
  assert.deepEqual(parseCliArgs(["check-release-metadata"]), {
    command: "check-version",
    requireChangelog: true,
  });
  assert.throws(() => parseCliArgs(["check-version", "--bogus"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["check-release-metadata", "--bogus"]), /Unknown option/);

  const subdir = join(DEFAULT_ROOT, "scripts", "release");
  const res1 = spawnSync(process.execPath, [SCRIPT_PATH, "check-version"], {
    cwd: subdir,
    encoding: "utf8",
  });
  assert.equal(res1.status, 0, res1.stderr);
  assert.match(res1.stdout, /Workspace version verified:/);

  const res2 = spawnSync(process.execPath, [SCRIPT_PATH, "check-release-metadata"], {
    cwd: subdir,
    encoding: "utf8",
  });
  assert.equal(res2.status, 0, res2.stderr);
  assert.match(res2.stdout, /Release metadata verified/);

  const resBad = spawnSync(process.execPath, [SCRIPT_PATH, "check-version", "--unknown"], {
    cwd: subdir,
    encoding: "utf8",
  });
  assert.equal(resBad.status, 1);
  assert.match(resBad.stderr, /Unknown option/);
});

test("updateLockVersions updates both receiver-core and receiver-core-ffi while keeping service contracts at 1.0.4", () => {
  const updated = updateLockVersions(sampleLockfile("0.1.0", "0.1.0"), "0.2.0");
  assert.match(updated, /name = "receiver-core"\nversion = "0\.2\.0"/);
  assert.match(updated, /name = "receiver-core-ffi"\nversion = "0\.2\.0"/);
  assert.match(updated, /name = "pin-glide-http"\nversion = "1\.0\.4"/);
  assert.match(updated, /name = "pin-glide-wss"\nversion = "1\.0\.4"/);
  assert.match(updated, /name = "uniffi"\nversion = "0\.33\.0"/);

  const updatedRoot = updateWorkspaceVersion(sampleRootManifest("0.1.0"), "0.2.0");
  assert.match(updatedRoot, /\[workspace\.package\]\nversion = "0\.2\.0"/);
});

test("updateProposal creates a Release Proposal updating Cargo.toml, both Cargo.lock crates, and CHANGELOG.md", () => {
  const harness = createHarness({
    tags: ["v0.1.0"],
    commits: ["feat: expose UniFFI facade", "fix: validate origins"],
  });
  const result = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: harness.git,
    gh: harness.gh,
    read: harness.read,
    write: harness.write,
  });

  assert.equal(result.action, "created");
  assert.equal(result.version, "0.1.1");
  assert.match(harness.files.get("Cargo.toml"), /version = "0\.1\.1"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "receiver-core"\nversion = "0\.1\.1"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "receiver-core-ffi"\nversion = "0\.1\.1"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "pin-glide-http"\nversion = "1\.0\.4"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "pin-glide-wss"\nversion = "1\.0\.4"/);
  assert.match(
    harness.files.get("CHANGELOG.md"),
    /## 0\.1\.1\n\n- feat: expose UniFFI facade\n- fix: validate origins/,
  );

  const pushCall = harness.gitCalls.find((args) => args[0] === "push");
  assert.deepEqual(pushCall, [
    "push",
    "--force-with-lease=refs/heads/auto-release:",
    "origin",
    "HEAD:refs/heads/auto-release",
  ]);
  const createCall = harness.ghCalls.find((call) => call.args[1] === "create");
  assert.ok(createCall);
  assert.ok(createCall.args.includes("chore: propose release v0.1.1"));
});

test("updateProposal preserves a higher SemVer version manually edited by a maintainer on auto-release", () => {
  const harness = createHarness({
    tags: ["v0.1.0"],
    openPrs: [{ number: 42, isCrossRepository: false }],
    previousBranchHead: SHA_PREV_RELEASE,
    proposedVersionOnBranch: "1.0.0",
    commits: ["feat: stabilize UniFFI contract"],
  });

  const result = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: harness.git,
    gh: harness.gh,
    read: harness.read,
    write: harness.write,
  });

  assert.equal(result.action, "updated");
  assert.equal(result.version, "1.0.0");
  assert.match(harness.files.get("Cargo.toml"), /version = "1\.0\.0"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "receiver-core-ffi"\nversion = "1\.0\.0"/);
  const pushCall = harness.gitCalls.find((args) => args[0] === "push");
  assert.deepEqual(pushCall, [
    "push",
    `--force-with-lease=refs/heads/auto-release:${SHA_PREV_RELEASE}`,
    "origin",
    "HEAD:refs/heads/auto-release",
  ]);
  const editCall = harness.ghCalls.find((call) => call.args[1] === "edit");
  assert.ok(editCall);
  assert.equal(editCall.args[2], "42");
});

test("updateProposal ignores .github-only pushes even when an auto-release PR is open, plus alreadyAuthorized and self-merge paths", () => {
  // 1. .github-only push with NO open PR -> skipped
  const githubOnlyNoPr = createHarness({
    changedPaths: [".github/workflows/ci.yml", ".github/dependabot.yml"],
  });
  assert.equal(
    updateProposal({
      before: SHA_BEFORE,
      after: SHA_AFTER,
      git: githubOnlyNoPr.git,
      gh: githubOnlyNoPr.gh,
      read: githubOnlyNoPr.read,
      write: githubOnlyNoPr.write,
    }).action,
    "skipped",
  );
  assert.equal(githubOnlyNoPr.gitCalls.some((args) => args[0] === "push"), false);
  assert.equal(githubOnlyNoPr.ghCalls.some((c) => c.args[1] === "edit" || c.args[1] === "create"), false);

  // 2. .github-only push WITH an open Release Proposal -> MUST still skip without clobbering PR body!
  const githubOnlyOpenPr = createHarness({
    changedPaths: [".github/workflows/ci.yml"],
    openPrs: [{ number: 42, isCrossRepository: false }],
    previousBranchHead: SHA_PREV_RELEASE,
  });
  assert.equal(
    updateProposal({
      before: SHA_BEFORE,
      after: SHA_AFTER,
      git: githubOnlyOpenPr.git,
      gh: githubOnlyOpenPr.gh,
      read: githubOnlyOpenPr.read,
      write: githubOnlyOpenPr.write,
    }).action,
    "skipped",
  );
  assert.equal(githubOnlyOpenPr.gitCalls.some((args) => args[0] === "push"), false);
  assert.equal(githubOnlyOpenPr.ghCalls.some((c) => c.args[1] === "edit"), false);

  // 3. alreadyAuthorized path (after is already merged as pending Release Proposal baseline)
  const alreadyAuthorized = createHarness({
    changedPaths: ["crates/receiver-core/src/lib.rs"],
    mergedPrs: [{ number: 11, mergeCommit: { oid: SHA_AFTER }, isCrossRepository: false }],
    firstParentLog: [SHA_AFTER],
  });
  assert.equal(
    updateProposal({
      before: SHA_BEFORE,
      after: SHA_AFTER,
      git: alreadyAuthorized.git,
      gh: alreadyAuthorized.gh,
      read: alreadyAuthorized.read,
      write: alreadyAuthorized.write,
    }).action,
    "skipped",
  );
  assert.equal(alreadyAuthorized.gitCalls.some((args) => args[0] === "push"), false);

  // 4. RELEASE_PATHS self-merge fallback (merged PR touches only release files)
  const selfMergeFallback = createHarness({
    changedPaths: ["Cargo.toml", "Cargo.lock", "CHANGELOG.md"],
    mergedPrs: [{ number: 12, mergeCommit: { oid: SHA_AFTER }, isCrossRepository: false }],
    firstParentLog: [],
  });
  assert.equal(
    updateProposal({
      before: SHA_BEFORE,
      after: SHA_AFTER,
      git: selfMergeFallback.git,
      gh: selfMergeFallback.gh,
      read: selfMergeFallback.read,
      write: selfMergeFallback.write,
    }).action,
    "skipped",
  );
  assert.equal(selfMergeFallback.gitCalls.some((args) => args[0] === "push"), false);
});

test("updateProposal handles stale remote auto-release branch without a local tracking ref", () => {
  const harness = createHarness({
    tags: ["v0.1.0"],
    openPrs: [],
    previousBranchHead: "",
    remoteAutoReleaseHead: SHA_STALE_REMOTE,
    commits: ["feat: recover from stale branch"],
  });

  const result = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: harness.git,
    gh: harness.gh,
    read: harness.read,
    write: harness.write,
  });

  assert.equal(result.action, "created");
  const pushCall = harness.gitCalls.find((args) => args[0] === "push");
  assert.deepEqual(pushCall, [
    "push",
    `--force-with-lease=refs/heads/auto-release:${SHA_STALE_REMOTE}`,
    "origin",
    "HEAD:refs/heads/auto-release",
  ]);
});

test("updateProposal aborts on remote ref races and gh pr list state races (before push and before PR edit/create)", () => {
  // 1. Remote main moved before push
  const racedMain = createHarness({
    onLsRemote: () =>
      new Map([["refs/heads/main", "9999999999999999999999999999999999999999"]]),
  });
  assert.throws(
    () =>
      updateProposal({
        before: SHA_BEFORE,
        after: SHA_AFTER,
        git: racedMain.git,
        gh: racedMain.gh,
        read: racedMain.read,
        write: racedMain.write,
      }),
    /Release state changed during preparation/,
  );
  assert.equal(racedMain.gitCalls.some((args) => args[0] === "push"), false);

  // 2. Remote auto-release moved between initial lookup and pre-push check
  const racedBranch = createHarness({
    onLsRemote: (callNum) =>
      callNum === 1
        ? new Map([["refs/heads/main", SHA_AFTER]])
        : new Map([
            ["refs/heads/main", SHA_AFTER],
            ["refs/heads/auto-release", "8888888888888888888888888888888888888888"],
          ]),
  });
  assert.throws(
    () =>
      updateProposal({
        before: SHA_BEFORE,
        after: SHA_AFTER,
        git: racedBranch.git,
        gh: racedBranch.gh,
        read: racedBranch.read,
        write: racedBranch.write,
      }),
    /Release state changed during preparation/,
  );
  assert.equal(racedBranch.gitCalls.some((args) => args[0] === "push"), false);

  // 3. gh pr list open PR appeared before push
  const racedPrBeforePush = createHarness({
    onPrList: (callNum, state) => {
      if (callNum >= 3 && state === "open") return [{ number: 99, isCrossRepository: false }];
      return [];
    },
  });
  assert.throws(
    () =>
      updateProposal({
        before: SHA_BEFORE,
        after: SHA_AFTER,
        git: racedPrBeforePush.git,
        gh: racedPrBeforePush.gh,
        read: racedPrBeforePush.read,
        write: racedPrBeforePush.write,
      }),
    /Release state changed during preparation/,
  );
  assert.equal(racedPrBeforePush.gitCalls.some((args) => args[0] === "push"), false);

  // 4. gh pr list merged PR appeared between push and gh pr create
  const racedPrAfterPush = createHarness({
    onPrList: (callNum, state) => {
      if (callNum >= 5 && state === "merged") {
        return [{ number: 50, mergeCommit: { oid: SHA_PREV_RELEASE }, isCrossRepository: false }];
      }
      return [];
    },
  });
  assert.throws(
    () =>
      updateProposal({
        before: SHA_BEFORE,
        after: SHA_AFTER,
        git: racedPrAfterPush.git,
        gh: racedPrAfterPush.gh,
        read: racedPrAfterPush.read,
        write: racedPrAfterPush.write,
      }),
    /Release state changed during preparation/,
  );
  assert.equal(racedPrAfterPush.gitCalls.some((args) => args[0] === "push"), true);
  assert.equal(racedPrAfterPush.ghCalls.some((c) => c.args[1] === "create"), false);
});

test("updateProposal uses pending merged auto-release PR as baseline before tag exists", () => {
  const harness = createHarness({
    tags: [],
    mergedPrs: [{ number: 10, mergeCommit: { oid: SHA_TAG }, isCrossRepository: false }],
    firstParentLog: [SHA_AFTER, SHA_TAG],
    commits: ["feat: next feature after pending release"],
  });
  const baseGit = harness.git;
  const git = (...args) => {
    if (args[0] === "show" && args[1] === `${SHA_TAG}:Cargo.toml`) return sampleRootManifest("0.2.0");
    return baseGit(...args);
  };

  const result = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git,
    gh: harness.gh,
    read: harness.read,
    write: harness.write,
  });

  assert.equal(result.action, "created");
  assert.equal(result.version, "0.2.1");
});

test("updateProposal supports components > 65535 end-to-end", () => {
  const harness = createHarness({
    files: sampleFiles({ version: "1.70000.0", coreLockVersion: "1.70000.0", ffiLockVersion: "1.70000.0" }),
    tags: ["v1.70000.65535"],
    commits: ["fix: high semver component"],
  });

  const result = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: harness.git,
    gh: harness.gh,
    read: harness.read,
    write: harness.write,
  });

  assert.equal(result.action, "created");
  assert.equal(result.version, "1.70000.65536");
  assert.match(harness.files.get("Cargo.toml"), /version = "1\.70000\.65536"/);
  assert.match(harness.files.get("Cargo.lock"), /name = "receiver-core-ffi"\nversion = "1\.70000\.65536"/);
});

test("updateProposal creates, updates existing auto-release, and enforces --force-with-lease against a real bare Git remote", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "auto-release-git-"));
  const remoteDir = join(workRoot, "remote.git");
  const repoDir = join(workRoot, "repo");
  const racerDir = join(workRoot, "racer");
  try {
    const gitAt = (cwd, ...args) => {
      const res = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    const git = (...args) => gitAt(repoDir, ...args);

    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    gitAt(remoteDir, "init", "--bare");
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    git("remote", "add", "origin", remoteDir);

    const writeRepoFile = (relPath, content) => {
      const full = join(repoDir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    const readRepoFile = (relPath) => {
      try {
        return readFileSync(join(repoDir, relPath), "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    };

    for (const [relPath, content] of sampleFiles({ version: "0.1.0" })) {
      writeRepoFile(relPath, content);
    }
    git("add", ".");
    git("commit", "-m", "chore: initial import");
    const before = git("rev-parse", "HEAD");
    git("tag", "v0.1.0");
    writeRepoFile("crates/receiver-core/src/lib.rs", "pub fn ready() -> bool { true }\n");
    git("add", ".");
    git("commit", "-m", "feat: add ready helper");
    const after1 = git("rev-parse", "HEAD");
    git("push", "origin", "main", "--tags");

    // 1. Create initial auto-release branch and PR.
    const ghCalls = [];
    const ghCreate = (args, input) => {
      ghCalls.push({ args, input });
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "pr" && args[1] === "create") return "https://example.test/pull/1";
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    const res1 = updateProposal({
      before,
      after: after1,
      git,
      gh: ghCreate,
      read: readRepoFile,
      write: writeRepoFile,
    });
    assert.equal(res1.action, "created");
    assert.equal(res1.version, "0.1.1");

    // Reset local main back to origin/main and fetch origin/auto-release (just like a fresh Actions checkout).
    git("reset", "--hard", "origin/main");
    git("fetch", "origin", "auto-release");

    // 2. Push another commit on main and update the existing auto-release PR.
    writeRepoFile("crates/receiver-core/src/lib.rs", "pub fn ready() -> bool { true }\npub fn ok() {}\n");
    git("add", ".");
    git("commit", "-m", "feat: add ok helper");
    const after2 = git("rev-parse", "HEAD");
    git("push", "origin", "main");

    const ghEdit = (args, input) => {
      ghCalls.push({ args, input });
      if (args[0] === "pr" && args[1] === "list") {
        const state = args[args.indexOf("--state") + 1];
        return JSON.stringify(state === "open" ? [{ number: 1, isCrossRepository: false }] : []);
      }
      if (args[0] === "pr" && args[1] === "edit") return "https://example.test/pull/1";
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    const res2 = updateProposal({
      before: after1,
      after: after2,
      git,
      gh: ghEdit,
      read: readRepoFile,
      write: writeRepoFile,
    });
    assert.equal(res2.action, "updated");
    assert.equal(res2.version, "0.1.1");
    const updatedSha = gitAt(remoteDir, "rev-parse", "refs/heads/auto-release");
    assert.match(
      gitAt(remoteDir, "show", `${updatedSha}:CHANGELOG.md`),
      /- feat: add ok helper/,
    );

    // 3. Real --force-with-lease rejection when a concurrent push updates origin/auto-release right before push.
    git("reset", "--hard", "origin/main");
    git("fetch", "origin", "auto-release");
    writeRepoFile("crates/receiver-core/src/lib.rs", "pub fn ready() -> bool { false }\n");
    git("add", ".");
    git("commit", "-m", "fix: flip ready");
    const after3 = git("rev-parse", "HEAD");
    git("push", "origin", "main");

    // Clone a racer checkout on auto-release to advance origin/auto-release right after verifyReleaseState passes.
    gitAt(workRoot, "clone", "--branch", "auto-release", remoteDir, racerDir);
    gitAt(racerDir, "config", "user.name", "Racer");
    gitAt(racerDir, "config", "user.email", "racer@example.com");

    let racerSha = null;
    const racingGit = (...args) => {
      if (args[0] === "push") {
        writeFileSync(join(racerDir, "CHANGELOG.md"), "# Changelog\n\n## 0.1.1\n\n- Concurrent edit\n");
        gitAt(racerDir, "add", "CHANGELOG.md");
        gitAt(racerDir, "commit", "-m", "chore: concurrent maintainer edit");
        racerSha = gitAt(racerDir, "rev-parse", "HEAD");
        gitAt(racerDir, "push", "origin", "auto-release");
      }
      return git(...args);
    };

    assert.throws(
      () =>
        updateProposal({
          before: after2,
          after: after3,
          git: racingGit,
          gh: ghEdit,
          read: readRepoFile,
          write: writeRepoFile,
        }),
      /\[rejected\][\s\S]*stale info/,
    );
    assert.ok(racerSha);
    assert.equal(gitAt(remoteDir, "rev-parse", "refs/heads/auto-release"), racerSha);
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});
