import assert from "node:assert/strict";
import test from "node:test";
import { checkReleaseEligibility, isAuthorizedReleasePull } from "./release-eligibility.mjs";

const REPO = "BuddyLabsCo/pin-glide-receiver-core";
const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function validFiles({
  version = "0.1.0",
  ffiLockVersion = version,
  changelog = "# Changelog\n\n## 0.1.0\n\n- Initial release\n",
} = {}) {
  const map = new Map([
    [
      "Cargo.toml",
      `[workspace]
members = ["crates/receiver-core", "crates/receiver-core-ffi"]

[workspace.package]
version = "${version}"
`,
    ],
    [
      "crates/receiver-core/Cargo.toml",
      `[package]
name = "receiver-core"
version.workspace = true
`,
    ],
    [
      "crates/receiver-core-ffi/Cargo.toml",
      `[package]
name = "receiver-core-ffi"
version.workspace = true
`,
    ],
    [
      "Cargo.lock",
      `[[package]]
name = "receiver-core"
version = "${version}"

[[package]]
name = "receiver-core-ffi"
version = "${ffiLockVersion}"

[[package]]
name = "uniffi"
version = "0.33.0"
`,
    ],
    ["CHANGELOG.md", changelog],
    ["rust-toolchain.toml", '[toolchain]\nchannel = "1.99.1"\n'],
    [
      "scripts/contracts/service.lock.json",
      JSON.stringify({
        repository: "BuddyLabsCo/pin-glide-service",
        tag: "v1.0.4",
        commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
      }),
    ],
  ]);
  return (path) => map.get(path) ?? null;
}

// Pure GitHub REST `/commits/{sha}/pulls` payload (omits GraphQL-only `isCrossRepository`).
function restReleasePull(overrides = {}) {
  return {
    number: 77,
    merged_at: "2026-12-27T12:00:00Z",
    merge_commit_sha: SHA,
    base: { ref: "main", repo: { full_name: REPO } },
    head: { ref: "auto-release", repo: { full_name: REPO } },
    ...overrides,
  };
}

function pushEnv(overrides = {}) {
  return {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: SHA,
    GITHUB_OUTPUT: "/tmp/github-output",
    ...overrides,
  };
}

test("checkReleaseEligibility authorizes exact same-repo auto-release -> main REST merge and deduplicates repeated pages", () => {
  let output = "";
  const result = checkReleaseEligibility({
    env: pushEnv(),
    commit: SHA,
    // Duplicate PR #77 across pages should deduplicate cleanly to one authorized PR.
    listCommitPulls: () => [restReleasePull(), restReleasePull()],
    read: validFiles(),
    writeOutput: (_, content) => {
      output += content;
    },
  });

  assert.equal(result.eligible, true);
  assert.equal(result.commit, SHA);
  assert.equal(result.version, "0.1.0");
  assert.equal(result.tag, "v0.1.0");
  assert.equal(result.prNumber, 77);
  assert.equal(result.uniffiVersion, "0.33.0");
  assert.equal(result.rustToolchain, "1.99.1");
  assert.equal(
    output,
    `eligible=true\ncommit=${SHA}\nversion=0.1.0\ntag=v0.1.0\npr_number=77\n`,
  );
});

test("checkReleaseEligibility marks cross-repo forks, wrong base/head refs, wrong base repo, and non-merge SHAs ineligible", () => {
  const cases = [
    restReleasePull({ head: { ref: "auto-release", repo: { full_name: "attacker/pin-glide-receiver-core" } } }),
    restReleasePull({ head: { ref: "auto-release", repo: null } }),
    restReleasePull({ isCrossRepository: true }),
    restReleasePull({ head: { ref: "feature/foo", repo: { full_name: REPO } } }),
    restReleasePull({ base: { ref: "develop", repo: { full_name: REPO } } }),
    restReleasePull({ base: { ref: "main", repo: { full_name: "other/pin-glide-receiver-core" } } }),
    restReleasePull({ merge_commit_sha: OTHER_SHA }),
    restReleasePull({ merged_at: null }),
  ];

  for (const pr of cases) {
    assert.equal(isAuthorizedReleasePull(pr, REPO, SHA), false);
    let output = "";
    const result = checkReleaseEligibility({
      env: pushEnv(),
      commit: SHA,
      listCommitPulls: () => [pr],
      read: validFiles(),
      writeOutput: (_, content) => {
        output += content;
      },
    });
    assert.equal(result.eligible, false);
    assert.equal(output, "eligible=false\n");
  }
});

test("checkReleaseEligibility fails loudly on ambiguous PRs, wrong event, HEAD mismatch, lockfile drift, or missing changelog", () => {
  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv(),
        commit: SHA,
        listCommitPulls: () => [restReleasePull({ number: 77 }), restReleasePull({ number: 78 })],
        read: validFiles(),
      }),
    /Ambiguous release pull requests/,
  );

  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv({ GITHUB_EVENT_NAME: "pull_request" }),
        commit: SHA,
        listCommitPulls: () => [restReleasePull()],
        read: validFiles(),
      }),
    /Unauthorized release event/,
  );

  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv({ GITHUB_REF: "refs/heads/feature" }),
        commit: SHA,
        listCommitPulls: () => [restReleasePull()],
        read: validFiles(),
      }),
    /Unauthorized release event/,
  );

  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv(),
        commit: OTHER_SHA,
        listCommitPulls: () => [restReleasePull()],
        read: validFiles(),
      }),
    /does not match GITHUB_SHA/,
  );

  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv(),
        commit: SHA,
        listCommitPulls: () => [restReleasePull()],
        read: validFiles({
          version: "0.2.0",
          ffiLockVersion: "0.1.0",
          changelog: "# Changelog\n\n## 0.2.0\n\n- Changes\n",
        }),
      }),
    /receiver-core-ffi version in Cargo\.lock/,
  );

  assert.throws(
    () =>
      checkReleaseEligibility({
        env: pushEnv(),
        commit: SHA,
        listCommitPulls: () => [restReleasePull()],
        read: validFiles({ changelog: "# Changelog\n\n## 0.1.0\n\n" }),
      }),
    /nonempty changelog section/,
  );
});
