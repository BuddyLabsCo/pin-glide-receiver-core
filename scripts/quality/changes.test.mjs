import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyPaths,
  detectChanges,
  formatClassification,
  parseCliArgs,
  parseNulPaths,
} from "./changes.mjs";

const ZERO_SHA = "0000000000000000000000000000000000000000";
const CHANGES_SCRIPT_PATH = fileURLToPath(new URL("./changes.mjs", import.meta.url));

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeRel(root, relPath, content) {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

test("parseNulPaths and classifyPaths handle spaces, quotes, special filenames, and all category boundaries", () => {
  const raw = [
    'scripts/contracts/spec with spaces "v1".json',
    "crates/receiver core/Cargo.toml",
    "docs/notes\twith\tspecial chars.md",
    "",
  ].join("\0");

  const paths = parseNulPaths(raw);
  assert.deepEqual(paths, [
    'scripts/contracts/spec with spaces "v1".json',
    "crates/receiver core/Cargo.toml",
    "docs/notes\twith\tspecial chars.md",
  ]);

  assert.deepEqual(classifyPaths(paths), {
    contracts: true,
    advisories: true,
    release: false,
  });

  assert.deepEqual(classifyPaths(["README.md", "crates/receiver-core/src/lib.rs"]), {
    contracts: false,
    advisories: false,
    release: false,
  });

  assert.deepEqual(classifyPaths(["CHANGELOG.md"]), {
    contracts: false,
    advisories: false,
    release: true,
  });

  assert.deepEqual(classifyPaths(["scripts/release/release-publication.mjs"]), {
    contracts: false,
    advisories: false,
    release: true,
  });

  assert.deepEqual(classifyPaths([".github/workflows/auto-release-pr.yml"]), {
    contracts: false,
    advisories: false,
    release: true,
  });

  assert.deepEqual(classifyPaths([".github/workflows/release.yml"]), {
    contracts: false,
    advisories: false,
    release: true,
  });

  assert.deepEqual(classifyPaths(["Cargo.lock"]), {
    contracts: true,
    advisories: true,
    release: true,
  });

  assert.deepEqual(classifyPaths([".github/workflows/ci.yml"]), {
    contracts: true,
    advisories: true,
    release: false,
  });

  assert.deepEqual(classifyPaths(["deny.toml"]), {
    contracts: false,
    advisories: true,
    release: false,
  });

  assert.deepEqual(classifyPaths(["Cargo.toml"]), {
    contracts: false,
    advisories: true,
    release: true,
  });
});

test("detectChanges uses git ls-tree -z on zero-SHA pushes and git diff --no-renames -z otherwise", () => {
  const calls = [];
  const stubRun = (args) => {
    calls.push(args);
    if (args[0] === "ls-tree") {
      return "Cargo.toml\0generated/http-client/src/lib.rs\0";
    }
    return "scripts/quality/check.mjs\0";
  };

  const initial = detectChanges({
    baseSha: ZERO_SHA,
    headSha: "1111111111111111111111111111111111111111",
    runGit: stubRun,
  });
  assert.equal(initial.failOpen, false);
  assert.deepEqual(calls[0], [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    "1111111111111111111111111111111111111111",
  ]);
  assert.equal(initial.contracts, true);
  assert.equal(initial.advisories, true);
  assert.equal(initial.release, true);

  const normal = detectChanges({
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "2222222222222222222222222222222222222222",
    runGit: stubRun,
  });
  assert.equal(normal.failOpen, false);
  assert.deepEqual(calls[1], [
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    "1111111111111111111111111111111111111111",
    "2222222222222222222222222222222222222222",
  ]);
  assert.equal(normal.contracts, false);
  assert.equal(normal.advisories, true);
  assert.equal(normal.release, false);
});

test("detectChanges fails open to true for all categories when SHAs are missing or git fails", () => {
  const warnings = [];
  for (const input of [
    { baseSha: "", headSha: "1111111111111111111111111111111111111111" },
    { baseSha: "1111111111111111111111111111111111111111", headSha: "" },
    { baseSha: "1111111111111111111111111111111111111111", headSha: ZERO_SHA },
    {
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      runGit: () => {
        throw new Error("fatal: bad object");
      },
    },
  ]) {
    const result = detectChanges({ ...input, onFallback: (msg) => warnings.push(msg) });
    assert.equal(result.failOpen, true);
    assert.equal(result.contracts, true);
    assert.equal(result.advisories, true);
    assert.equal(result.release, true);
    assert.equal(
      formatClassification(result),
      "contracts=true\nadvisories=true\nrelease=true\n",
    );
  }
  assert.equal(warnings.length, 4);
});

test("parseCliArgs rejects missing or flag-like option values while allowing empty --base/--head for fail-open", () => {
  assert.throws(() => parseCliArgs(["--base", "--head", "abc"]), /Missing value for option --base/);
  assert.throws(() => parseCliArgs(["--head", "--root", "/tmp"]), /Missing value for option --head/);
  assert.throws(() => parseCliArgs(["--root", "--github-output"]), /Missing value for option --root/);
  assert.throws(
    () => parseCliArgs(["--github-output", "-x"]),
    /Missing value for option --github-output/,
  );
  assert.throws(() => parseCliArgs(["--cwd", "/tmp"]), /Unknown option: --cwd/);

  const emptyBase = parseCliArgs(["--base", "", "--head", "1111111111111111111111111111111111111111"]);
  assert.equal(emptyBase.baseSha, "");
  assert.equal(emptyBase.headSha, "1111111111111111111111111111111111111111");
});

test("detectChanges works end-to-end against a real git repository regardless of caller cwd", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-changes-git-"));
  try {
    git(dir, ["init"]);
    writeRel(dir, "README.md", "# test\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "initial"]);
    const firstSha = git(dir, ["rev-parse", "HEAD"]);

    writeRel(dir, 'scripts/contracts/nested dir/file "special".txt', "data\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "add contract file with spaces"]);
    const secondSha = git(dir, ["rev-parse", "HEAD"]);

    const diffResult = detectChanges({ baseSha: firstSha, headSha: secondSha, cwd: dir });
    assert.equal(diffResult.failOpen, false);
    assert.equal(diffResult.contracts, true);
    assert.equal(diffResult.advisories, false);
    assert.equal(diffResult.release, false);

    const zeroPush = detectChanges({ baseSha: ZERO_SHA, headSha: firstSha, cwd: dir });
    assert.equal(zeroPush.failOpen, false);
    assert.equal(zeroPush.contracts, false);
    assert.equal(zeroPush.advisories, false);
    assert.equal(zeroPush.release, false);

    const badSha = detectChanges({
      baseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      headSha: secondSha,
      cwd: dir,
    });
    assert.equal(badSha.failOpen, true);
    assert.equal(badSha.contracts, true);
    assert.equal(badSha.advisories, true);
    assert.equal(badSha.release, true);

    const parsed = parseCliArgs([firstSha, secondSha, "--root", dir]);
    assert.equal(parsed.baseSha, firstSha);
    assert.equal(parsed.headSha, secondSha);
    assert.equal(parsed.cwd, dir);

    const outPath = join(dir, "github-output.txt");
    const cli = spawnSync(
      process.execPath,
      [
        CHANGES_SCRIPT_PATH,
        "--base",
        firstSha,
        "--head",
        secondSha,
        "--root",
        dir,
        "--github-output",
        outPath,
      ],
      { cwd: tmpdir(), encoding: "utf8" },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout, "contracts=true\nadvisories=false\nrelease=false\n");
    assert.equal(readFileSync(outPath, "utf8"), cli.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
