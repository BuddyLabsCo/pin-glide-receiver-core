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

test("evaluateCiGate accepts Normal PRs, fork-spoofed auto-release PRs, and push to main using needs.quality_parity.outputs.contracts", () => {
  const normalPrAndPushCases = [
    {
      eventName: "pull_request",
      repository: REPO,
      headRepo: REPO,
      headRef: "feat/ci-wiring",
      baseRef: "main",
      expectedRoute: "normal_pr",
    },
    {
      eventName: "pull_request",
      repository: REPO,
      headRepo: "fork-user/pin-glide-receiver-core",
      headRef: "auto-release",
      baseRef: "main",
      expectedRoute: "normal_pr",
    },
    {
      eventName: "push",
      repository: REPO,
      ref: "refs/heads/main",
      expectedRoute: "push_main",
    },
  ];

  for (const ctx of normalPrAndPushCases) {
    // Without contract changes: Service Contracts must be skipped.
    const skippedContracts = evaluateCiGate({
      ...ctx,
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
    assert.equal(skippedContracts.route, ctx.expectedRoute);
    assert.equal(skippedContracts.contractsChanged, false);

    // With contract changes: Service Contracts must succeed.
    const requiredContracts = evaluateCiGate({
      ...ctx,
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
    assert.equal(requiredContracts.route, ctx.expectedRoute);
    assert.equal(requiredContracts.contractsChanged, true);
  }

  // Cross-repo fork spoofing auto-release MUST fail if Linux jobs were skipped.
  const bypassedLinux = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: "fork-user/pin-glide-receiver-core",
    headRef: "auto-release",
    baseRef: "main",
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
  assert.equal(bypassedLinux.route, "normal_pr");
  assert.ok(bypassedLinux.errors.some((e) => e.includes("quality_parity")));
  assert.ok(bypassedLinux.errors.some((e) => e.includes("linux_core_ffi")));
});

test("evaluateCiGate catches Service Contracts skip vs failure, missing contracts output, and cancelled jobs", () => {
  // contracts=true but service_contracts skipped -> FAIL
  const skippedWhenRequired = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "fix/contracts",
    baseRef: "main",
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "success",
        service_contracts: "skipped",
        windows_msvc: "skipped",
        macos_apple_silicon_ffi: "skipped",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "true" } },
    ),
  });
  assert.equal(skippedWhenRequired.ok, false);
  assert.ok(
    skippedWhenRequired.errors.some((e) => /service_contracts.*expected "success", got "skipped"/.test(e)),
  );

  // contracts=true and service_contracts failed -> FAIL
  const failedContracts = evaluateCiGate({
    eventName: "push",
    repository: REPO,
    ref: "refs/heads/main",
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "success",
        service_contracts: "failure",
        windows_msvc: "skipped",
        macos_apple_silicon_ffi: "skipped",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "true" } },
    ),
  });
  assert.equal(failedContracts.ok, false);
  assert.ok(
    failedContracts.errors.some((e) => /service_contracts.*expected "success", got "failure"/.test(e)),
  );

  // contracts=false but service_contracts unexpectedly failed -> FAIL
  const unexpectedFailure = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "docs/readme",
    baseRef: "main",
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "success",
        service_contracts: "failure",
        windows_msvc: "skipped",
        macos_apple_silicon_ffi: "skipped",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "false" } },
    ),
  });
  assert.equal(unexpectedFailure.ok, false);
  assert.ok(
    unexpectedFailure.errors.some((e) => /service_contracts.*expected "skipped", got "failure"/.test(e)),
  );

  // quality_parity succeeded with missing contracts output even if service_contracts succeeded ->
  // ONLY the dedicated missing-contracts check fails.
  const missingContractsOnly = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/x",
    baseRef: "main",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "success",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(missingContractsOnly.ok, false);
  assert.equal(missingContractsOnly.errors.length, 1);
  assert.match(missingContractsOnly.errors[0], /^Missing "contracts"/);

  // quality_parity succeeded with missing contracts output and service_contracts skipped ->
  // BOTH missing-contracts and fail-closed service_contracts errors are reported.
  const missingContractsSkipped = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/x",
    baseRef: "main",
    jobs: makeNeeds({
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "skipped",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    }),
  });
  assert.equal(missingContractsSkipped.ok, false);
  assert.ok(missingContractsSkipped.errors.some((e) => /^Missing "contracts"/.test(e)));
  assert.ok(
    missingContractsSkipped.errors.some((e) =>
      /service_contracts.*expected "success", got "skipped"/.test(e),
    ),
  );

  // quality_parity failed while service_contracts ran and passed -> still FAIL
  const qualityFailedContractsPassed = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "feat/contract-bump",
    baseRef: "main",
    jobs: makeNeeds(
      {
        quality_parity: "failure",
        linux_core_ffi: "success",
        service_contracts: "success",
        windows_msvc: "skipped",
        macos_apple_silicon_ffi: "skipped",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "true" } },
    ),
  });
  assert.equal(qualityFailedContractsPassed.ok, false);
  assert.ok(qualityFailedContractsPassed.errors.some((e) => e.includes("quality_parity")));

  // Cancelled job -> FAIL
  const cancelledLinux = evaluateCiGate({
    eventName: "push",
    repository: REPO,
    ref: "refs/heads/main",
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "cancelled",
        service_contracts: "skipped",
        windows_msvc: "skipped",
        macos_apple_silicon_ffi: "skipped",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "false" } },
    ),
  });
  assert.equal(cancelledLinux.ok, false);
  assert.ok(cancelledLinux.errors.some((e) => e.includes("linux_core_ffi")));
});

test("evaluateCiGate validates same-repo auto-release -> main PRs and workflow_dispatch runs", () => {
  const autoReleasePass = evaluateCiGate({
    eventName: "pull_request",
    repository: REPO,
    headRepo: REPO,
    headRef: "auto-release",
    baseRef: "main",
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
      jobs: makeNeeds(results),
    });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.errors.some((e) => e.includes(brokenJob)));
  }

  const dispatchPass = evaluateCiGate({
    eventName: "workflow_dispatch",
    repository: REPO,
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "success",
        service_contracts: "success",
        windows_msvc: "success",
        macos_apple_silicon_ffi: "success",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "false" } },
    ),
  });
  assert.equal(dispatchPass.ok, true, dispatchPass.errors.join("\n"));
  assert.equal(dispatchPass.route, "workflow_dispatch");

  // workflow_dispatch fails if Service Contracts was skipped even when contracts is false.
  const dispatchMissingContracts = evaluateCiGate({
    eventName: "workflow_dispatch",
    repository: REPO,
    jobs: makeNeeds(
      {
        quality_parity: "success",
        linux_core_ffi: "success",
        service_contracts: "skipped",
        windows_msvc: "success",
        macos_apple_silicon_ffi: "success",
        release_metadata: "skipped",
      },
      { quality_parity: { contracts: "false" } },
    ),
  });
  assert.equal(dispatchMissingContracts.ok, false);
  assert.ok(dispatchMissingContracts.errors.some((e) => e.includes("service_contracts")));
});

test("evaluateCiGate fails if an unexpected extra job fails or is cancelled", () => {
  for (const badResult of ["failure", "cancelled"]) {
    const verdict = evaluateCiGate({
      eventName: "push",
      repository: REPO,
      ref: "refs/heads/main",
      jobs: makeNeeds(
        {
          quality_parity: "success",
          linux_core_ffi: "success",
          service_contracts: "skipped",
          windows_msvc: "skipped",
          macos_apple_silicon_ffi: "skipped",
          release_metadata: "skipped",
          android_aar: badResult,
        },
        { quality_parity: { contracts: "false" } },
      ),
    });
    assert.equal(verdict.ok, false);
    assert.ok(
      verdict.errors.some((e) => e.includes("android_aar") && e.includes(badResult)),
      `Expected error mentioning android_aar and ${badResult}, got: ${verdict.errors.join("; ")}`,
    );
  }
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
    CI_REF: "refs/pull/42/merge",
    CI_HEAD_REPO: REPO,
    CI_HEAD_REF: "auto-release",
    CI_BASE_REF: "main",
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
