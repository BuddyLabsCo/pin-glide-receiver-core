import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkVersion, selectVersion, updateProposal } from "./auto-release-pr.mjs";
import {
  compareVersions,
  extractChangelogNotes,
  readRustToolchain,
  readServiceContract,
  readUniffiVersion,
  requireVersion,
  updateLockVersions,
  updateWorkspaceVersion,
} from "./release-metadata.mjs";

const SHA_BEFORE = "1111111111111111111111111111111111111111";
const SHA_AFTER = "2222222222222222222222222222222222222222";
const SHA_PREV_RELEASE = "3333333333333333333333333333333333333333";
const SHA_TAG = "4444444444444444444444444444444444444444";
const SHA_PROPOSAL = "5555555555555555555555555555555555555555";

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
  mergedPrs = [],
  openPrs = [],
  previousBranchHead = "",
  proposedVersionOnBranch = null,
  commits = ["feat: add portable host callback"],
  remoteRefs = null,
  onLsRemote = null,
} = {}) {
  let head = SHA_AFTER;
  let staged = false;
  let lsRemoteCalls = 0;
  const gitCalls = [];
  const ghCalls = [];

  const read = (path) => (files.has(path) ? files.get(path) : null);
  const write = (path, content) => {
    files.set(path, content);
  };

  const currentRemoteRefs = () =>
    remoteRefs ??
    new Map([
      ["refs/heads/main", SHA_AFTER],
      ...(previousBranchHead ? [["refs/heads/auto-release", previousBranchHead]] : []),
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
      if ((left === tagCommit && right === SHA_AFTER) || (left === SHA_AFTER && right === tagCommit)) {
        return tagCommit;
      }
      if ((left === SHA_BEFORE && right === SHA_AFTER) || (left === SHA_AFTER && right === SHA_BEFORE)) {
        return SHA_BEFORE;
      }
      return left;
    }
    if (cmd === "diff" && rest.includes("--name-only") && rest.includes("-z")) {
      return changedPaths.join("\0");
    }
    if (cmd === "ls-tree") return changedPaths.join("\0");
    if (cmd === "tag" && rest[0] === "--list") return tags.join("\n");
    if (cmd === "log" && rest.includes("--first-parent")) return "";
    if (cmd === "log" && rest.includes("--no-merges")) return commits.join("\n");
    if (cmd === "for-each-ref") return previousBranchHead;
    if (cmd === "show" && rest[0].endsWith(":Cargo.toml")) {
      return sampleRootManifest(proposedVersionOnBranch ?? "0.1.0");
    }
    if (cmd === "add") {
      staged = true;
      return "";
    }
    if (cmd === "diff" && rest[0] === "--cached") return staged ? "Cargo.toml\nCargo.lock\nCHANGELOG.md" : "";
    if (cmd === "-c") {
      head = SHA_PROPOSAL;
      return "";
    }
    if (cmd === "ls-remote") {
      lsRemoteCalls += 1;
      const refs = onLsRemote ? onLsRemote(lsRemoteCalls, currentRemoteRefs()) : currentRemoteRefs();
      return [...refs.entries()].map(([ref, oid]) => `${oid}\t${ref}`).join("\n");
    }
    if (cmd === "push") {
      if (remoteRefs) {
        remoteRefs.set("refs/heads/auto-release", head);
      } else {
        previousBranchHead = head;
      }
      return "";
    }
    throw new Error(`Unexpected git call: ${args.join(" ")}`);
  };

  const gh = (args, input) => {
    ghCalls.push({ args, input });
    if (args[0] === "pr" && args[1] === "list") {
      const stateIndex = args.indexOf("--state");
      const state = args[stateIndex + 1];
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
  hardcodedCrate.set("crates/receiver-core-ffi/Cargo.toml", sampleCrateManifest("receiver-core-ffi", 'version = "0.2.0"'));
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

test("updateProposal ignores .github-only pushes and auto-release self-merges when no PR is open", () => {
  const githubOnly = createHarness({
    changedPaths: [".github/workflows/ci.yml", ".github/dependabot.yml"],
  });
  const res1 = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: githubOnly.git,
    gh: githubOnly.gh,
    read: githubOnly.read,
    write: githubOnly.write,
  });
  assert.equal(res1.action, "skipped");
  assert.equal(githubOnly.gitCalls.some((args) => args[0] === "push"), false);

  const selfMerge = createHarness({
    changedPaths: ["Cargo.toml", "Cargo.lock", "CHANGELOG.md"],
    mergedPrs: [{ number: 12, mergeCommit: { oid: SHA_AFTER }, isCrossRepository: false }],
  });
  const res2 = updateProposal({
    before: SHA_BEFORE,
    after: SHA_AFTER,
    git: selfMerge.git,
    gh: selfMerge.gh,
    read: selfMerge.read,
    write: selfMerge.write,
  });
  assert.equal(res2.action, "skipped");
  assert.equal(selfMerge.gitCalls.some((args) => args[0] === "push"), false);
});

test("updateProposal aborts before pushing when remote main or auto-release raced concurrently", () => {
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

  const racedBranch = createHarness({
    onLsRemote: () =>
      new Map([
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
});

test("updateProposal uses pending merged auto-release PR as baseline before tag exists", () => {
  const harness = createHarness({
    tags: [],
    mergedPrs: [{ number: 10, mergeCommit: { oid: SHA_TAG }, isCrossRepository: false }],
    proposedVersionOnBranch: "0.2.0",
    commits: ["feat: next feature after pending release"],
  });
  const baseGit = harness.git;
  const git = (...args) => {
    if (args[0] === "log" && args.includes("--first-parent")) return `${SHA_AFTER}\n${SHA_TAG}`;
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

test("updateProposal executes cleanly against a real bare Git remote with --force-with-lease", () => {
  const workRoot = mkdtempSync(join(tmpdir(), "auto-release-git-"));
  const remoteDir = join(workRoot, "remote.git");
  const repoDir = join(workRoot, "repo");
  try {
    const git = (...args) => {
      const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    const gitAt = (cwd, ...args) => {
      const res = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      return res.stdout.trim();
    };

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
    const after = git("rev-parse", "HEAD");
    git("push", "origin", "main", "--tags");

    const ghCalls = [];
    const gh = (args, input) => {
      ghCalls.push({ args, input });
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "pr" && args[1] === "create") return "https://example.test/pull/1";
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    };

    const result = updateProposal({
      before,
      after,
      git,
      gh,
      read: readRepoFile,
      write: writeRepoFile,
    });

    assert.equal(result.action, "created");
    assert.equal(result.version, "0.1.1");
    const remoteBranchSha = gitAt(remoteDir, "rev-parse", "refs/heads/auto-release");
    assert.match(remoteBranchSha, /^[0-9a-f]{40}$/);
    assert.match(gitAt(remoteDir, "show", `${remoteBranchSha}:Cargo.toml`), /version = "0\.1\.1"/);
    assert.match(
      gitAt(remoteDir, "show", `${remoteBranchSha}:Cargo.lock`),
      /name = "receiver-core-ffi"\nversion = "0\.1\.1"/,
    );
    assert.match(
      gitAt(remoteDir, "show", `${remoteBranchSha}:CHANGELOG.md`),
      /## 0\.1\.1\n\n- feat: add ready helper/,
    );
    assert.ok(ghCalls.some((c) => c.args[1] === "create"));
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});
