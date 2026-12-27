import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LOCKFILE,
  RUST_TOOLCHAIN,
  SERVICE_LOCK,
  readRustToolchain,
  readServiceContract,
  readUniffiVersion,
  requireCommitSha,
  verifyWorkspaceVersion,
} from "./release-metadata.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export function isAuthorizedReleasePull(pr, repository, commit) {
  if (!pr || typeof pr !== "object") return false;
  if (pr.isCrossRepository === true) return false;
  if (!pr.merged_at) return false;
  if (pr.merge_commit_sha !== commit) return false;
  if (pr.base?.ref !== "main") return false;
  if (pr.head?.ref !== "auto-release") return false;
  if (pr.base?.repo?.full_name !== repository) return false;
  if (pr.head?.repo?.full_name !== repository) return false;
  return true;
}

export function checkReleaseEligibility({
  env,
  commit,
  listCommitPulls,
  read,
  writeOutput = (path, content) => appendFileSync(path, content),
}) {
  if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== "refs/heads/main") {
    throw new Error("Unauthorized release event or ref");
  }
  const repository = env.GITHUB_REPOSITORY;
  if (typeof repository !== "string" || !REPOSITORY_PATTERN.test(repository)) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${String(repository)}`);
  }
  const eventSha = requireCommitSha(env.GITHUB_SHA, "GITHUB_SHA");
  const headCommit = requireCommitSha(commit, "HEAD commit");
  if (headCommit !== eventSha) {
    throw new Error(`Checkout HEAD (${headCommit}) does not match GITHUB_SHA (${eventSha})`);
  }

  const pulls = listCommitPulls(repository, headCommit);
  if (!Array.isArray(pulls)) {
    throw new Error("Expected pull request list array from commit lookup");
  }
  const matching = pulls.filter((pr) => isAuthorizedReleasePull(pr, repository, headCommit));
  const distinctByNumber = new Map(matching.map((pr) => [pr.number, pr]));

  if (distinctByNumber.size === 0) {
    if (env.GITHUB_OUTPUT) {
      writeOutput(env.GITHUB_OUTPUT, "eligible=false\n");
    }
    return { eligible: false, commit: headCommit };
  }
  if (distinctByNumber.size > 1) {
    throw new Error(`Ambiguous release pull requests for commit ${headCommit}`);
  }

  const [releasePr] = distinctByNumber.values();
  const { version, notes } = verifyWorkspaceVersion(read, { requireChangelog: true });
  const uniffiVersion = readUniffiVersion(read(LOCKFILE));
  const rustToolchain = readRustToolchain(read(RUST_TOOLCHAIN));
  const serviceContract = readServiceContract(read(SERVICE_LOCK));
  const tag = `v${version}`;

  if (env.GITHUB_OUTPUT) {
    writeOutput(
      env.GITHUB_OUTPUT,
      [
        "eligible=true",
        `commit=${headCommit}`,
        `version=${version}`,
        `tag=${tag}`,
        `pr_number=${releasePr.number}`,
      ].join("\n") + "\n",
    );
  }

  return {
    eligible: true,
    commit: headCommit,
    version,
    tag,
    prNumber: releasePr.number,
    notes,
    rustToolchain,
    uniffiVersion,
    serviceContract,
  };
}

function defaultListCommitPulls(repository, commit) {
  const raw = execFileSync(
    "gh",
    ["api", `repos/${repository}/commits/${commit}/pulls`, "--paginate", "--slurp"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const pages = JSON.parse(raw);
  return Array.isArray(pages) ? pages.flat() : [];
}

function defaultReadFromRoot(rootDir) {
  return (relPath) => {
    try {
      return readFileSync(join(rootDir, relPath), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: DEFAULT_ROOT,
      encoding: "utf8",
    }).trim();
    const result = checkReleaseEligibility({
      env: process.env,
      commit,
      listCommitPulls: defaultListCommitPulls,
      read: defaultReadFromRoot(DEFAULT_ROOT),
    });
    if (result.eligible) {
      console.log(
        `Authorized release ${result.tag} at ${result.commit} from PR #${result.prNumber}.`,
      );
    } else {
      console.log(`Commit ${result.commit} is not an authorized Release Proposal merge.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
