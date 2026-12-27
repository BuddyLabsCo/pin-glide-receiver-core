import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  CHANGELOG,
  LOCKFILE,
  ROOT_MANIFEST,
  WORKSPACE_RELEASE_CRATES,
  compareVersions,
  isStableVersion,
  patchAfter,
  renderChangelog,
  requireCommitSha,
  requireVersion,
  updateLockVersions,
  updateWorkspaceVersion,
  verifyWorkspaceCrateInheritance,
  verifyWorkspaceVersion,
  workspacePackageSection,
} from "./release-metadata.mjs";

const RELEASE_PATHS = new Set([ROOT_MANIFEST, LOCKFILE, CHANGELOG]);
const RELEASE_BRANCH = "auto-release";
const RELEASE_REF = `refs/heads/${RELEASE_BRANCH}`;
const MAIN_REF = "refs/heads/main";
const TRACKING_REF = `refs/remotes/origin/${RELEASE_BRANCH}`;

function releasePulls(gh, state) {
  return JSON.parse(
    gh([
      "pr",
      "list",
      "--base",
      "main",
      "--head",
      RELEASE_BRANCH,
      "--state",
      state,
      "--limit",
      "100",
      "--json",
      "number,mergeCommit,isCrossRepository",
    ]),
  ).filter((pr) => !pr.isCrossRepository);
}

function releaseState(gh) {
  const merged = new Set(
    releasePulls(gh, "merged")
      .map((pr) => pr.mergeCommit?.oid)
      .filter(Boolean),
  );
  const open = releasePulls(gh, "open");
  if (open.length > 1) throw new Error("Expected at most one open Release PR");
  return { merged, open };
}

function verifyReleaseState(git, gh, head, branch, state) {
  const current = releaseState(gh);
  const refs = new Map(
    git("ls-remote", "origin", MAIN_REF, RELEASE_REF)
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [oid, ref] = line.split("\t");
        return [ref, oid];
      }),
  );
  if (
    refs.get(MAIN_REF) !== head ||
    (refs.get(RELEASE_REF) ?? "") !== branch ||
    current.open[0]?.number !== state.open[0]?.number ||
    current.merged.size !== state.merged.size ||
    [...current.merged].some((sha) => !state.merged.has(sha))
  ) {
    throw new Error("Release state changed during preparation; rerun this workflow from current main");
  }
}

export function selectVersion(latest, current) {
  requireVersion(current);
  if (latest !== undefined && latest !== null) requireVersion(latest);
  const minimum = latest ? patchAfter(latest) : "0.1.0";
  return compareVersions(current, minimum) < 0 ? minimum : current;
}

function releaseBaseline(git, merged, head) {
  const tags = git("tag", "--list", "v*")
    .split("\n")
    .filter(Boolean)
    .map((tag) => tag.slice(1))
    .filter((version) => isStableVersion(version))
    .sort(compareVersions);
  const latest = tags.at(-1);
  const base = latest ? `v${latest}` : null;
  const commit = base ? git("rev-parse", `${base}^{commit}`) : null;
  if (commit && git("merge-base", commit, head) !== commit) {
    throw new Error("Latest stable release is not an ancestor of main");
  }
  const pending = git("log", "--first-parent", "--format=%H", base ? `${base}..HEAD` : "HEAD")
    .split("\n")
    .filter(Boolean)
    .find((sha) => merged.has(sha));
  if (!pending) return { base, commit, version: latest };
  const version = workspacePackageSection(git("show", `${pending}:${ROOT_MANIFEST}`)).version;
  if (latest && compareVersions(version, latest) <= 0) {
    throw new Error("Authorized release version must exceed the latest stable tag");
  }
  return { base: pending, commit: pending, version };
}

export function checkVersion(read, options = {}) {
  return verifyWorkspaceVersion(read, options);
}

function pushEvent(git, before, after) {
  try {
    requireCommitSha(before, "PUSH_BEFORE");
    requireCommitSha(after, "PUSH_AFTER");
  } catch {
    throw new Error("PUSH_BEFORE and PUSH_AFTER must be the push event SHAs");
  }
  if (git("branch", "--show-current") !== "main" || git("status", "--porcelain")) {
    throw new Error("Release proposals require a clean main checkout");
  }
  const head = git("rev-parse", "HEAD");
  if (git("merge-base", after, head) !== after) {
    throw new Error("Push event is not an ancestor of the current main checkout");
  }
  const paths = (/^0+$/.test(before)
    ? git("ls-tree", "-r", "--name-only", "-z", after)
    : git("diff", "--no-renames", "--name-only", "-z", before, after)
  )
    .split("\0")
    .filter(Boolean);
  return { head, paths };
}

export function updateProposal({ before, after, git, gh, read, write }) {
  const { head, paths } = pushEvent(git, before, after);
  const state = releaseState(gh);
  const { merged, open } = state;
  const baseline = releaseBaseline(git, merged, head);
  const alreadyAuthorized = Boolean(
    baseline.commit && git("merge-base", after, baseline.commit) === after,
  );
  const eligible =
    !alreadyAuthorized &&
    paths.some((path) => !path.startsWith(".github/")) &&
    !(paths.every((path) => RELEASE_PATHS.has(path)) && merged.has(after));

  if (!eligible && !open.length) {
    console.log("No release-eligible changes; skipping release preparation.");
    return { action: "skipped" };
  }

  for (const { name, manifest } of WORKSPACE_RELEASE_CRATES) {
    verifyWorkspaceCrateInheritance(read(manifest), name, manifest);
  }

  const { base } = baseline;
  const current = workspacePackageSection(read(ROOT_MANIFEST)).version;
  const history = read(CHANGELOG);
  let version = selectVersion(baseline.version, current);
  const previousHead = git("for-each-ref", "--format=%(objectname)", TRACKING_REF);
  if (open.length) {
    if (!previousHead) throw new Error("Open Release PR has no checked-out branch reference");
    const proposed = workspacePackageSection(git("show", `${previousHead}:${ROOT_MANIFEST}`)).version;
    if (compareVersions(proposed, version) > 0) version = proposed;
  }
  requireVersion(version);

  const entries = git("log", "--no-merges", "--pretty=format:%s", base ? `${base}..HEAD` : "HEAD")
    .split("\n")
    .filter(Boolean);
  if (!entries.length) throw new Error("No commits to include in the release notes");

  const title = `chore: propose release v${version}`;
  const body = [
    `## Proposed release ${version}`,
    "",
    `Changelog base: ${base ?? "the repository root"}.`,
    "",
    "### Changelog",
    "",
    ...entries.map((entry) => `- ${entry}`),
    "",
    "---",
    "",
    "This pull request is refreshed on pushes to `main`. Only release-eligible pushes update the branch.",
    `Merging it authorizes immutable release publication for \`pin-glide-receiver-core\` and tag \`v${version}\`.`,
    "Review the version, changelog, and multi-platform CI checks before merging manually.",
  ].join("\n");

  let proposalHead = previousHead;
  if (eligible) {
    const manifestText = updateWorkspaceVersion(read(ROOT_MANIFEST), version);
    const lockText = updateLockVersions(read(LOCKFILE), version);
    write(ROOT_MANIFEST, manifestText);
    write(LOCKFILE, lockText);
    write(CHANGELOG, renderChangelog(history, version, entries));
    git("add", "--", ROOT_MANIFEST, LOCKFILE, CHANGELOG);
    if (!git("diff", "--cached", "--name-only")) {
      throw new Error("No release proposal changes to commit");
    }
    git(
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "commit",
      "-m",
      title,
    );
    verifyReleaseState(git, gh, head, previousHead, state);
    git("push", `--force-with-lease=${RELEASE_REF}:${previousHead}`, "origin", `HEAD:${RELEASE_REF}`);
    proposalHead = git("rev-parse", "HEAD");
  }

  verifyReleaseState(git, gh, head, proposalHead, state);
  gh(
    open.length
      ? ["pr", "edit", String(open[0].number), "--title", title, "--body-file", "-"]
      : ["pr", "create", "--base", "main", "--head", RELEASE_BRANCH, "--title", title, "--body-file", "-"],
    body,
  );
  return {
    action: eligible ? (open.length ? "updated" : "created") : "refreshed-pr",
    version,
    title,
  };
}

function run(command, args, input) {
  const result = spawnSync(command, args, { encoding: "utf8", input, timeout: 300_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function defaultRead(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const command = process.argv[2];
    const flags = new Set(process.argv.slice(3));
    if (command === "check-version" || command === "check-release-metadata") {
      const requireChangelog =
        command === "check-release-metadata" || flags.has("--require-changelog");
      const { version } = checkVersion(defaultRead, { requireChangelog });
      console.log(
        requireChangelog
          ? `Release metadata verified for version ${version}.`
          : `Workspace version verified: ${version}.`,
      );
    } else if (!command) {
      updateProposal({
        before: process.env.PUSH_BEFORE,
        after: process.env.PUSH_AFTER,
        git: (...args) => run("git", args),
        gh: (args, body) => run("gh", args, body),
        read: defaultRead,
        write: writeFileSync,
      });
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
