import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_ROOT, requireOptionValue, runCommand } from "./common.mjs";

export { DEFAULT_ROOT };
export const CATEGORIES = ["contracts", "advisories", "release"];

const ZERO_SHA = /^0{40}$/;

function normalizePath(filePath) {
  return filePath.split("\\").join("/").replace(/^\.\//, "");
}

export function failOpenClassification() {
  return {
    contracts: true,
    advisories: true,
    release: true,
  };
}

export function parseNulPaths(output) {
  if (!output) return [];
  return output.split("\0").filter((entry) => entry.length > 0);
}

export function isContractsPath(filePath) {
  const path = normalizePath(filePath);
  return (
    path.startsWith("scripts/contracts/") ||
    path.startsWith("generated/") ||
    path === "Cargo.lock" ||
    path === ".github/workflows/ci.yml"
  );
}

export function isAdvisoriesPath(filePath) {
  const path = normalizePath(filePath);
  return (
    path === "Cargo.toml" ||
    path.endsWith("/Cargo.toml") ||
    path === "Cargo.lock" ||
    path === "deny.toml" ||
    path.startsWith("scripts/quality/") ||
    path === ".github/workflows/ci.yml"
  );
}

export function isReleasePath(filePath) {
  const path = normalizePath(filePath);
  return (
    path.startsWith("scripts/release/") ||
    path === ".github/workflows/release.yml" ||
    path === ".github/workflows/auto-release-pr.yml" ||
    path === "Cargo.toml" ||
    path === "Cargo.lock" ||
    path === "CHANGELOG.md"
  );
}

export function classifyPaths(paths) {
  const result = {
    contracts: false,
    advisories: false,
    release: false,
  };
  for (const rawPath of paths) {
    if (isContractsPath(rawPath)) result.contracts = true;
    if (isAdvisoriesPath(rawPath)) result.advisories = true;
    if (isReleasePath(rawPath)) result.release = true;
  }
  return result;
}

export function formatClassification(classification) {
  return (
    CATEGORIES.map((key) => `${key}=${classification[key] ? "true" : "false"}`).join("\n") + "\n"
  );
}

function defaultRunGit(args, cwd) {
  return runCommand("git", args, { cwd });
}

export function detectChanges({
  baseSha,
  headSha,
  cwd = DEFAULT_ROOT,
  runGit = defaultRunGit,
  onFallback = null,
} = {}) {
  const base = typeof baseSha === "string" ? baseSha.trim() : "";
  const head = typeof headSha === "string" ? headSha.trim() : "";
  if (!base || !head || ZERO_SHA.test(head)) {
    const reason = "Missing or zero head/base SHA; failing open for all categories.";
    if (onFallback) onFallback(reason);
    return { ...failOpenClassification(), failOpen: true, reason, paths: [] };
  }

  try {
    const gitArgs = ZERO_SHA.test(base)
      ? ["ls-tree", "-r", "--name-only", "-z", head]
      : ["diff", "--no-renames", "--name-only", "-z", base, head];
    const output = runGit(gitArgs, cwd);
    const paths = parseNulPaths(output);
    return { ...classifyPaths(paths), failOpen: false, reason: null, paths };
  } catch (error) {
    const reason = `Git path classification failed (${error.message}); failing open for all categories.`;
    if (onFallback) onFallback(reason);
    return { ...failOpenClassification(), failOpen: true, reason, paths: [] };
  }
}

export function parseCliArgs(argv) {
  const parsed = {
    baseSha: null,
    headSha: null,
    cwd: DEFAULT_ROOT,
    githubOutput: null,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--base") {
      parsed.baseSha = requireOptionValue(argv, index, "--base", { allowEmpty: true });
      index += 1;
    } else if (arg === "--head") {
      parsed.headSha = requireOptionValue(argv, index, "--head", { allowEmpty: true });
      index += 1;
    } else if (arg === "--root") {
      parsed.cwd = resolve(requireOptionValue(argv, index, "--root"));
      index += 1;
    } else if (arg === "--github-output") {
      parsed.githubOutput = requireOptionValue(argv, index, "--github-output");
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (parsed.baseSha === null && positional.length >= 1) {
    parsed.baseSha = positional[0];
  }
  if (parsed.headSha === null && positional.length >= 2) {
    parsed.headSha = positional[1];
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const result = detectChanges({
      baseSha: args.baseSha,
      headSha: args.headSha,
      cwd: args.cwd,
      onFallback: (reason) => console.error(`warning: ${reason}`),
    });
    const output = formatClassification(result);
    if (args.githubOutput) {
      appendFileSync(args.githubOutput, output);
    }
    process.stdout.write(output);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
