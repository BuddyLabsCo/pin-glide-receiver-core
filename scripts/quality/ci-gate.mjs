import { pathToFileURL } from "node:url";

export const CI_JOBS = [
  { id: "quality_parity", name: "Quality & Parity" },
  { id: "linux_core_ffi", name: "Linux Core & FFI" },
  { id: "service_contracts", name: "Service Contracts" },
  { id: "windows_msvc", name: "Windows MSVC" },
  { id: "macos_apple_silicon_ffi", name: "macOS Apple Silicon FFI" },
  { id: "release_metadata", name: "Release Metadata" },
];

export const VALID_JOB_RESULTS = new Set(["success", "failure", "cancelled", "skipped"]);

const CI_JOB_BY_ID = new Map(CI_JOBS.map((job) => [job.id, job]));

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

export function isAutoReleasePullRequest({
  eventName,
  repository,
  headRepo,
  headRef,
  baseRef,
} = {}) {
  const repo = nonEmptyString(repository);
  const headRepository = nonEmptyString(headRepo);
  return (
    eventName === "pull_request" &&
    repo.length > 0 &&
    headRepository === repo &&
    headRef === "auto-release" &&
    baseRef === "main"
  );
}

export function classifyCiRoute({
  eventName,
  repository,
  headRepo,
  headRef,
  baseRef,
  ref,
} = {}) {
  if (eventName === "pull_request") {
    if (!nonEmptyString(repository)) {
      throw new Error("Missing CI_REPOSITORY for pull_request route classification");
    }
    if (isAutoReleasePullRequest({ eventName, repository, headRepo, headRef, baseRef })) {
      return { route: "auto_release_pr", label: "Release Proposal PR (auto-release -> main)" };
    }
    return { route: "normal_pr", label: "Normal PR" };
  }
  if (eventName === "push") {
    const normalizedRef = nonEmptyString(ref);
    if (normalizedRef && normalizedRef !== "refs/heads/main") {
      throw new Error(
        `Unsupported push ref "${normalizedRef}" for CI gate (expected refs/heads/main)`,
      );
    }
    return { route: "push_main", label: "Push to main" };
  }
  if (eventName === "workflow_dispatch") {
    return { route: "workflow_dispatch", label: "Manual workflow_dispatch" };
  }
  throw new Error(`Unsupported CI event "${String(eventName ?? "")}"`);
}

export function parseContractsChanged(raw) {
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  if (raw === "" || raw === null || raw === undefined) return null;
  throw new Error(`Invalid contracts classification output: ${String(raw)}`);
}

export function expectedJobResults({ route, contractsChanged }) {
  if (route === "normal_pr" || route === "push_main") {
    return {
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: contractsChanged === false ? "skipped" : "success",
      windows_msvc: "skipped",
      macos_apple_silicon_ffi: "skipped",
      release_metadata: "skipped",
    };
  }
  if (route === "auto_release_pr") {
    return {
      quality_parity: "skipped",
      linux_core_ffi: "skipped",
      service_contracts: "skipped",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "success",
    };
  }
  if (route === "workflow_dispatch") {
    return {
      quality_parity: "success",
      linux_core_ffi: "success",
      service_contracts: "success",
      windows_msvc: "success",
      macos_apple_silicon_ffi: "success",
      release_metadata: "skipped",
    };
  }
  throw new Error(`Unsupported CI route: ${String(route)}`);
}

export function parseNeedsJobs(jobsInput) {
  let parsed = jobsInput;
  if (typeof jobsInput === "string") {
    if (!jobsInput.trim()) {
      throw new Error("Missing CI_JOBS_JSON payload");
    }
    try {
      parsed = JSON.parse(jobsInput);
    } catch (error) {
      throw new Error(`Invalid CI_JOBS_JSON payload: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected CI jobs map object");
  }

  const results = {};
  let contractsOutput;
  for (const [jobId, entry] of Object.entries(parsed)) {
    if (typeof entry === "string") {
      results[jobId] = entry;
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      results[jobId] = entry.result;
      if (jobId === "quality_parity" && entry.outputs && typeof entry.outputs === "object") {
        contractsOutput = entry.outputs.contracts;
      }
    } else {
      results[jobId] = undefined;
    }
  }
  return { results, contractsOutput };
}

export function evaluateCiGate({
  eventName,
  repository,
  ref,
  headRepo,
  headRef,
  baseRef,
  contractsChanged,
  jobs,
} = {}) {
  const { route, label } = classifyCiRoute({
    eventName,
    repository,
    ref,
    headRepo,
    headRef,
    baseRef,
  });
  const { results: actual, contractsOutput } = parseNeedsJobs(jobs);
  const rawContracts =
    contractsChanged !== undefined && contractsChanged !== null && contractsChanged !== ""
      ? contractsChanged
      : contractsOutput;
  const parsedContracts = parseContractsChanged(rawContracts);
  const expected = expectedJobResults({ route, contractsChanged: parsedContracts });

  const errors = [];

  if (
    (route === "normal_pr" || route === "push_main") &&
    actual.quality_parity === "success" &&
    parsedContracts === null
  ) {
    errors.push(
      'Missing "contracts" path-classification output from Quality & Parity (quality_parity)',
    );
  }

  for (const job of CI_JOBS) {
    const expectedResult = expected[job.id];
    const actualResult = actual[job.id];
    if (!VALID_JOB_RESULTS.has(actualResult)) {
      errors.push(
        `${job.name} (${job.id}) reported invalid or missing result "${String(actualResult ?? "")}" (expected "${expectedResult}")`,
      );
      continue;
    }
    if (actualResult !== expectedResult) {
      errors.push(
        `${job.name} (${job.id}) expected "${expectedResult}", got "${actualResult}"`,
      );
    }
  }

  for (const [jobId, actualResult] of Object.entries(actual)) {
    if (CI_JOB_BY_ID.has(jobId)) continue;
    if (actualResult !== "success" && actualResult !== "skipped") {
      errors.push(
        `Unexpected CI job (${jobId}) ended with "${String(actualResult ?? "")}"`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    route,
    label,
    contractsChanged: parsedContracts,
    expected,
    actual,
    errors,
  };
}

export function evaluateCiGateFromEnv(env = process.env) {
  return evaluateCiGate({
    eventName: env.CI_EVENT_NAME,
    repository: env.CI_REPOSITORY,
    ref: env.CI_REF,
    headRepo: env.CI_HEAD_REPO,
    headRef: env.CI_HEAD_REF,
    baseRef: env.CI_BASE_REF,
    contractsChanged: env.CI_CONTRACTS_CHANGED,
    jobs: env.CI_JOBS_JSON,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = evaluateCiGateFromEnv(process.env);
    if (!result.ok) {
      console.error(
        `CI gate failed for ${result.label} (${result.route}):\n${result.errors.map((e) => `- ${e}`).join("\n")}`,
      );
      process.exitCode = 1;
    } else {
      const summary = CI_JOBS.map((job) => `${job.id}=${result.actual[job.id]}`).join(", ");
      console.log(`CI gate passed for ${result.label} (${result.route}): ${summary}`);
    }
  } catch (error) {
    console.error(`CI gate error: ${error.message}`);
    process.exitCode = 1;
  }
}
