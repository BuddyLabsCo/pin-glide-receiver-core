import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CI_JOBS,
  classifyCiRoute,
  evaluateCiGate,
  evaluateCiGateFromEnv,
  expectedJobResults,
  isAutoReleasePullRequest,
  parseContractsChanged,
} from "./ci-gate.mjs";

const REPO = "BuddyLabsCo/pin-glide-receiver-core";
const CI_GATE_SCRIPT = fileURLToPath(new URL("./ci-gate.mjs", import.meta.url));

function makeNeeds(results, outputs = {}) {
  return Object.fromEntries(
    Object.entries(results).map(([jobId, result]) => [
      jobId,
      { result, outputs: outputs[jobId] ?? {} },
    ]),
  );
}

test("isAutoReleasePullRequest and classifyCiRoute enforce fork-safe Release Proposal classification", () => {
  // Same-repo auto-release -> main PR is classified as Release Proposal.
  const releasePr = {
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "auto-release",
    baseRef: "main",
  };
  assert.equal(isAutoReleasePullRequest(releasePr), true);
  assert.equal(classifyCiRoute(releasePr).route, "auto_release_pr");

  // Cross-repo fork spoofing branch name `auto-release` MUST be classified as Normal PR.
  const spoofedFork = {
    eventName: "pull_request",
    repository: REPO,
    headRepo: "attacker/pin-glide-receiver-core",
    headRef: "auto-release",
    baseRef: "main",
  };
  assert.equal(isAutoReleasePullRequest(spoofedFork), false);
  assert.equal(classifyCiRoute(spoofedFork).route, "normal_pr");

  // Deleted fork repo (empty/null headRepo) spoofing `auto-release` MUST be Normal PR.
  for (const headRepo of ["", null, undefined]) {
    const deletedFork = {
      eventName: "pull_request",
      repository: REPO,
      headRepo,
      headRef: "auto-release",
      baseRef: "main",
    };
    assert.equal(isAutoReleasePullRequest(deletedFork), false);
    assert.equal(classifyCiRoute(deletedFork).route, "normal_pr");
  }

  // Same-repo PR targeting a non-main branch is Normal PR.
  const wrongBase = {
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "auto-release",
    baseRef: "develop",
  };
  assert.equal(isAutoReleasePullRequest(wrongBase), false);
  assert.equal(classifyCiRoute(wrongBase).route, "normal_pr");

  // Same-repo feature PR is Normal PR.
  const featurePr = {
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/issue-8",
    baseRef: "main",
  };
  assert.equal(isAutoReleasePullRequest(featurePr), false);
  assert.equal(classifyCiRoute(featurePr).route, "normal_pr");

  // Push to main and manual workflow_dispatch.
  assert.equal(
    classifyCiRoute({ eventName: "push", repository: REPO, ref: "refs/heads/main" }).route,
    "push_main",
  );
  assert.equal(
    classifyCiRoute({ eventName: "workflow_dispatch", repository: REPO }).route,
    "workflow_dispatch",
  );

  // Unsupported events and non-main pushes are rejected.
  assert.throws(() => classifyCiRoute({ eventName: "schedule", repository: REPO }), /Unsupported/);
  assert.throws(
    () => classifyCiRoute({ eventName: "push", repository: REPO, ref: "refs/heads/feature" }),
    /refs\/heads\/main/,
  );
});

test("evaluateCiGate accepts Normal PRs and fork-spoofed auto-release PRs with path-scoped Service Contracts", () => {
  for (const headRepo of [REPO, "fork-user/pin-glide-receiver-core"]) {
    const headRef = headRepo === REPO ? "feat/ci-wiring" : "auto-release";

    // Without contract changes: Service Contracts must be skipped.
    const skippedContracts = evaluateCiGate({
      eventName: "pull_request",
      repository: REPO,
      headRepo,
      headRef,
      baseRef: "main",
      contractsChanged: "false",
      jobs: makeNeeds(
        {
          quality_parity: "success",
          linux_core_ffi: "success",
          service_contracts: "skipped",
          windows_msvc: "skipped",
          macos_apple_silicon_ffi: "skipped",
          release_metadata: "skipped",
        },
        { quality_parity: { contracts: "false" } },
      ),
    });
    assert.equal(skippedContracts.ok, true, skippedContracts.errors.join("\n"));
    assert.equal(skippedContracts.route, "normal_pr");

    // With contract changes: Service Contracts must succeed.
    const requiredContracts = evaluateCiGate({
      eventName: "pull_request",
      repository: REPO,
      headRepo,
      headRef,
      baseRef: "main",
      contractsChanged: "true",
      jobs: makeNeeds(
        {
          quality_parity: "success",
          linux_core_ffi: "success",
          service_contracts: "success",
          windows_msvc: "skipped",
          macos_apple_silicon_ffi: "skipped",
          release_metadata: "skipped",
        },
        { quality_parity: { contracts: "true" } },
      ),
    });
    assert.equal(requiredContracts.ok, true, requiredContracts.errors.join("\n"));

    // Cross-repo fork spoofing auto-release MUST fail if Linux jobs were skipped.
    const bypassedLinux = evaluateCiGate({
      eventName: "pull_request",
      repository: REPO,
      headRepo: "fork-user/pin-glide-receiver-core",
      headRef: "auto-release",
      baseRef: "main",
      contractsChanged: "",
      jobs: makeNeeds({
        quality_parity: "skipped",
        linux_core_ffi: "skipped",
        service_contracts: "skipped",
        windows_msvc: "success",
        macos_apple_silicon_ffi: "success",
        release_metadata: "success",
      }),
    });
    assert.equal(bypassedLinux.ok, false);
    assert.ok(bypassedLinux.errors.some((e) => e.includes("quality_parity")));
    assert.ok(bypassedLinux.errors.some((e) => e.includes("linux_core_ffi")));
  }
});

test("evaluateCiGate catches Service Contracts skip vs failure, missing contracts output, and cancelled jobs", () => {
  // contracts=true but service_contracts skipped -> FAIL
  const skippedWhenRequired = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "fix/contracts",
    baseRef: "main",
    contractsChanged: "true",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "skipped",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(skippedWhenRequired.ok, false);
  assert.ok(skippedWhenRequired.errors.some((e) => e.includes("service_contracts")));

  // contracts=true and service_contracts failed -> FAIL
  const failedContracts = evaluateCiGate({
    eventName: "push",
    repository: REPO,
    ref: "refs/heads/main",
    contractsChanged: "true",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "failure",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(failedContracts.ok, false);
  assert.ok(failedContracts.errors.some((e) => e.includes("service_contracts")));

  // contracts=false but service_contracts unexpectedly failed -> FAIL
  const unexpectedFailure = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "docs/readme",
    baseRef: "main",
    contractsChanged: "false",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "failure",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(unexpectedFailure.ok, false);
  assert.ok(unexpectedFailure.errors.some((e) => e.includes("service_contracts")));

  // quality_parity succeeded but contracts output is missing -> fail closed
  const missingContractsOutput = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/x",
    baseRef: "main",
    contractsChanged: "",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "skipped",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(missingContractsOutput.ok, false);
  assert.ok(missingContractsOutput.errors.some((e) => e.includes("contracts")));

  // quality_parity failed while service_contracts ran and passed -> still FAIL
  const qualityFailedContractsPassed = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/contract-bump",
    baseRef: "main",
    contractsChanged: "true",
    jobs: makeNeeds({
      quality_parity: "failure",
      linux_core_ffi: "success",
      service_contracts: "success",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(qualityFailedContractsPassed.ok, false);
  assert.ok(qualityFailedContractsPassed.errors.some((e) => e.includes("quality_parity")));

  // Cancelled job -> FAIL
  const cancelledLinux = evaluateCiGate({
    eventName: "push",
    repository: REPO,
    ref: "refs/heads/main",
    contractsChanged: "false",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "cancelled",
      service_contracts: "skipped",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(cancelledLinux.ok, false);
  assert.ok(cancelledLinux.errors.some((e) => e.includes("linux_core_ffi")));
});

test("evaluateCiGate validates same-repo auto-release -> main PRs and workflow_dispatch runs", () => {
  // Same-repo auto-release -> main PR passes when Windows, macOS, and Release Metadata succeed.
  const autoReleasePass = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "auto-release",
    baseRef: "main",
    contractsChanged: "",
    jobs: makeNeeds({
      quality_parity: "skipped",
      linux_core_ffi: "skipped",
      service_contracts: "skipped",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "success",
    }),
  });
  assert.equal(autoReleasePass.ok, true, autoReleasePass.errors.join("\n"));
  assert.equal(autoReleasePass.route, "auto_release_pr");

  // Same-repo auto-release -> main PR fails if any of Windows, macOS, or Release Metadata fails.
  for (const brokenJob of ["windows_msvc", "macos_apple_silicon_ffi", "release_metadata"]) {
    const results = {
      quality_parity: "skipped",
      linux_core_ffi: "skipped",
      service_contracts: "skipped",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "success",
      [brokenJob]: "failure",
    };
    const verdict = evaluateCiGate({
      eventName: "pull_request",
      repository: REPO,
      headRepo: REPO,
      headRef: "auto-release",
      baseRef: "main",
      contractsChanged: "",
      jobs: makeNeeds(results),
    });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.errors.some((e) => e.includes(brokenJob)));
  }

  // workflow_dispatch runs Quality & Parity, Linux Core & FFI, Service Contracts, Windows MSVC, macOS FFI,
  // and skips Release Metadata.
  const dispatchPass = evaluateCiGate({
    eventName: "workflow_dispatch",
    repository: REPO,
    contractsChanged: "false",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "success",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "skipped",
    }),
  });
  assert.equal(dispatchPass.ok, true, dispatchPass.errors.join("\n"));
  assert.equal(dispatchPass.route, "workflow_dispatch");

  // workflow_dispatch fails if Service Contracts was skipped even when contractsChanged is false.
  const dispatchMissingContracts = evaluateCiGate({
    eventName: "workflow_dispatch",
    repository: REPO,
    contractsChanged: "false",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "skipped",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "skipped",
    }),
  });
  assert.equal(dispatchMissingContracts.ok, false);
  assert.ok(dispatchMissingContracts.errors.some((e) => e.includes("service_contracts")));
});

test("evaluateCiGate fails if an unexpected extra job fails or is cancelled", () => {
  const verdict = evaluateCiGate({
    eventName: "push",
    repository: REPO,
    ref: "refs/heads/main",
    contractsChanged: "false",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "skipped",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
      android_aar: "failure",
    }),
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => e.includes("android_aar")));
});

test("parseContractsChanged and expectedJobResults cover all known CI jobs", () => {
  assert.equal(parseContractsChanged("true"), true);
  assert.equal(parseContractsChanged("false"), false);
  assert.equal(parseContractsChanged(true), true);
  assert.equal(parseContractsChanged(false), false);
  assert.equal(parseContractsChanged(""), null);
  assert.equal(parseContractsChanged(undefined), null);
  assert.throws(() => parseContractsChanged("maybe"), /Invalid contracts/);

  const expected = expectedJobResults({ route: "normal_pr", contractsChanged: false });
  assert.deepEqual(Object.keys(expected).sort(), CI_JOBS.map((j) => j.id).sort());
});

test("evaluateCiGateFromEnv and CLI entry point read GitHub Actions environment variables", () => {
  const env = {
    CI_EVENT_NAME: "pull_request",
    CI_REPOSITORY: REPO,
    CI_HEAD_REPO: REPO,
    CI_HEAD_REF: "auto-release",
    CI_BASE_REF: "main",
    CI_CONTRACTS_CHANGED: "",
    CI_JOBS_JSON: JSON.stringify(
      makeNeeds({
        quality_parity: "skipped",
        linux_core_ffi: "skipped",
        service_contracts: "skipped",
        windows_msvc: "success",
        macos_apple_silicon_ffi: "success",
        release_metadata: "success",
      }),
    ),
  };

  const result = evaluateCiGateFromEnv(env);
  assert.equal(result.ok, true);
  assert.equal(result.route, "auto_release_pr");

  const okRun = spawnSync(process.execPath, [CI_GATE_SCRIPT], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.match(okRun.stdout, /CI gate passed/);

  const failRun = spawnSync(process.execPath, [CI_GATE_SCRIPT], {
    env: {
      ...process.env,
      ...env,
      CI_HEAD_REPO: "attacker/pin-glide-receiver-core",
    },
    encoding: "utf8",
  });
  assert.notEqual(failRun.status, 0);
  assert.match(failRun.stderr, /CI gate failed/);
});
