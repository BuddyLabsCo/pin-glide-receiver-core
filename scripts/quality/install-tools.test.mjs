import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  installCargoDeny,
  installNightlyToolchain,
  installTools,
  loadToolsLock,
  parseCliArgs,
  resolveCargoDenyTarget,
  sha256Hex,
  validateToolsLock,
  verifySha256,
} from "./install-tools.mjs";

function makeArchiveFixture(rootDir, innerFolder, executableName, payload = "#!/bin/sh\necho ok\n") {
  const srcDir = join(rootDir, "pkg-src", innerFolder);
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, executableName), payload);
  const tarPath = join(rootDir, `${innerFolder}.tar.gz`);
  const result = spawnSync("tar", ["-czf", tarPath, "-C", join(rootDir, "pkg-src"), innerFolder], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(tarPath);
}

function makeLockWithHash(sha256) {
  return {
    cargoDeny: {
      version: "0.22.3",
      repository: "EmbarkStudios/cargo-deny",
      tag: "0.22.3",
      targets: {
        "linux-x64": {
          platform: "linux",
          arch: "x64",
          triple: "x86_64-unknown-linux-musl",
          asset: "cargo-deny-0.22.3-x86_64-unknown-linux-musl.tar.gz",
          url: "https://example.invalid/linux.tar.gz",
          executable: "cargo-deny",
          sha256,
        },
        "win32-x64": {
          platform: "win32",
          arch: "x64",
          triple: "x86_64-pc-windows-msvc",
          asset: "cargo-deny-0.22.3-x86_64-pc-windows-msvc.tar.gz",
          url: "https://example.invalid/win.tar.gz",
          executable: "cargo-deny.exe",
          sha256,
        },
        "darwin-arm64": {
          platform: "darwin",
          arch: "arm64",
          triple: "aarch64-apple-darwin",
          asset: "cargo-deny-0.22.3-aarch64-apple-darwin.tar.gz",
          url: "https://example.invalid/macos.tar.gz",
          executable: "cargo-deny",
          sha256,
        },
      },
    },
    rustdocNightly: {
      toolchain: "nightly-2026-12-27",
      date: "2026-12-27",
      profile: "minimal",
    },
  };
}

test("repository tools.lock.json pins Linux, Windows, and macOS cargo-deny targets and nightly toolchain", () => {
  const lock = loadToolsLock();
  validateToolsLock(lock);

  const linux = resolveCargoDenyTarget(lock, { platform: "linux", arch: "x64" });
  assert.equal(linux.executable, "cargo-deny");
  assert.match(linux.triple, /linux-musl/);

  const win = resolveCargoDenyTarget(lock, { platform: "win32", arch: "x64" });
  assert.equal(win.executable, "cargo-deny.exe");
  assert.match(win.triple, /windows-msvc/);

  const mac = resolveCargoDenyTarget(lock, { platform: "darwin", arch: "arm64" });
  assert.equal(mac.executable, "cargo-deny");
  assert.match(mac.triple, /aarch64-apple-darwin/);

  assert.throws(
    () => resolveCargoDenyTarget(lock, { platform: "freebsd", arch: "x64" }),
    /Unsupported host platform\/arch "freebsd-x64"/,
  );
  assert.throws(
    () => resolveCargoDenyTarget(lock, { platform: "darwin", arch: "x64" }),
    /Unsupported host platform\/arch "darwin-x64"/,
  );
});

test("validateToolsLock rejects missing targets, insecure URLs, path-traversal assets, bad digests, and unpinned nightly dates", () => {
  const validHash = "a".repeat(64);

  const missingTag = makeLockWithHash(validHash);
  delete missingTag.cargoDeny.tag;
  assert.throws(() => validateToolsLock(missingTag), /Missing cargoDeny\.tag/);

  const missingTarget = makeLockWithHash(validHash);
  delete missingTarget.cargoDeny.targets["darwin-arm64"];
  assert.throws(() => validateToolsLock(missingTarget), /Missing cargoDeny\.targets\.darwin-arm64/);

  const httpUrl = makeLockWithHash(validHash);
  httpUrl.cargoDeny.targets["linux-x64"].url = "http://insecure.invalid/linux.tar.gz";
  assert.throws(() => validateToolsLock(httpUrl), /Invalid URL for cargoDeny\.targets\.linux-x64/);

  const traversalAsset = makeLockWithHash(validHash);
  traversalAsset.cargoDeny.targets["linux-x64"].asset = "../escape.tar.gz";
  assert.throws(
    () => validateToolsLock(traversalAsset),
    /Invalid asset filename for cargoDeny\.targets\.linux-x64/,
  );

  const badExecutable = makeLockWithHash(validHash);
  badExecutable.cargoDeny.targets["win32-x64"].executable = "bin/cargo-deny.exe";
  assert.throws(
    () => validateToolsLock(badExecutable),
    /Invalid executable for cargoDeny\.targets\.win32-x64/,
  );

  const badDigest = makeLockWithHash(validHash);
  badDigest.cargoDeny.targets["linux-x64"].sha256 = "not-hex";
  assert.throws(
    () => validateToolsLock(badDigest),
    /Invalid SHA-256 digest for cargoDeny\.targets\.linux-x64/,
  );

  const floatingNightly = makeLockWithHash(validHash);
  floatingNightly.rustdocNightly.toolchain = "nightly";
  assert.throws(() => validateToolsLock(floatingNightly), /Expected pinned nightly-YYYY-MM-DD/);

  const missingDate = makeLockWithHash(validHash);
  delete missingDate.rustdocNightly.date;
  assert.throws(() => validateToolsLock(missingDate), /Expected YYYY-MM-DD rustdocNightly\.date/);

  const mismatchedDate = makeLockWithHash(validHash);
  mismatchedDate.rustdocNightly.date = "2026-01-01";
  assert.throws(() => validateToolsLock(mismatchedDate), /does not match rustdocNightly\.toolchain/);
});

test("installCargoDeny verifies SHA-256, extracts binary, updates GITHUB_PATH, and reuses cached installs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-install-ok-"));
  try {
    const archiveBytes = makeArchiveFixture(
      dir,
      "cargo-deny-0.22.3-x86_64-unknown-linux-musl",
      "cargo-deny",
    );
    const digest = sha256Hex(archiveBytes);
    const lock = makeLockWithHash(digest);
    const binDir = join(dir, "bin");
    const githubPath = join(dir, "GITHUB_PATH");

    let downloads = 0;
    const first = await installCargoDeny({
      lock,
      platform: "linux",
      arch: "x64",
      binDir,
      githubPath,
      download: async (url) => {
        downloads += 1;
        assert.equal(url, "https://example.invalid/linux.tar.gz");
        return archiveBytes;
      },
    });
    assert.equal(first.installed, true);
    assert.equal(first.reused, false);
    assert.equal(downloads, 1);
    assert.equal(existsSync(join(binDir, "cargo-deny")), true);
    assert.equal(readFileSync(githubPath, "utf8"), `${binDir}\n`);

    const second = await installCargoDeny({
      lock,
      platform: "linux",
      arch: "x64",
      binDir,
      githubPath,
      download: async () => {
        downloads += 1;
        throw new Error("should not download again");
      },
    });
    assert.equal(second.installed, false);
    assert.equal(second.reused, true);
    assert.equal(downloads, 1);
    assert.equal(readFileSync(githubPath, "utf8"), `${binDir}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installCargoDeny selects Windows .exe target cleanly when platform is win32", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-install-win-"));
  try {
    const archiveBytes = makeArchiveFixture(
      dir,
      "cargo-deny-0.22.3-x86_64-pc-windows-msvc",
      "cargo-deny.exe",
      "MZ-stub",
    );
    const lock = makeLockWithHash(sha256Hex(archiveBytes));
    const binDir = join(dir, "win-bin");

    const res = await installCargoDeny({
      lock,
      platform: "win32",
      arch: "x64",
      binDir,
      githubPath: null,
      download: async (url) => {
        assert.equal(url, "https://example.invalid/win.tar.gz");
        return archiveBytes;
      },
    });
    assert.equal(res.target, "win32-x64");
    assert.equal(existsSync(join(binDir, "cargo-deny.exe")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installCargoDeny rejects SHA-256 mismatch before invoking tar or writing output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-install-bad-sha-"));
  try {
    const archiveBytes = makeArchiveFixture(dir, "cargo-deny-pkg", "cargo-deny");
    const wrongHash = "0".repeat(64);
    const lock = makeLockWithHash(wrongHash);
    const binDir = join(dir, "bin");
    let tarInvoked = false;

    await assert.rejects(
      () =>
        installCargoDeny({
          lock,
          platform: "linux",
          arch: "x64",
          binDir,
          githubPath: null,
          download: async () => archiveBytes,
          run: () => {
            tarInvoked = true;
            return "";
          },
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(tarInvoked, false);
    assert.equal(existsSync(binDir), false);
    assert.throws(() => verifySha256(Buffer.from("abc"), "not-a-sha"), /Invalid expected SHA-256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installNightlyToolchain installs pinned minimal nightly on demand and reuses existing install", () => {
  const lock = makeLockWithHash("a".repeat(64));

  const installCalls = [];
  const installed = installNightlyToolchain({
    lock,
    run: (cmd, args) => {
      installCalls.push([cmd, args]);
      if (args[1] === "list") {
        return "1.99.1-x86_64-unknown-linux-gnu (default)\n";
      }
      return "";
    },
  });
  assert.equal(installed.installed, true);
  assert.equal(installed.reused, false);
  assert.deepEqual(installCalls[1], [
    "rustup",
    ["toolchain", "install", "nightly-2026-12-27", "--profile", "minimal", "--no-self-update"],
  ]);

  const reuseCalls = [];
  const reused = installNightlyToolchain({
    lock,
    run: (cmd, args) => {
      reuseCalls.push([cmd, args]);
      return "1.99.1-x86_64-unknown-linux-gnu (default)\nnightly-2026-12-27-x86_64-unknown-linux-gnu\n";
    },
  });
  assert.equal(reused.installed, false);
  assert.equal(reused.reused, true);
  assert.equal(reuseCalls.length, 1);
});

test("installTools and parseCliArgs reject unknown tools and options", async () => {
  const lock = makeLockWithHash("a".repeat(64));
  await assert.rejects(() => installTools({ tools: ["slint-lsp"], lock }), /Unknown tool/);
  await assert.rejects(() => installTools({ tools: ["parity"], lock }), /Unknown tool/);
  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["--bin-dir"]), /Missing value for option --bin-dir/);

  const parsed = parseCliArgs(["nightly", "--platform", "darwin", "--arch", "arm64"]);
  assert.deepEqual(parsed.tools, ["nightly"]);
  assert.equal(parsed.platform, "darwin");
  assert.equal(parsed.arch, "arm64");

  const dir = mkdtempSync(join(tmpdir(), "quality-install-empty-"));
  try {
    const emptyArchive = makeArchiveFixture(dir, "empty-pkg", "not-cargo-deny");
    const badLock = makeLockWithHash(sha256Hex(emptyArchive));
    await assert.rejects(
      () =>
        installCargoDeny({
          lock: badLock,
          platform: "linux",
          arch: "x64",
          binDir: join(dir, "out"),
          githubPath: null,
          download: async () => emptyArchive,
        }),
      /did not contain executable "cargo-deny"/,
    );
    assert.equal(readdirSync(dir).includes("out"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
