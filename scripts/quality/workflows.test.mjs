import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ROOT } from "./common.mjs";
import { CI_JOBS } from "./ci-gate.mjs";
import { DEFAULT_CANDIDATE_ARTIFACT_NAMES } from "../release/release-publication.mjs";

const WORKFLOWS_DIR = join(DEFAULT_ROOT, ".github", "workflows");
const REPO = "BuddyLabsCo/pin-glide-receiver-core";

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

function extractIndentedField(block, indent, field) {
  const prefix = `${" ".repeat(indent)}${field}:`;
  const childIndent = " ".repeat(indent + 2);
  const commentPrefix = `${" ".repeat(indent)}#`;
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start === -1) return null;
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith(childIndent) && !line.startsWith(commentPrefix)) {
      break;
    }
    result.push(line);
  }
  return result.join("\n").trimEnd();
}

function extractJobField(jobBlock, field) {
  return extractIndentedField(jobBlock, 4, field);
}

function extractJobSteps(jobBlock) {
  const stepsBlock = extractJobField(jobBlock, "steps");
  assert.ok(stepsBlock, "Job must declare steps:");
  const lines = stepsBlock.split("\n").slice(1);
  const steps = [];
  let current = null;
  for (const line of lines) {
    if (/^      - /.test(line)) {
      if (current) steps.push(current.join("\n").trimEnd());
      current = [line];
      continue;
    }
    if (current) current.push(line);
  }
  if (current) steps.push(current.join("\n").trimEnd());
  return steps;
}

function extractStepField(stepBlock, field) {
  const lines = stepBlock.split("\n");
  const firstLinePrefix = `      - ${field}:`;
  const otherLinePrefix = `        ${field}:`;
  const start = lines.findIndex(
    (line) => line.startsWith(firstLinePrefix) || line.startsWith(otherLinePrefix),
  );
  if (start === -1) return null;
  const result = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 0 && !line.startsWith("          ")) {
      break;
    }
    result.push(line);
  }
  return result.join("\n").trimEnd();
}

function extractIfExpression(fieldBlock) {
  assert.ok(fieldBlock, "Missing if: field");
  const lines = fieldBlock.split("\n");
  const firstValue = lines[0].replace(/^[^:]+:\s*/, "").trim();
  let expr;
  if (firstValue === ">-" || firstValue === ">" || firstValue === "|-" || firstValue === "|") {
    expr = lines
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ");
  } else {
    expr = firstValue;
  }
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  return (wrapped ? wrapped[1] : expr).trim();
}

// Zero-dependency GitHub Actions boolean expression evaluator for workflow `if:` verification.
function tokenizeGha(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (expr.startsWith("&&", i) || expr.startsWith("||", i) || expr.startsWith("==", i) || expr.startsWith("!=", i)) {
      tokens.push({ type: "op", value: expr.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === "!" || ch === "(" || ch === ")") {
      tokens.push({ type: "punct", value: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      let value = "";
      i += 1;
      while (i < expr.length) {
        if (expr[i] === "'" && expr[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        if (expr[i] === "'") {
          i += 1;
          break;
        }
        value += expr[i];
        i += 1;
      }
      tokens.push({ type: "string", value });
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(expr.slice(i));
    if (ident) {
      tokens.push({ type: "ident", value: ident[0] });
      i += ident[0].length;
      continue;
    }
    throw new Error(`Unexpected token in GitHub Actions expression at "${expr.slice(i)}"`);
  }
  return tokens;
}

function resolveGhaPath(path, ctx) {
  let current = ctx;
  for (const part of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") {
      return "";
    }
    current = current[part];
  }
  return current === undefined || current === null ? "" : current;
}

function evaluateGhaExpression(expr, ctx) {
  const tokens = tokenizeGha(expr);
  let pos = 0;

  function peek() {
    return tokens[pos] ?? null;
  }

  function consume(expected) {
    const tok = tokens[pos];
    if (!tok || (expected && tok.value !== expected)) {
      throw new Error(`Expected "${expected}" at token ${pos} in expression: ${expr}`);
    }
    pos += 1;
    return tok;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "op" && peek().value === "||") {
      consume("||");
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === "op" && peek().value === "&&") {
      consume("&&");
      const right = parseEquality();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek()?.type === "op" && (peek().value === "==" || peek().value === "!=")) {
      const op = consume().value;
      const right = parseUnary();
      left = op === "==" ? left === right : left !== right;
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === "punct" && peek().value === "!") {
      consume("!");
      return !Boolean(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error(`Unexpected end of expression: ${expr}`);
    if (tok.type === "punct" && tok.value === "(") {
      consume("(");
      const val = parseOr();
      consume(")");
      return val;
    }
    if (tok.type === "string") {
      consume();
      return tok.value;
    }
    if (tok.type === "ident") {
      consume();
      if (peek()?.type === "punct" && peek().value === "(") {
        consume("(");
        consume(")");
        if (tok.value === "always") return true;
        if (tok.value === "cancelled") return Boolean(ctx.cancelled);
        throw new Error(`Unsupported function "${tok.value}()" in expression: ${expr}`);
      }
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      return resolveGhaPath(tok.value, ctx);
    }
    throw new Error(`Unexpected token "${tok.value}" in expression: ${expr}`);
  }

  const value = parseOr();
  assert.equal(pos, tokens.length, `Unconsumed trailing tokens in expression: ${expr}`);
  return Boolean(value);
}

function makeCiContext({
  eventName,
  repository = REPO,
  headRepo = "",
  headRef = "",
  baseRef = "",
  qualityResult = "success",
  contractsOutput = "",
  advisoriesOutput = "",
  cancelled = false,
}) {
  return {
    cancelled,
    github: {
      event_name: eventName,
      repository,
      head_ref: headRef,
      base_ref: baseRef,
      event: {
        pull_request: {
          head: { repo: { full_name: headRepo } },
        },
      },
    },
    needs: {
      quality_parity: {
        result: qualityResult,
        outputs: { contracts: contractsOutput },
      },
    },
    steps: {
      changes: {
        outputs: { advisories: advisoriesOutput },
      },
    },
  };
}

test(".github/workflows/ci.yml enforces triggers, permissions, concurrency, fork-safe boolean routing, and per-job contracts", () => {
  const yaml = readWorkflow("ci.yml");

  const onBlock = extractTopLevelBlock(yaml, "on");
  assert.ok(onBlock, "ci.yml must declare on:");
  assert.match(onBlock, /^\s+pull_request:/m);
  assert.match(onBlock, /^\s+push:/m);
  assert.match(onBlock, /^\s+- main$/m);
  assert.match(onBlock, /^\s+workflow_dispatch:/m);
  assert.doesNotMatch(yaml, /^\s*schedule:/m, "ci.yml must not declare a schedule cron trigger");
  assert.doesNotMatch(yaml, /\bcron:/, "ci.yml must not declare cron entries");

  assert.equal(extractTopLevelBlock(yaml, "permissions"), "permissions:\n  contents: read");

  const concurrencyBlock = extractTopLevelBlock(yaml, "concurrency");
  assert.ok(concurrencyBlock, "ci.yml must declare concurrency:");
  assert.match(concurrencyBlock, /cancel-in-progress:\s*true/);

  const jobs = extractJobsMap(yaml);
  const expectedJobIds = [...CI_JOBS.map((j) => j.id), "ci-gate"];
  assert.deepEqual([...jobs.keys()], expectedJobIds);

  // Evaluate EVERY routed job's actual `if:` expression against concrete GitHub Actions contexts.
  const jobIfs = Object.fromEntries(
    CI_JOBS.map((job) => [job.id, extractIfExpression(extractJobField(jobs.get(job.id), "if"))]),
  );

  const scenarios = [
    {
      name: "Normal PR (contracts=false)",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: REPO,
        headRef: "feat/issue-8",
        baseRef: "main",
        contractsOutput: "false",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Normal PR (contracts=true, quality_parity failed -> Service Contracts still runs)",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: REPO,
        headRef: "feat/contracts",
        baseRef: "main",
        qualityResult: "failure",
        contractsOutput: "true",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: true,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Normal PR (contracts=true, quality_parity cancelled -> Service Contracts skipped)",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: REPO,
        headRef: "feat/contracts",
        baseRef: "main",
        qualityResult: "cancelled",
        contractsOutput: "true",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Cross-repo fork PR spoofing branch name auto-release -> routed as Normal PR",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: "attacker/pin-glide-receiver-core",
        headRef: "auto-release",
        baseRef: "main",
        contractsOutput: "false",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Deleted-fork PR spoofing auto-release -> routed as Normal PR",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: "",
        headRef: "auto-release",
        baseRef: "main",
        contractsOutput: "true",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: true,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Same-repo PR auto-release -> non-main base -> routed as Normal PR",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: REPO,
        headRef: "auto-release",
        baseRef: "develop",
        contractsOutput: "false",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "Same-repo Release Proposal PR (auto-release -> main)",
      ctx: makeCiContext({
        eventName: "pull_request",
        headRepo: REPO,
        headRef: "auto-release",
        baseRef: "main",
        qualityResult: "skipped",
        contractsOutput: "",
      }),
      expected: {
        quality_parity: false,
        linux_core_ffi: false,
        service_contracts: false,
        windows_msvc: true,
        macos_apple_silicon_ffi: true,
        release_metadata: true,
      },
    },
    {
      name: "push to main (contracts=false)",
      ctx: makeCiContext({
        eventName: "push",
        contractsOutput: "false",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "push to main (contracts=true, quality_parity failed)",
      ctx: makeCiContext({
        eventName: "push",
        qualityResult: "failure",
        contractsOutput: "true",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: true,
        windows_msvc: false,
        macos_apple_silicon_ffi: false,
        release_metadata: false,
      },
    },
    {
      name: "workflow_dispatch (contracts=false, quality_parity failed -> Service Contracts still runs; Release Metadata skipped)",
      ctx: makeCiContext({
        eventName: "workflow_dispatch",
        qualityResult: "failure",
        contractsOutput: "false",
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: true,
        windows_msvc: true,
        macos_apple_silicon_ffi: true,
        release_metadata: false,
      },
    },
    {
      name: "workflow_dispatch cancelled -> Service Contracts does not run",
      ctx: makeCiContext({
        eventName: "workflow_dispatch",
        cancelled: true,
      }),
      expected: {
        quality_parity: true,
        linux_core_ffi: true,
        service_contracts: false,
        windows_msvc: true,
        macos_apple_silicon_ffi: true,
        release_metadata: false,
      },
    },
  ];

  for (const scenario of scenarios) {
    for (const job of CI_JOBS) {
      const actual = evaluateGhaExpression(jobIfs[job.id], scenario.ctx);
      assert.equal(
        actual,
        scenario.expected[job.id],
        `ci.yml job "${job.id}" misrouted for scenario "${scenario.name}"`,
      );
    }
  }

  // Every setup-node step across ci.yml must pin Node 24.18.0.
  for (const [jobId, jobBlock] of jobs.entries()) {
    for (const step of extractJobSteps(jobBlock)) {
      if (step.includes("actions/setup-node@")) {
        assert.match(
          step,
          /node-version:\s*["']?24\.18\.0["']?/,
          `ci.yml job "${jobId}" setup-node step must pin 24.18.0`,
        );
      }
    }
  }

  // Every Cargo-running job in ci.yml must use Swatinem/rust-cache@v2.
  for (const cargoJobId of [
    "quality_parity",
    "linux_core_ffi",
    "windows_msvc",
    "macos_apple_silicon_ffi",
  ]) {
    assert.match(
      jobs.get(cargoJobId),
      /uses:\s*Swatinem\/rust-cache@v2/,
      `ci.yml job "${cargoJobId}" must use Swatinem/rust-cache@v2`,
    );
  }

  // Quality & Parity per-job & per-step contracts
  const qualityJob = jobs.get("quality_parity");
  assert.match(qualityJob, /runs-on:\s*ubuntu-24\.04/);
  const qualityOutputs = extractJobField(qualityJob, "outputs");
  assert.ok(qualityOutputs, "quality_parity must declare outputs:");
  for (const outputKey of ["contracts", "advisories", "release"]) {
    assert.match(
      qualityOutputs,
      new RegExp(`${outputKey}:\\s*\\$\\{\\{\\s*steps\\.changes\\.outputs\\.${outputKey}\\s*\\}\\}`),
    );
  }
  const qualitySteps = extractJobSteps(qualityJob);
  const qualityCheckout = qualitySteps.find((s) => s.includes("actions/checkout@v4"));
  assert.match(qualityCheckout, /fetch-depth:\s*0/);
  assert.match(qualityJob, /node scripts\/quality\/changes\.mjs/);
  assert.match(qualityJob, /node --test scripts\/quality\/\*\.test\.mjs scripts\/ffi\/\*\.test\.mjs scripts\/release\/\*\.test\.mjs/);
  assert.match(qualityJob, /node scripts\/release\/auto-release-pr\.mjs check-version/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs source/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs dependencies/);
  assert.match(qualityJob, /node scripts\/quality\/install-tools\.mjs nightly/);
  assert.match(qualityJob, /node scripts\/quality\/check\.mjs parity/);
  const advisoryStep = qualitySteps.find((s) => s.includes("check.mjs advisories"));
  assert.ok(advisoryStep, "quality_parity must include a RustSec advisory step");
  assert.match(advisoryStep, /node scripts\/quality\/install-tools\.mjs cargo-deny/);
  const advisoryIf = extractIfExpression(extractStepField(advisoryStep, "if"));
  assert.equal(
    evaluateGhaExpression(advisoryIf, makeCiContext({ eventName: "pull_request", advisoriesOutput: "false" })),
    false,
  );
  assert.equal(
    evaluateGhaExpression(advisoryIf, makeCiContext({ eventName: "pull_request", advisoriesOutput: "true" })),
    true,
  );
  assert.equal(
    evaluateGhaExpression(advisoryIf, makeCiContext({ eventName: "push", advisoriesOutput: "false" })),
    true,
  );
  assert.equal(
    evaluateGhaExpression(
      advisoryIf,
      makeCiContext({ eventName: "workflow_dispatch", advisoriesOutput: "false" }),
    ),
    true,
  );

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
  assert.match(contractsJob, /distribution:\s*temurin/);
  assert.match(contractsJob, /java-version:\s*["']?21["']?/);
  assert.match(contractsJob, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.match(contractsJob, /npm ci --prefix scripts\/contracts --ignore-scripts/);
  assert.match(contractsJob, /node scripts\/contracts\/generate\.mjs --check/);

  // Windows MSVC
  const windowsJob = jobs.get("windows_msvc");
  assert.match(windowsJob, /runs-on:\s*windows-2025/);
  assert.match(windowsJob, /AWS_LC_SYS_PREBUILT_NASM:\s*["']?1["']?/);
  const windowsToolchainStep = extractJobSteps(windowsJob).find((s) =>
    s.includes("rustup show active-toolchain"),
  );
  assert.ok(windowsToolchainStep);
  assert.match(windowsToolchainStep, /\$LASTEXITCODE -ne 0/);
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
  const macosToolchainStep = extractJobSteps(macosJob).find((s) =>
    s.includes("Ensure pinned Rust toolchain and Apple Silicon target"),
  );
  assert.ok(
    macosToolchainStep,
    "macos_apple_silicon_ffi must configure the pinned Rust toolchain and Apple Silicon target",
  );
  assert.match(macosToolchainStep, /rustup target add aarch64-apple-darwin/);
  assert.match(macosToolchainStep, /rustup component add llvm-tools/);
  assert.match(macosJob, /node scripts\/ffi\/build-apple\.mjs --release --smoke-test/);

  // Non-macOS jobs stay minimal and do not download llvm-tools.
  for (const nonMacosJobId of ["quality_parity", "linux_core_ffi", "windows_msvc"]) {
    assert.doesNotMatch(
      jobs.get(nonMacosJobId),
      /llvm-tools/,
      `ci.yml job "${nonMacosJobId}" should not install llvm-tools`,
    );
  }

  // Release Metadata
  const metadataJob = jobs.get("release_metadata");
  assert.match(metadataJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(metadataJob, /node scripts\/release\/auto-release-pr\.mjs check-release-metadata/);

  // Single aggregated Required Status Check: CI (ci-gate)
  const gateJob = jobs.get("ci-gate");
  assert.match(gateJob, /name:\s*CI\s*$/m);
  assert.match(gateJob, /runs-on:\s*ubuntu-24\.04/);
  assert.equal(extractIfExpression(extractJobField(gateJob, "if")), "always()");
  const gateNeeds = extractJobField(gateJob, "needs");
  for (const job of CI_JOBS) {
    assert.ok(gateNeeds.includes(job.id), `ci-gate needs must include ${job.id}`);
  }
  const gateStep = extractJobSteps(gateJob).find((s) => s.includes("scripts/quality/ci-gate.mjs"));
  assert.ok(gateStep, "ci-gate must run node scripts/quality/ci-gate.mjs");
  for (const requiredEnv of [
    /CI_EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/,
    /CI_REPOSITORY:\s*\$\{\{\s*github\.repository\s*\}\}/,
    /CI_REF:\s*\$\{\{\s*github\.ref\s*\}\}/,
    /CI_HEAD_REPO:\s*\$\{\{\s*github\.event\.pull_request\.head\.repo\.full_name\s*\}\}/,
    /CI_HEAD_REF:\s*\$\{\{\s*github\.head_ref\s*\}\}/,
    /CI_BASE_REF:\s*\$\{\{\s*github\.base_ref\s*\}\}/,
    /CI_JOBS_JSON:\s*\$\{\{\s*toJSON\(needs\)\s*\}\}/,
  ]) {
    assert.match(gateStep, requiredEnv, `ci-gate step missing env wiring ${requiredEnv}`);
  }
});

test(".github/workflows/auto-release-pr.yml uses repo-scoped GitHub App token, token wiring, and serialized queue", () => {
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
  assert.match(concurrencyBlock, /cancel-in-progress:\s*false/);
  assert.match(concurrencyBlock, /queue:\s*max/);

  const jobs = extractJobsMap(yaml);
  assert.deepEqual([...jobs.keys()], ["auto-release-pr"]);
  const job = jobs.get("auto-release-pr");
  assert.match(job, /runs-on:\s*ubuntu-24\.04/);
  const jobIf = extractIfExpression(extractJobField(job, "if"));
  assert.equal(evaluateGhaExpression(jobIf, { github: { event: { deleted: false } } }), true);
  assert.equal(evaluateGhaExpression(jobIf, { github: { event: { deleted: true } } }), false);

  const steps = extractJobSteps(job);
  const appTokenStep = steps.find((s) => s.includes("actions/create-github-app-token@v2"));
  assert.ok(appTokenStep, "auto-release-pr must mint a GitHub App token");
  assert.match(appTokenStep, /id:\s*app-token/);
  assert.match(appTokenStep, /app-id:\s*\$\{\{\s*secrets\.APP_ID\s*\}\}/);
  assert.match(appTokenStep, /private-key:\s*\$\{\{\s*secrets\.APP_PRIVATE_KEY\s*\}\}/);
  assert.match(appTokenStep, /repositories:\s*\$\{\{\s*github\.event\.repository\.name\s*\}\}/);
  assert.match(appTokenStep, /permission-contents:\s*write/);
  assert.match(appTokenStep, /permission-pull-requests:\s*write/);

  const checkoutStep = steps.find((s) => s.includes("actions/checkout@v4"));
  assert.ok(checkoutStep, "auto-release-pr must checkout main");
  assert.match(checkoutStep, /ref:\s*main/);
  assert.match(checkoutStep, /fetch-depth:\s*0/);
  assert.match(checkoutStep, /token:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/);

  const nodeStep = steps.find((s) => s.includes("actions/setup-node@v4"));
  assert.ok(nodeStep);
  assert.match(nodeStep, /node-version:\s*["']?24\.18\.0["']?/);

  const runStep = steps.find((s) => s.includes("scripts/release/auto-release-pr.mjs"));
  assert.ok(runStep, "auto-release-pr must invoke scripts/release/auto-release-pr.mjs");
  assert.match(runStep, /GH_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/);
  assert.match(runStep, /PUSH_BEFORE:\s*\$\{\{\s*github\.event\.before\s*\}\}/);
  assert.match(runStep, /PUSH_AFTER:\s*\$\{\{\s*github\.event\.after\s*\}\}/);
});

function makeReleaseContext({
  deleted = false,
  cancelled = false,
  authResult = "success",
  eligible = "true",
  plan = "build",
  buildSourceResult = "success",
  buildMacosResult = "success",
  verifyWindowsResult = "success",
} = {}) {
  return {
    cancelled,
    github: { event: { deleted } },
    needs: {
      authorize: {
        result: authResult,
        outputs: { eligible, plan },
      },
      "build-source": { result: buildSourceResult },
      "build-macos-ffi": { result: buildMacosResult },
      "verify-windows": { result: verifyWindowsResult },
    },
  };
}

test(".github/workflows/release.yml enforces zero cache, scoped GITHUB_TOKEN only, clean-room builds, overwrite-safe uploads, and rerun recovery", () => {
  const yaml = readWorkflow("release.yml");

  const onBlock = extractTopLevelBlock(yaml, "on");
  assert.ok(onBlock);
  assert.match(onBlock, /^\s+push:/m);
  assert.match(onBlock, /^\s+- main$/m);
  assert.doesNotMatch(yaml, /^\s*schedule:/m);
  assert.equal(extractTopLevelBlock(yaml, "permissions"), "permissions: {}");

  // Clean-room invariants: zero Rust cache, zero custom secrets.
  assert.doesNotMatch(yaml, /rust-cache/i, "release.yml must never use Rust caching");
  assert.doesNotMatch(
    yaml,
    /secrets\./,
    "release.yml must use scoped GITHUB_TOKEN only (no custom secrets)",
  );

  const jobs = extractJobsMap(yaml);
  assert.deepEqual([...jobs.keys()], [
    "authorize",
    "build-source",
    "build-macos-ffi",
    "verify-windows",
    "publish",
  ]);

  // Every job must disable persisted checkout credentials and pin Node 24.18.0.
  for (const [jobId, jobBlock] of jobs.entries()) {
    const steps = extractJobSteps(jobBlock);
    const checkout = steps.find((s) => s.includes("actions/checkout@v4"));
    assert.ok(checkout, `release.yml job "${jobId}" must checkout repository`);
    assert.match(checkout, /persist-credentials:\s*false/);
    if (jobId !== "authorize") {
      assert.match(checkout, /ref:\s*\$\{\{\s*needs\.authorize\.outputs\.commit\s*\}\}/);
    }
    const setupNode = steps.find((s) => s.includes("actions/setup-node@v4"));
    assert.ok(setupNode, `release.yml job "${jobId}" must setup Node.js`);
    assert.match(setupNode, /node-version:\s*["']?24\.18\.0["']?/);
  }

  // authorize
  const authorizeJob = jobs.get("authorize");
  assert.match(authorizeJob, /runs-on:\s*ubuntu-24\.04/);
  const authorizeIf = extractIfExpression(extractJobField(authorizeJob, "if"));
  assert.equal(evaluateGhaExpression(authorizeIf, makeReleaseContext({ deleted: false })), true);
  assert.equal(evaluateGhaExpression(authorizeIf, makeReleaseContext({ deleted: true })), false);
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
  const prepareStep = extractJobSteps(authorizeJob).find((s) =>
    s.includes("release-publication.mjs prepare"),
  );
  assert.ok(prepareStep);
  const prepareIf = extractIfExpression(extractStepField(prepareStep, "if"));
  assert.equal(
    evaluateGhaExpression(prepareIf, { steps: { eligibility: { outputs: { eligible: "true" } } } }),
    true,
  );
  assert.equal(
    evaluateGhaExpression(prepareIf, { steps: { eligibility: { outputs: { eligible: "false" } } } }),
    false,
  );

  // Clean-room build/verify `if:` guards must run ONLY when eligible=='true' && plan=='build'.
  for (const buildJobId of ["build-source", "build-macos-ffi", "verify-windows"]) {
    const buildIf = extractIfExpression(extractJobField(jobs.get(buildJobId), "if"));
    assert.equal(
      evaluateGhaExpression(buildIf, makeReleaseContext({ eligible: "true", plan: "build" })),
      true,
      `${buildJobId} must run for eligible build plan`,
    );
    for (const skipCase of [
      { eligible: "false", plan: "build" },
      { eligible: "true", plan: "publish" },
      { eligible: "true", plan: "complete" },
      { eligible: "true", plan: "" },
    ]) {
      assert.equal(
        evaluateGhaExpression(buildIf, makeReleaseContext(skipCase)),
        false,
        `${buildJobId} must skip for ${JSON.stringify(skipCase)}`,
      );
    }
  }

  // build-source
  const sourceJob = jobs.get("build-source");
  assert.match(sourceJob, /runs-on:\s*ubuntu-24\.04/);
  assert.match(extractJobField(sourceJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(sourceJob, "permissions"), /write/);
  assert.match(sourceJob, /node scripts\/release\/source-bundle\.mjs pack .*--verify --test/);
  const sourceUpload = extractJobSteps(sourceJob).find((s) =>
    s.includes("actions/upload-artifact@v4"),
  );
  assert.ok(sourceUpload);
  assert.match(sourceUpload, /name:\s*release-candidate-source/);
  assert.match(sourceUpload, /if-no-files-found:\s*error/);
  assert.match(sourceUpload, /overwrite:\s*true/);

  // build-macos-ffi
  const macosJob = jobs.get("build-macos-ffi");
  assert.match(macosJob, /runs-on:\s*macos-15/);
  assert.match(extractJobField(macosJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(macosJob, "permissions"), /write/);
  const macosToolchainStep = extractJobSteps(macosJob).find((s) =>
    s.includes("Ensure pinned Rust toolchain and Apple Silicon target"),
  );
  assert.ok(
    macosToolchainStep,
    "build-macos-ffi must configure the pinned Rust toolchain and Apple Silicon target",
  );
  assert.match(macosToolchainStep, /rustup target add aarch64-apple-darwin/);
  assert.match(macosToolchainStep, /rustup component add llvm-tools/);
  assert.match(macosJob, /node scripts\/ffi\/build-apple\.mjs --release --smoke-test/);
  for (const nonMacosJobId of ["build-source", "verify-windows"]) {
    assert.doesNotMatch(
      jobs.get(nonMacosJobId),
      /llvm-tools/,
      `release.yml job "${nonMacosJobId}" should not install llvm-tools`,
    );
  }
  const macosUpload = extractJobSteps(macosJob).find((s) =>
    s.includes("actions/upload-artifact@v4"),
  );
  assert.ok(macosUpload);
  assert.match(macosUpload, /name:\s*release-candidate-macos-ffi/);
  assert.match(macosUpload, /if-no-files-found:\s*error/);
  assert.match(macosUpload, /overwrite:\s*true/);

  // verify-windows
  const windowsJob = jobs.get("verify-windows");
  assert.match(windowsJob, /runs-on:\s*windows-2025/);
  assert.match(extractJobField(windowsJob, "needs"), /authorize/);
  assert.match(extractJobField(windowsJob, "needs"), /build-source/);
  assert.match(extractJobField(windowsJob, "permissions"), /contents:\s*read/);
  assert.doesNotMatch(extractJobField(windowsJob, "permissions"), /write/);
  assert.match(windowsJob, /AWS_LC_SYS_PREBUILT_NASM:\s*["']?1["']?/);
  const windowsSteps = extractJobSteps(windowsJob);
  const windowsToolchain = windowsSteps.find((s) => s.includes("rustup show active-toolchain"));
  assert.ok(windowsToolchain);
  assert.match(windowsToolchain, /\$LASTEXITCODE -ne 0/);
  const windowsDownload = windowsSteps.find((s) => s.includes("actions/download-artifact@v4"));
  assert.ok(windowsDownload);
  assert.match(windowsDownload, /name:\s*release-candidate-source/);
  const windowsVerifyStep = windowsSteps.find((s) => s.includes("tar -xzf"));
  assert.ok(windowsVerifyStep, "verify-windows must unpack candidate source tarball via tar -xzf");
  assert.match(
    windowsVerifyStep,
    /cargo test --locked -p receiver-core --target x86_64-pc-windows-msvc --features test-support/,
  );
  assert.match(
    windowsVerifyStep,
    /cargo test --locked -p receiver-core --target x86_64-pc-windows-msvc --features development-transport/,
  );
  assert.match(windowsVerifyStep, /\+crt-static/);
  assert.match(
    windowsVerifyStep,
    /cargo build --locked --release -p receiver-core --target x86_64-pc-windows-msvc/,
  );
  assert.match(windowsJob, /record-windows-verification/);
  const windowsUpload = windowsSteps.find((s) => s.includes("actions/upload-artifact@v4"));
  assert.ok(windowsUpload);
  assert.match(windowsUpload, /name:\s*release-verification-windows/);
  assert.match(windowsUpload, /if-no-files-found:\s*error/);
  assert.match(windowsUpload, /overwrite:\s*true/);

  // publish
  const publishJob = jobs.get("publish");
  assert.match(publishJob, /runs-on:\s*ubuntu-24\.04/);
  const pubNeeds = extractJobField(publishJob, "needs");
  for (const dep of ["authorize", "build-source", "build-macos-ffi", "verify-windows"]) {
    assert.ok(pubNeeds.includes(dep), `publish needs must include ${dep}`);
  }
  const pubConcurrency = extractJobField(publishJob, "concurrency");
  assert.match(pubConcurrency, /group:\s*release/);
  assert.match(pubConcurrency, /cancel-in-progress:\s*false/);
  assert.match(pubConcurrency, /queue:\s*max/);
  const pubPerms = extractJobField(publishJob, "permissions");
  assert.match(pubPerms, /contents:\s*write/);
  assert.match(pubPerms, /actions:\s*read/);

  // Evaluate publish.if boolean logic across fresh builds, failures, cancellations, and rerun recovery.
  const pubIf = extractIfExpression(extractJobField(publishJob, "if"));
  assert.equal(
    evaluateGhaExpression(
      pubIf,
      makeReleaseContext({
        plan: "build",
        buildSourceResult: "success",
        buildMacosResult: "success",
        verifyWindowsResult: "success",
      }),
    ),
    true,
    "publish must run when plan==build and all 3 build/verify jobs succeed",
  );
  assert.equal(
    evaluateGhaExpression(
      pubIf,
      makeReleaseContext({
        plan: "publish",
        buildSourceResult: "skipped",
        buildMacosResult: "skipped",
        verifyWindowsResult: "skipped",
      }),
    ),
    true,
    "publish must run on rerun recovery (plan==publish with all 3 build/verify jobs skipped)",
  );
  for (const blockedCase of [
    { plan: "complete", buildSourceResult: "skipped", buildMacosResult: "skipped", verifyWindowsResult: "skipped" },
    { eligible: "false", plan: "build" },
    { authResult: "failure", plan: "build" },
    { cancelled: true, plan: "build" },
    { cancelled: true, plan: "publish", buildSourceResult: "skipped", buildMacosResult: "skipped", verifyWindowsResult: "skipped" },
    { plan: "build", buildSourceResult: "failure" },
    { plan: "build", buildMacosResult: "failure" },
    { plan: "build", verifyWindowsResult: "failure" },
    { plan: "build", verifyWindowsResult: "cancelled" },
    { plan: "build", verifyWindowsResult: "skipped" },
    { plan: "publish", buildSourceResult: "failure", buildMacosResult: "skipped", verifyWindowsResult: "skipped" },
  ]) {
    assert.equal(
      evaluateGhaExpression(pubIf, makeReleaseContext(blockedCase)),
      false,
      `publish must NOT run for ${JSON.stringify(blockedCase)}`,
    );
  }

  // Every download-artifact step in publish must be gated by plan == 'build'.
  const publishSteps = extractJobSteps(publishJob);
  const publishDownloads = publishSteps.filter((s) => s.includes("actions/download-artifact@v4"));
  assert.equal(publishDownloads.length, DEFAULT_CANDIDATE_ARTIFACT_NAMES.length);
  for (const artifactName of DEFAULT_CANDIDATE_ARTIFACT_NAMES) {
    const dlStep = publishDownloads.find((s) => s.includes(`name: ${artifactName}`));
    assert.ok(dlStep, `publish must download artifact ${artifactName}`);
    const dlIf = extractIfExpression(extractStepField(dlStep, "if"));
    assert.equal(evaluateGhaExpression(dlIf, makeReleaseContext({ plan: "build" })), true);
    assert.equal(evaluateGhaExpression(dlIf, makeReleaseContext({ plan: "publish" })), false);
  }

  assert.match(publishJob, /node scripts\/release\/release-publication\.mjs publish/);
});
