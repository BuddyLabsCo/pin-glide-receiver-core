import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_ROOT,
  ROOT_MANIFEST,
  requireOptionValue,
  requireVersion,
  workspacePackageSection,
} from "./release-metadata.mjs";

export const CONTRACTED_FILES = [
  "Cargo.toml",
  "Cargo.lock",
  "scripts/contracts/service.lock.json",
  "scripts/ffi/build-apple.mjs",
];

export const CONTRACTED_DIRECTORIES = [
  "crates/receiver-core",
  "crates/receiver-core-ffi",
  "generated/http-client",
  "generated/wss-models",
];

export const REQUIRED_STABLE_FILES = [
  "crates/receiver-core/src/service/origin.rs",
  "crates/receiver-core/tests/fixtures/service/ca.pem",
];

export const REQUIRED_STABLE_DIRECTORIES = ["crates/receiver-core/tests/support"];

const FORBIDDEN_SEGMENTS = new Set(["vendor", ".git", "target", "node_modules"]);

function compareByteOrder(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function normalizePosix(relPath) {
  return relPath.split("\\").join("/");
}

function stripSingleLeadingDotSlash(relPath) {
  return relPath.startsWith("./") ? relPath.slice(2) : relPath;
}

function assertSafeRelativePath(relPath) {
  if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\")) {
    throw new Error(`Archive path must be relative: ${relPath}`);
  }
  const normalized = normalizePosix(relPath);
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Unsafe archive path segment in: ${relPath}`);
  }
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new Error(`Forbidden path "${relPath}" cannot enter Core Source Bundle`);
    }
  }
  return normalized;
}

function collectDirectoryFiles(rootDir, relDir) {
  const fullDir = join(rootDir, relDir);
  if (!existsSync(fullDir)) {
    throw new Error(`Missing contracted directory: ${relDir}`);
  }
  const stat = lstatSync(fullDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Contracted path must be a regular directory: ${relDir}`);
  }
  const collected = [];
  const stack = [fullDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const relPath = assertSafeRelativePath(relative(rootDir, fullPath));
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlinks are forbidden in Core Source Bundle: ${relPath}`);
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        collected.push(relPath);
      } else {
        throw new Error(`Unsupported filesystem entry in Core Source Bundle: ${relPath}`);
      }
    }
  }
  if (collected.length === 0) {
    throw new Error(`Contracted directory is empty: ${relDir}`);
  }
  return collected;
}

export function sourceBundleFilename(version) {
  requireVersion(version);
  return `receiver-core-source-v${version}.tar.gz`;
}

export function collectContractedFiles(rootDir = DEFAULT_ROOT) {
  const files = new Set();

  for (const relFile of CONTRACTED_FILES) {
    const safe = assertSafeRelativePath(relFile);
    const fullPath = join(rootDir, safe);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing contracted file: ${safe}`);
    }
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Contracted file must be a regular file: ${safe}`);
    }
    files.add(safe);
  }

  for (const relDir of CONTRACTED_DIRECTORIES) {
    assertSafeRelativePath(relDir);
    for (const relFile of collectDirectoryFiles(rootDir, relDir)) {
      files.add(relFile);
    }
  }

  for (const stableFile of REQUIRED_STABLE_FILES) {
    if (!files.has(stableFile)) {
      throw new Error(`Missing required Rust-Host stable file: ${stableFile}`);
    }
  }

  for (const stableDir of REQUIRED_STABLE_DIRECTORIES) {
    const prefix = `${stableDir}/`;
    if (![...files].some((file) => file.startsWith(prefix))) {
      throw new Error(`Missing required Rust-Host stable directory contents: ${stableDir}/`);
    }
  }

  return [...files].sort(compareByteOrder);
}

export function validateBundleEntries(entries) {
  const validated = entries.map((entry) =>
    assertSafeRelativePath(stripSingleLeadingDotSlash(entry)),
  );
  const entrySet = new Set(validated);
  if (entrySet.size !== validated.length) {
    throw new Error("Core Source Bundle contains duplicate entries");
  }

  for (const requiredFile of [...CONTRACTED_FILES, ...REQUIRED_STABLE_FILES]) {
    if (!entrySet.has(requiredFile)) {
      throw new Error(`Core Source Bundle is missing required file: ${requiredFile}`);
    }
  }

  for (const requiredDir of [...CONTRACTED_DIRECTORIES, ...REQUIRED_STABLE_DIRECTORIES]) {
    const prefix = `${requiredDir}/`;
    if (!validated.some((entry) => entry.startsWith(prefix))) {
      throw new Error(`Core Source Bundle is missing required directory contents: ${requiredDir}/`);
    }
  }

  for (const entry of validated) {
    const allowed =
      CONTRACTED_FILES.includes(entry) ||
      CONTRACTED_DIRECTORIES.some((dir) => entry.startsWith(`${dir}/`));
    if (!allowed) {
      throw new Error(`Unexpected uncontracted file in Core Source Bundle: ${entry}`);
    }
  }

  return validated;
}

export async function createDeterministicTarGz({ rootDir, files, outputPath }) {
  const sortedFiles = [...files].map(assertSafeRelativePath).sort(compareByteOrder);
  if (sortedFiles.length === 0) {
    throw new Error("Cannot create deterministic archive with zero files");
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp.${process.pid}.${Date.now()}`;

  try {
    await new Promise((resolvePromise, rejectPromise) => {
      const tarProc = spawn(
        "tar",
        [
          "--format=gnu",
          "--no-recursion",
          "--null",
          "--files-from=-",
          "--mtime=@0",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          "--mode=u=rwX,go=rX,a-st",
          "-cf",
          "-",
        ],
        {
          cwd: rootDir,
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      const gzipProc = spawn("gzip", ["-n", "-c"], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const outStream = createWriteStream(tempPath);
      let tarStderr = "";
      let gzipStderr = "";
      let settled = false;

      const fail = (error) => {
        if (settled) return;
        settled = true;
        tarProc.kill();
        gzipProc.kill();
        outStream.destroy();
        rejectPromise(error);
      };

      const ignoreEpipeOrFail = (error) => {
        if (error?.code === "EPIPE") return;
        fail(error);
      };

      tarProc.stdin.on("error", ignoreEpipeOrFail);
      gzipProc.stdin.on("error", ignoreEpipeOrFail);

      tarProc.stderr.setEncoding("utf8");
      tarProc.stderr.on("data", (chunk) => {
        tarStderr += chunk;
      });
      gzipProc.stderr.setEncoding("utf8");
      gzipProc.stderr.on("data", (chunk) => {
        gzipStderr += chunk;
      });

      tarProc.on("error", fail);
      gzipProc.on("error", fail);
      outStream.on("error", fail);

      tarProc.stdout.pipe(gzipProc.stdin);
      gzipProc.stdout.pipe(outStream);

      const tarExit = new Promise((res) => tarProc.on("close", res));
      const gzipExit = new Promise((res) => gzipProc.on("close", res));
      const streamDone = new Promise((res) => outStream.on("finish", res));

      tarProc.stdin.end(`${sortedFiles.join("\0")}\0`);

      Promise.all([tarExit, gzipExit, streamDone])
        .then(([tarCode, gzipCode]) => {
          if (settled) return;
          if (tarCode !== 0) {
            return fail(new Error(`tar exited with code ${tarCode}: ${tarStderr.trim()}`));
          }
          if (gzipCode !== 0) {
            return fail(new Error(`gzip exited with code ${gzipCode}: ${gzipStderr.trim()}`));
          }
          settled = true;
          resolvePromise();
        })
        .catch(fail);
    });

    renameSync(tempPath, outputPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }

  const bytes = readFileSync(outputPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { path: outputPath, size: bytes.length, sha256, files: sortedFiles };
}

export async function packSourceBundle({
  rootDir = DEFAULT_ROOT,
  outputPath = null,
  outDir = null,
} = {}) {
  const manifestPath = join(rootDir, ROOT_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing root manifest: ${manifestPath}`);
  }
  const { version } = workspacePackageSection(readFileSync(manifestPath, "utf8"), ROOT_MANIFEST);
  const filename = sourceBundleFilename(version);
  const resolvedOutput =
    outputPath ?? join(outDir ?? join(rootDir, "target", "release"), filename);
  const files = collectContractedFiles(rootDir);
  const result = await createDeterministicTarGz({ rootDir, files, outputPath: resolvedOutput });
  return { version, filename, ...result };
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

export function listTarEntries(archivePath, run = defaultRun) {
  const output = run("tar", ["-tzf", archivePath]);
  return output
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

function assertRegularFileArchiveEntries(archivePath, expectedCount, run = defaultRun) {
  const verboseOutput = run("tar", ["-tvzf", archivePath], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const lines = verboseOutput.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== expectedCount) {
    throw new Error(
      `Archive entry count mismatch between listing (${expectedCount}) and metadata (${lines.length})`,
    );
  }
  for (const line of lines) {
    if (!line.startsWith("-")) {
      throw new Error(`Core Source Bundle contains non-regular-file entry: ${line}`);
    }
  }
}

export function verifySourceBundle({
  archivePath,
  runTests = false,
  run = defaultRun,
  tmpBase = tmpdir(),
  cargoTargetDir = null,
} = {}) {
  const resolvedArchive = resolve(archivePath);
  if (!existsSync(resolvedArchive)) {
    throw new Error(`Core Source Bundle not found: ${resolvedArchive}`);
  }
  const rawEntries = listTarEntries(resolvedArchive, run);
  assertRegularFileArchiveEntries(resolvedArchive, rawEntries.length, run);
  const entries = validateBundleEntries(rawEntries);

  const extractDir = mkdtempSync(join(tmpBase, "receiver-core-source-verify-"));
  try {
    run("tar", ["-xzf", resolvedArchive, "-C", extractDir]);
    const cargoEnv = {
      ...process.env,
      ...(cargoTargetDir ? { CARGO_TARGET_DIR: cargoTargetDir } : {}),
    };
    run("cargo", ["check", "--locked"], { cwd: extractDir, env: cargoEnv });
    if (runTests) {
      run("cargo", ["test", "--locked"], { cwd: extractDir, env: cargoEnv });
    }
    return { archivePath: resolvedArchive, entries, verifiedTests: runTests };
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const parsed = {
    command,
    positional: [],
    rootDir: DEFAULT_ROOT,
    outputPath: null,
    outDir: null,
    verify: false,
    runTests: false,
    githubOutput: null,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--root") {
      parsed.rootDir = resolve(requireOptionValue(rest, index, "--root"));
      index += 1;
    } else if (arg === "--output") {
      parsed.outputPath = resolve(requireOptionValue(rest, index, "--output"));
      index += 1;
    } else if (arg === "--out-dir") {
      parsed.outDir = resolve(requireOptionValue(rest, index, "--out-dir"));
      index += 1;
    } else if (arg === "--github-output") {
      parsed.githubOutput = requireOptionValue(rest, index, "--github-output");
      index += 1;
    } else if (arg === "--verify") {
      parsed.verify = true;
    } else if (arg === "--test") {
      parsed.runTests = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.command === "pack") {
      const result = await packSourceBundle({
        rootDir: args.rootDir,
        outputPath: args.outputPath,
        outDir: args.outDir,
      });
      if (args.verify || args.runTests) {
        verifySourceBundle({ archivePath: result.path, runTests: args.runTests });
      }
      if (args.githubOutput) {
        appendFileSync(
          args.githubOutput,
          `filename=${result.filename}\npath=${result.path}\nsha256=${result.sha256}\nsize=${result.size}\n`,
        );
      }
      console.log(
        `Packed ${result.filename} (${result.files.length} files, ${result.size} bytes, sha256=${result.sha256}).`,
      );
    } else if (args.command === "verify") {
      const archivePath = args.positional[0];
      if (!archivePath) throw new Error("Usage: source-bundle.mjs verify <archivePath> [--test]");
      const result = verifySourceBundle({ archivePath, runTests: args.runTests });
      const checkLabel = result.verifiedTests
        ? "cargo check --locked and cargo test --locked"
        : "cargo check --locked";
      console.log(`Verified ${archivePath} (${result.entries.length} files) with ${checkLabel}.`);
    } else {
      throw new Error("Usage: source-bundle.mjs <pack|verify> [options]");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
