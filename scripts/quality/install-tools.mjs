import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DEFAULT_LOCKFILE = fileURLToPath(new URL("./tools.lock.json", import.meta.url));
export const DEFAULT_BIN_DIR = join(DEFAULT_ROOT, "target", "quality-tools", "bin");

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const NIGHTLY_TOOLCHAIN_PATTERN = /^nightly-\d{4}-\d{2}-\d{2}$/;
const CARGO_DENY_MARKER = ".cargo-deny.installed.json";

export function loadToolsLock(lockfilePath = DEFAULT_LOCKFILE) {
  const raw = readFileSync(lockfilePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${lockfilePath}: ${error.message}`);
  }
  validateToolsLock(parsed, lockfilePath);
  return parsed;
}

export function validateToolsLock(lock, label = DEFAULT_LOCKFILE) {
  const cargoDeny = lock?.cargoDeny;
  if (!cargoDeny || typeof cargoDeny.version !== "string" || !cargoDeny.version.trim()) {
    throw new Error(`Missing cargoDeny.version in ${label}`);
  }
  if (!cargoDeny.targets || typeof cargoDeny.targets !== "object") {
    throw new Error(`Missing cargoDeny.targets in ${label}`);
  }
  for (const requiredTarget of ["linux-x64", "win32-x64", "darwin-arm64"]) {
    const entry = cargoDeny.targets[requiredTarget];
    if (!entry) {
      throw new Error(`Missing cargoDeny.targets.${requiredTarget} in ${label}`);
    }
    if (typeof entry.url !== "string" || !entry.url.startsWith("https://")) {
      throw new Error(`Invalid URL for cargoDeny.targets.${requiredTarget} in ${label}`);
    }
    if (typeof entry.executable !== "string" || !entry.executable.trim()) {
      throw new Error(`Invalid executable for cargoDeny.targets.${requiredTarget} in ${label}`);
    }
    if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256.toLowerCase())) {
      throw new Error(`Invalid SHA-256 digest for cargoDeny.targets.${requiredTarget} in ${label}`);
    }
  }

  const nightly = lock?.rustdocNightly;
  if (
    !nightly ||
    typeof nightly.toolchain !== "string" ||
    !NIGHTLY_TOOLCHAIN_PATTERN.test(nightly.toolchain)
  ) {
    throw new Error(`Expected pinned nightly-YYYY-MM-DD rustdocNightly.toolchain in ${label}`);
  }
  if (typeof nightly.profile !== "string" || !nightly.profile.trim()) {
    throw new Error(`Missing rustdocNightly.profile in ${label}`);
  }
  return lock;
}

export function resolveCargoDenyTarget(
  lock,
  { platform = process.platform, arch = process.arch } = {},
) {
  const key = `${platform}-${arch}`;
  const target = lock?.cargoDeny?.targets?.[key];
  if (!target) {
    const supported = Object.keys(lock?.cargoDeny?.targets ?? {}).sort().join(", ");
    throw new Error(
      `Unsupported host platform/arch "${key}" for cargo-deny (supported: ${supported})`,
    );
  }
  return { key, ...target };
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function verifySha256(buffer, expectedHex, label = "download") {
  const expected = String(expectedHex ?? "").toLowerCase();
  if (!SHA256_PATTERN.test(expected)) {
    throw new Error(`Invalid expected SHA-256 digest for ${label}: ${expectedHex}`);
  }
  const actual = sha256Hex(buffer);
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${args.join(" ")} failed (${result.status}): ${detail}`);
  }
  return result.stdout;
}

async function defaultDownload(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function findExtractedExecutable(rootDir, executableName) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name === executableName) {
        return fullPath;
      }
    }
  }
  return null;
}

function isCargoDenyAlreadyInstalled(binDir, target, version) {
  const exePath = join(binDir, target.executable);
  const markerPath = join(binDir, CARGO_DENY_MARKER);
  if (!existsSync(exePath) || !existsSync(markerPath)) {
    return false;
  }
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    return (
      marker.version === version &&
      marker.target === target.key &&
      marker.sha256 === target.sha256.toLowerCase()
    );
  } catch {
    return false;
  }
}

export function appendGithubPath(githubPathFile, directory) {
  if (!githubPathFile) return false;
  const resolvedDir = resolve(directory);
  if (existsSync(githubPathFile)) {
    const existing = readFileSync(githubPathFile, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim());
    if (existing.includes(resolvedDir)) {
      return false;
    }
  }
  appendFileSync(githubPathFile, `${resolvedDir}\n`);
  return true;
}

export async function installCargoDeny({
  lock = loadToolsLock(),
  platform = process.platform,
  arch = process.arch,
  binDir = process.env.QUALITY_TOOLS_BIN_DIR
    ? resolve(process.env.QUALITY_TOOLS_BIN_DIR)
    : DEFAULT_BIN_DIR,
  githubPath = process.env.GITHUB_PATH || null,
  download = defaultDownload,
  run = defaultRun,
  tmpBase = tmpdir(),
} = {}) {
  validateToolsLock(lock);
  const target = resolveCargoDenyTarget(lock, { platform, arch });
  const version = lock.cargoDeny.version;
  const resolvedBinDir = resolve(binDir);
  const executablePath = join(resolvedBinDir, target.executable);

  if (isCargoDenyAlreadyInstalled(resolvedBinDir, target, version)) {
    appendGithubPath(githubPath, resolvedBinDir);
    return {
      installed: false,
      reused: true,
      target: target.key,
      version,
      binDir: resolvedBinDir,
      executablePath,
    };
  }

  const archiveBytes = await download(target.url);
  verifySha256(archiveBytes, target.sha256, target.asset || target.url);

  const stageDir = mkdtempSync(join(tmpBase, "quality-cargo-deny-"));
  try {
    const archivePath = join(stageDir, target.asset || "cargo-deny.tar.gz");
    const extractDir = join(stageDir, "extract");
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBytes);

    run("tar", ["-xzf", archivePath, "-C", extractDir]);

    const extracted = findExtractedExecutable(extractDir, target.executable);
    if (!extracted) {
      throw new Error(
        `Extracted archive ${target.asset} did not contain executable "${target.executable}"`,
      );
    }

    mkdirSync(resolvedBinDir, { recursive: true });
    copyFileSync(extracted, executablePath);
    if (platform !== "win32") {
      chmodSync(executablePath, 0o755);
    }
    writeFileSync(
      join(resolvedBinDir, CARGO_DENY_MARKER),
      `${JSON.stringify(
        {
          version,
          target: target.key,
          asset: target.asset,
          sha256: target.sha256.toLowerCase(),
        },
        null,
        2,
      )}\n`,
    );
    appendGithubPath(githubPath, resolvedBinDir);
    return {
      installed: true,
      reused: false,
      target: target.key,
      version,
      binDir: resolvedBinDir,
      executablePath,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function isToolchainInstalled(toolchainListOutput, toolchain) {
  const prefix = `${toolchain}-`;
  return toolchainListOutput
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0])
    .some((entry) => entry === toolchain || entry.startsWith(prefix));
}

export function installNightlyToolchain({
  lock = loadToolsLock(),
  run = defaultRun,
} = {}) {
  validateToolsLock(lock);
  const { toolchain, profile } = lock.rustdocNightly;
  const existing = run("rustup", ["toolchain", "list"]);
  if (isToolchainInstalled(existing, toolchain)) {
    return { installed: false, reused: true, toolchain, profile };
  }
  run("rustup", ["toolchain", "install", toolchain, "--profile", profile, "--no-self-update"]);
  return { installed: true, reused: false, toolchain, profile };
}

export async function installTools({
  tools = ["cargo-deny", "nightly"],
  lock = loadToolsLock(),
  platform = process.platform,
  arch = process.arch,
  binDir = process.env.QUALITY_TOOLS_BIN_DIR
    ? resolve(process.env.QUALITY_TOOLS_BIN_DIR)
    : DEFAULT_BIN_DIR,
  githubPath = process.env.GITHUB_PATH || null,
  download = defaultDownload,
  run = defaultRun,
  tmpBase = tmpdir(),
} = {}) {
  const normalized = new Set();
  for (const tool of tools) {
    if (tool === "all") {
      normalized.add("cargo-deny");
      normalized.add("nightly");
    } else if (tool === "cargo-deny") {
      normalized.add("cargo-deny");
    } else if (tool === "nightly" || tool === "rustdoc-nightly" || tool === "parity") {
      normalized.add("nightly");
    } else {
      throw new Error(`Unknown tool "${tool}" (expected: all, cargo-deny, nightly)`);
    }
  }

  const results = {};
  if (normalized.has("cargo-deny")) {
    results.cargoDeny = await installCargoDeny({
      lock,
      platform,
      arch,
      binDir,
      githubPath,
      download,
      run,
      tmpBase,
    });
  }
  if (normalized.has("nightly")) {
    results.nightly = installNightlyToolchain({ lock, run });
  }
  return results;
}

export function parseCliArgs(argv) {
  const parsed = {
    tools: [],
    lockfilePath: DEFAULT_LOCKFILE,
    binDir: process.env.QUALITY_TOOLS_BIN_DIR
      ? resolve(process.env.QUALITY_TOOLS_BIN_DIR)
      : DEFAULT_BIN_DIR,
    githubPath: process.env.GITHUB_PATH || null,
    platform: process.platform,
    arch: process.arch,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--lockfile") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --lockfile");
      parsed.lockfilePath = resolve(value);
      index += 1;
    } else if (arg === "--bin-dir") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --bin-dir");
      parsed.binDir = resolve(value);
      index += 1;
    } else if (arg === "--github-path") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --github-path");
      parsed.githubPath = value;
      index += 1;
    } else if (arg === "--platform") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --platform");
      parsed.platform = value;
      index += 1;
    } else if (arg === "--arch") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --arch");
      parsed.arch = value;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      parsed.tools.push(arg);
    }
  }
  if (parsed.tools.length === 0) {
    parsed.tools = ["all"];
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const lock = loadToolsLock(args.lockfilePath);
    const results = await installTools({
      tools: args.tools,
      lock,
      platform: args.platform,
      arch: args.arch,
      binDir: args.binDir,
      githubPath: args.githubPath,
    });
    if (results.cargoDeny) {
      const state = results.cargoDeny.reused ? "reused" : "installed";
      console.log(
        `cargo-deny ${results.cargoDeny.version} (${results.cargoDeny.target}) ${state} at ${results.cargoDeny.executablePath}`,
      );
    }
    if (results.nightly) {
      const state = results.nightly.reused ? "reused" : "installed";
      console.log(`Rust toolchain ${results.nightly.toolchain} (${results.nightly.profile}) ${state}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
