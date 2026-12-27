import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  CHANGELOG,
  DEFAULT_ROOT,
  LOCKFILE,
  ROOT_MANIFEST,
  WORKSPACE_RELEASE_CRATES,
  compareVersions,
  defaultReadFromRoot,
  defaultWriteFromRoot,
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
  if (open.length > 1) throw new Error("Expected at most one open Release Proposal");
  return { merged, open };
}

function remoteRefsMap(git, ...refs) {
  return new Map(
    git("ls-remote", "origin", ...refs)
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [oid, ref] = line.split("\t");
        return [ref, oid];
      }),
  );
}

function verifyReleaseState(git, gh, head, branch, state) {
  const current = releaseState(gh);
  const refs = remoteRefsMap(git, MAIN_REF, RELEASE_REF);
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

  if (!eligible) {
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
  let previousHead = git("for-each-ref", "--format=%(objectname)", TRACKING_REF);
  if (open.length) {
    if (!previousHead) {
      throw new Error("Open Release Proposal has no checked-out branch reference");
    }
    const proposed = workspacePackageSection(git("show", `${previousHead}:${ROOT_MANIFEST}`)).version;
    if (compareVersions(proposed, version) > 0) version = proposed;
  } else if (!previousHead) {
    // Establish baseline lease from remote when a stale auto-release branch exists without a local tracking ref.
    previousHead = remoteRefsMap(git, RELEASE_REF).get(RELEASE_REF) ?? "";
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
  const proposalHead = git("rev-parse", "HEAD");

  verifyReleaseState(git, gh, head, proposalHead, state);
  gh(
    open.length
      ? ["pr", "edit", String(open[0].number), "--title", title, "--body-file", "-"]
      : ["pr", "create", "--base", "main", "--head", RELEASE_BRANCH, "--title", title, "--body-file", "-"],
    body,
  );
  return {
    action: open.length ? "updated" : "created",
    version,
    title,
  };
}

function run(command, args, input) {
  const result = spawnSync(command, args, {
    cwd: DEFAULT_ROOT,
    encoding: "utf8",
    input,
    timeout: 300_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) {
    return { command: "update", requireChangelog: false };
  }
  if (command === "check-version") {
    let requireChangelog = false;
    for (const arg of rest) {
      if (arg === "--require-changelog") requireChangelog = true;
      else throw new Error(`Unknown option for check-version: ${arg}`);
    }
    return { command: "check-version", requireChangelog };
  }
  if (command === "check-release-metadata") {
    if (rest.length > 0) {
      throw new Error(`Unknown option for check-release-metadata: ${rest[0]}`);
    }
    return { command: "check-version", requireChangelog: true };
  }
  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { command, requireChangelog } = parseCliArgs(process.argv.slice(2));
    const read = defaultReadFromRoot(DEFAULT_ROOT);
    const write = defaultWriteFromRoot(DEFAULT_ROOT);
    if (command === "check-version") {
      const { version } = checkVersion(read, { requireChangelog });
      console.log(
        requireChangelog
          ? `Release metadata verified for version ${version}.`
          : `Workspace version verified: ${version}.`,
      );
    } else {
      updateProposal({
        before: process.env.PUSH_BEFORE,
        after: process.env.PUSH_AFTER,
        git: (...args) => run("git", args),
        gh: (args, body) => run("gh", args, body),
        read,
        write,
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
