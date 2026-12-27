import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ROOT } from "./common.mjs";
import { CI_JOBS } from "./ci-gate.mjs";
import { DEFAULT_CANDIDATE_ARTIFACT_NAMES } from "../release/release-publication.mjs";

const WORKFLOWS_DIR = join(DEFAULT_ROOT, ".github", "workflows");

function readWorkflow(filename) {
  return readFileSync(join(WORKFLOWS_DIR, filename), "utf8").replace(/\r\n/g, "\n");
}

function extractTopLevelBlock(yaml, key) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start === -1) return null;
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
      break;
    }
    result.push(line);
  }
  return result.join("\n").trimEnd();
}

function extractJobsMap(yaml) {
  const jobsBlock = extractTopLevelBlock(yaml, "jobs");
  assert.ok(jobsBlock, "Workflow must declare a top-level jobs: section");
  const lines = jobsBlock.split("\n").slice(1);
  const jobs = new Map();
  let currentId = null;
  let currentLines = [];

  for (const line of lines) {
    const header = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      if (currentId) {
        jobs.set(currentId, currentLines.join("\n").trimEnd());
      }
      currentId = header[1];
      currentLines = [line];
      continue;
    }
    if (currentId) {
      currentLines.push(line);
    }
  }
  if (currentId) {
    jobs.set(currentId, currentLines.join("\n").trimEnd());
  }
  return jobs;
}

function extractJobField(jobBlock, field) {
  const lines = jobBlock.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`    ${field}:`));
  if (start === -1) return null;
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith("      ") && !line.startsWith("    #")) {
      break;
    }
    result.push(line);
  }
  return result.join("\n").trimEnd();
}

test(".github/workflows/ci.yml enforces triggers, permissions, concurrency, 7 jobs, and fork-safe routing", () => {
  const yaml = readWorkflow("ci.yml");

  const onBlock = extractTopLevelBlock(yaml, "on");
  assert.ok(onBlock, "ci.yml must declare on:");
  assert.match(onBlock, /^\s+pull_request:/m);
  assert.match(onBlock, /^\s+push:/m);
  assert.match(onBlock, /^\s+- main$/m);
  assert.match(onBlock, /^\s+workflow_dispatch:/m);
  assert.doesNotMatch(yaml, /^\s*schedule:/m, "ci.yml must not declare a schedule cron trigger");
  assert.doesNotMatch(yaml, /\bcron:/, "ci.yml must not declare cron entries");

  const permissionsBlock = extractTopLevelBlock(yaml, "permissions");
  assert.equal(permissionsBlock, "permissions:\n  contents: read");

  const concurrencyBlock = extractTopLevelBlock(yaml, "concurrency");
  assert.ok(concurrencyBlock, "ci.yml must declare concurrency:");
  assert.match(concurrencyBlock, /cancel-in-progress:\s*true/);

  assert.match(yaml, /node-version:\s*["']?24\.18\.0["']?/);
  assert.match(yaml, /uses:\s*Swatinem\/rust-cache@v2/);

  const jobs = extractJobsMap(yaml);
  const expectedJobIds = [...CI_JOBS.map((j) => j.id), "ci-gate"];
  assert.deepEqual([...jobs.keys()], expectedJobIds);

  // Fork-safe Release Proposal condition must verify head repo matches github.repository.
  const forkSafeCheck = "github.event.pull_request.head.repo.full_name == github.repository";
  for (const jobId of [
    "quality_parity",
    "linux_core_ffi",
    "service_contracts",
    "windows_msvc",
    "macos_apple_silicon_ffi",
    "release_metadata",
  ]) {
    const ifBlock = extractJobField(jobs.get(jobId), "if");
    assert.ok(ifBlock, `${jobId} must declare an if: routing guard`);
    assert.ok(
      ifBlock.includes(forkSafeCheck),
      `${jobId} if: guard must check ${forkSafeCheck}`,
    );
    assert.ok(
      ifBlock.includes("github.head_ref == 'auto-release'"),
      `${jobId} if: guard must check github.head_ref == 'auto-release'`,
    );
    assert.ok(
      ifBlock.includes("github.base_ref == 'main'"),
      `${jobId} if: guard must check github.base_ref == 'main'`,
    );
  }

  // Quality & Parity
  const qualityJob = jobs.get("quality_parity");
  assert.match(qualityJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(qualityJob, /node scripts\/quality\/changes\.mjs/);
  assert.match(qualityJob, /node --test\b/);
  assert.match(qualityJob, /scripts\/quality\/\*\.test\.mjs/);
  assert.match(qualityJob, /scripts\/ffi\/\*\.test\.mjs/);
  assert.match(qualityJob, /scripts\/release\/\*\.test\.mjs/);
  assert.match(qualityJob, /node scripts\/release\/auto-release-pr\.mjs check-version/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs source/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs dependencies/);
  assert.match(qualityJob, /node scripts\/quality\/install-tools\.mjs/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs parity/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs advisories/);

  // Linux Core & FFI
  const linuxJob = jobs.get("linux_core_ffi");
  assert.match(linuxJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(linuxJob, /node scripts\/quality\/check\.mjs lint/);
  assert.match(linuxJob, /cargo test --locked -p receiver-core\b/);
  assert.match(linuxJob, /cargo test --locked -p receiver-core --features test-support/);
  assert.match(linuxJob, /cargo test --locked -p receiver-core --features development-transport/);
  assert.match(linuxJob, /cargo test --locked -p receiver-core-ffi/);
  assert.match(linuxJob, /node scripts\/release\/source-bundle\.mjs pack .*--verify/);

  // Service Contracts
  const contractsJob = jobs.get("service_contracts");
  assert.match(contractsJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(extractJobField(contractsJob, "needs"), /quality_parity/);
  const contractsIf = extractJobField(contractsJob, "if");
  assert.ok(contractsIf.includes("!cancelled()"), "service_contracts must run even if quality_parity fails unless cancelled");
  assert.ok(contractsIf.includes("needs.quality_parity.outputs.contracts == 'true'"));
  assert.ok(contractsIf.includes("github.event_name == 'workflow_dispatch'"));
  assert.match(contractsJob, /distribution:\s*temurin/);
  assert.match(contractsJob, /java-version:\s*["']?21["']?/);
  assert.match(contractsJob, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.match(contractsJob, /npm ci --prefix scripts\/contracts --ignore-scripts/);
  assert.match(contractsJob, /node scripts\/contracts\/generate\.mjs --check/);

  // Windows MSVC
  const windowsJob = jobs.get("windows_msvc");
  assert.match(windowsJob, /runs-on:\s*windows-2025/);
  assert.match(windowsJob, /AWS_LC_SYS_PREBUILT_NASM:\s*["']?1["']?/);
  assert.match(
    windowsJob,
    /cargo test --locked -p receiver-core --target x86_64-pc-windows-msvc --features test-support/,
  );
  assert.match(
    windowsJob,
    /cargo test --locked -p receiver-core --target x86_64-pc-windows-msvc --features development-transport/,
  );
  assert.match(windowsJob, /\+crt-static/);
  assert.match(
    windowsJob,
    /cargo build --locked --release -p receiver-core --target x86_64-pc-windows-msvc/,
  );

  // macOS Apple Silicon FFI
  const macosJob = jobs.get("macos_apple_silicon_ffi");
  assert.match(macosJob, /runs-on:\s*macos-15/);
  assert.match(macosJob, /node scripts\/ffi\/build-apple\.mjs --release --smoke-test/);

  // Release Metadata (auto-release PR only — must NOT run on workflow_dispatch)
  const metadataJob = jobs.get("release_metadata");
  assert.match(metadataJob, /runs-on:\s*ubuntu-24\.04/);
  assert.doesNotMatch(extractJobField(metadataJob, "if"), /workflow_dispatch/);
  assert.match(metadataJob, /node scripts\/release\/auto-release-pr\.mjs check-release-metadata/);

  // Single aggregated Required Status Check: CI (ci-gate)
  const gateJob = jobs.get("ci-gate");
  assert.match(gateJob, /name:\s*CI\s*$/m);
  assert.match(gateJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(extractJobField(gateJob, "if"), /always\(\)/);
  const gateNeeds = extractJobField(gateJob, "needs");
  for (const job of CI_JOBS) {
    assert.ok(gateNeeds.includes(job.id), `ci-gate needs must include ${job.id}`);
  }
  assert.match(gateJob, /CI_HEAD_REPO:\s*\$\{\{\s*github\.event\.pull_request\.head\.repo\.full_name\s*\}\}/);
  assert.match(gateJob, /CI_JOBS_JSON:\s*\$\{\{\s*toJSON\(needs\)\s*\}\}/);
  assert.match(gateJob, /node scripts\/quality\/ci-gate\.mjs/);
});

test(".github/workflows/auto-release-pr.yml uses repo-scoped GitHub App token and serialized queue", () => {
  const yaml = readWorkflow("auto-release-pr.yml");

  const onBlock = extractTopLevelBlock(yaml, "on");
  assert.ok(onBlock);
  assert.match(onBlock, /^\s+push:/m);
  assert.match(onBlock, /^\s+- main$/m);
  assert.doesNotMatch(yaml, /^\s*schedule:/m);

  assert.equal(extractTopLevelBlock(yaml, "permissions"), "permissions: {}");

  const concurrencyBlock = extractTopLevelBlock(yaml, "concurrency");
  assert.ok(concurrencyBlock);
  assert.match(concurrencyBlock, /group:\s*auto-release-pr/);
  assert.match(concurrencyBlock, /queue:\s*max/);
  assert.doesNotMatch(concurrencyBlock, /cancel-in-progress:\s*true/);

  assert.match(yaml, /uses:\s*actions\/create-github-app-token@v2/);
  assert.match(yaml, /app-id:\s*\$\{\{\s*secrets\.APP_ID\s*\}\}/);
  assert.match(yaml, /private-key:\s*\$\{\{\s*secrets\.APP_PRIVATE_KEY\s*\}\}/);
  assert.match(yaml, /permission-contents:\s*write/);
  assert.match(yaml, /permission-pull-requests:\s*write/);
  assert.match(yaml, /fetch-depth:\s*0/);
  assert.match(yaml, /node-version:\s*["']?24\.18\.0["']?/);
  assert.match(yaml, /node scripts\/release\/auto-release-pr\.mjs/);
});

test(".github/workflows/release.yml enforces zero cache, scoped GITHUB_TOKEN only, clean-room builds, and rerun recovery", () => {
  const yaml = readWorkflow("release.yml");

  const onBlock = extractTopLevelBlock(yaml, "on");
  assert.ok(onBlock);
  assert.match(onBlock, /^\s+push:/m);
  assert.match(onBlock, /^\s+- main$/m);
  assert.doesNotMatch(yaml, /^\s*schedule:/m);
  assert.equal(extractTopLevelBlock(yaml, "permissions"), "permissions: {}");

  // Clean-room invariants: zero Rust cache, zero custom secrets.
  assert.doesNotMatch(yaml, /rust-cache/i, "release.yml must never use Rust caching");
  assert.doesNotMatch(yaml, /secrets\./, "release.yml must use scoped GITHUB_TOKEN only (no custom secrets)");

  const jobs = extractJobsMap(yaml);
  assert.deepEqual([...jobs.keys()], [
    "authorize",
    "build-source",
    "build-macos-ffi",
    "verify-windows",
    "publish",
  ]);

  // Every checkout must disable persisted credentials.
  const checkoutMatches = [...yaml.matchAll(/uses:\s*actions\/checkout@v4/g)];
  assert.equal(checkoutMatches.length, 5);
  const persistFalseMatches = [...yaml.matchAll(/persist-credentials:\s*false/g)];
  assert.equal(persistFalseMatches.length, 5);

  // authorize
  const authorizeJob = jobs.get("authorize");
  assert.match(authorizeJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(extractJobField(authorizeJob, "if"), /!github\.event\.deleted/);
  const authPerms = extractJobField(authorizeJob, "permissions");
  assert.match(authPerms, /contents:\s*read/);
  assert.match(authPerms, /pull-requests:\s*read/);
  assert.match(authPerms, /actions:\s*read/);
  assert.doesNotMatch(authPerms, /write/);
  const authOutputs = extractJobField(authorizeJob, "outputs");
  for (const outputName of ["eligible", "commit", "version", "tag", "plan"]) {
    assert.ok(authOutputs.includes(`${outputName}:`), `authorize must expose output ${outputName}`);
  }
  assert.match(authorizeJob, /node scripts\/release\/release-eligibility\.mjs/);
  assert.match(authorizeJob, /node scripts\/release\/release-publication\.mjs prepare/);

  // build-source
  const sourceJob = jobs.get("build-source");
  assert.match(sourceJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(extractJobField(sourceJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(sourceJob, "permissions"), /write/);
  assert.match(extractJobField(sourceJob, "if"), /eligible == 'true' && needs\.authorize\.outputs\.plan == 'build'/);
  assert.match(sourceJob, /ref:\s*\$\{\{\s*needs\.authorize\.outputs\.commit\s*\}\}/);
  assert.match(sourceJob, /node scripts\/release\/source-bundle\.mjs pack .*--verify --test/);
  assert.match(sourceJob, /name:\s*release-candidate-source/);

  // build-macos-ffi
  const macosJob = jobs.get("build-macos-ffi");
  assert.match(macosJob, /runs-on:\s*macos-15/);
  assert.match(extractJobField(macosJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(macosJob, "permissions"), /write/);
  assert.match(extractJobField(macosJob, "if"), /eligible == 'true' && needs\.authorize\.outputs\.plan == 'build'/);
  assert.match(macosJob, /ref:\s*\$\{\{\s*needs\.authorize\.outputs\.commit\s*\}\}/);
  assert.match(macosJob, /node scripts\/ffi\/build-apple\.mjs --release --smoke-test/);
  assert.match(macosJob, /name:\s*release-candidate-macos-ffi/);

  // verify-windows
  const windowsJob = jobs.get("verify-windows");
  assert.match(windowsJob, /runs-on:\s*windows-2025/);
  assert.match(extractJobField(windowsJob, "needs"), /authorize/);
  assert.match(extractJobField(windowsJob, "needs"), /build-source/);
  assert.match(extractJobField(windowsJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(windowsJob, "permissions"), /write/);
  assert.match(windowsJob, /AWS_LC_SYS_PREBUILT_NASM:\s*["']?1["']?/);
  assert.match(windowsJob, /ref:\s*\$\{\{\s*needs\.authorize\.outputs\.commit\s*\}\}/);
  assert.match(windowsJob, /uses:\s*actions\/download-artifact@v4/);
  assert.match(windowsJob, /name:\s*release-candidate-source/);
  assert.match(windowsJob, /\+crt-static/);
  assert.match(windowsJob, /record-windows-verification/);
  assert.match(windowsJob, /name:\s*release-verification-windows/);

  // publish
  const publishJob = jobs.get("publish");
  assert.match(publishJob, /runs-on:\s*ubuntu-24\.04/);
  const pubNeeds = extractJobField(publishJob, "needs");
  for (const dep of ["authorize", "build-source", "build-macos-ffi", "verify-windows"]) {
    assert.ok(pubNeeds.includes(dep), `publish needs must include ${dep}`);
  }
  const pubConcurrency = extractJobField(publishJob, "concurrency");
  assert.match(pubConcurrency, /group:\s*release/);
  assert.match(pubConcurrency, /queue:\s*max/);
  assert.doesNotMatch(pubConcurrency, /cancel-in-progress:\s*true/);
  const pubPerms = extractJobField(publishJob, "permissions");
  assert.match(pubPerms, /contents:\s*write/);
  assert.match(pubPerms, /actions:\s*read/);
  const pubIf = extractJobField(publishJob, "if");
  assert.ok(pubIf.includes("always()"));
  assert.ok(pubIf.includes("plan == 'build'"));
  assert.ok(pubIf.includes("plan == 'publish'"));
  assert.match(publishJob, /ref:\s*\$\{\{\s*needs\.authorize\.outputs\.commit\s*\}\}/);
  assert.match(publishJob, /node scripts\/release\/release-publication\.mjs publish/);

  // Every expected candidate artifact name in release-publication.mjs must be wired in release.yml.
  for (const artifactName of DEFAULT_CANDIDATE_ARTIFACT_NAMES) {
    assert.ok(yaml.includes(`name: ${artifactName}`), `release.yml must wire artifact ${artifactName}`);
  }
});
