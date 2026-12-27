import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const APPLE_TARGET = "aarch64-apple-darwin";
export const SWIFT_TARGET_TRIPLE = "arm64-apple-macos14.0";
export const MACOSX_DEPLOYMENT_TARGET = "14.0";
export const FFI_CRATE = "receiver-core-ffi";
export const STATICLIB_FILENAME = "libreceiver_core_ffi.a";
export const FFI_MODULE_NAME = "receiver_core_ffiFFI";
export const SWIFT_MODULE_NAME = "ReceiverCoreFFI";
export const BINARY_TARGET_NAME = "ReceiverCoreFFIBinary";
export const XCFRAMEWORK_NAME = "ReceiverCoreFFI.xcframework";
export const SWIFT_BINDINGS_FILENAME = "ReceiverCoreFFI.swift";
export const GENERATED_SWIFT_FILENAME = "receiver_core_ffi.swift";
export const GENERATED_HEADER_FILENAME = "receiver_core_ffiFFI.h";
export const MODULEMAP_FILENAME = "module.modulemap";
export const LINK_FRAMEWORKS = ["Security", "CoreFoundation"];

const ROOT_MANIFEST = "Cargo.toml";
const DEFAULT_DEBUG_SPM_REL = join("target", "apple-debug-spm");
const DEFAULT_RELEASE_OUT_REL = join("target", "release");
const DEFAULT_SMOKE_TEST_REL = join("scripts", "ffi", "smoke-test.swift");
const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_OUTPUT_BUFFER = 128 * 1024 * 1024;

export const REQUIRED_UNIFFI_SYMBOLS = [
  "ffi_receiver_core_ffi_uniffi_contract_version",
  "uniffi_receiver_core_ffi_fn_constructor_core_start",
  "uniffi_receiver_core_ffi_fn_method_core_start_receiver",
  "uniffi_receiver_core_ffi_fn_method_core_snapshot",
  "uniffi_receiver_core_ffi_fn_method_core_stop",
  "uniffi_receiver_core_ffi_fn_constructor_service_new",
];

const ALWAYS_FORBIDDEN_SYMBOL_PATTERNS = [
  /development[_-]transport/i,
  /test[_-]support/i,
  /test_code/i,
  /uniffi_bindgen/i,
];

const RUST_INTERNAL_WITH_TRUSTED_ROOT =
  /^_?_RNv[A-Za-z0-9_]*13receiver_core7service[A-Za-z0-9_]*7Service17with_trusted_root$/;

const FORBIDDEN_BINDING_PATTERNS = [
  /development[_-]transport/i,
  /developmentTransport/,
  /test[_-]support/i,
  /testSupport/,
  /with_trusted_root/i,
  /withTrustedRoot/,
  /test_code/i,
  /testCode/,
];

const REQUIRED_SWIFT_MARKERS = [
  "public protocol SecretProtector",
  "public protocol EventWaker",
  "public protocol SessionStateProvider",
  "open class Core",
  "open class Service",
  "ffi_receiver_core_ffi_uniffi_contract_version",
];

const LLVM_BITCODE_READER_ERROR = /Unknown attribute kind/i;

function compareByteOrder(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function requireOptionValue(argv, index, optionName) {
  const value = argv[index + 1];
  if (value === undefined || value === "" || value.startsWith("-")) {
    throw new Error(`Missing value for option ${optionName}`);
  }
  return value;
}

export function requireVersion(version, label = "workspace version") {
  if (typeof version !== "string" || !STABLE_SEMVER.test(version)) {
    throw new Error(`Expected stable SemVer ${label} (X.Y.Z), found ${String(version)}`);
  }
  return version;
}

export function readWorkspaceVersion(rootDir = DEFAULT_ROOT) {
  const manifestPath = join(resolve(rootDir), ROOT_MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing root manifest: ${manifestPath}`);
  }
  const text = readFileSync(manifestPath, "utf8");
  const sections = text.split(/(?=^\[)/m);
  const matching = sections.filter(
    (section) =>
      section.startsWith("[workspace.package]\n") || section.startsWith("[workspace.package]\r\n"),
  );
  if (matching.length !== 1) {
    throw new Error(`Expected one [workspace.package] section in ${ROOT_MANIFEST}`);
  }
  const version = /^version\s*=\s*"([^"]+)"[ \t]*(?=\r?$)/m.exec(matching[0])?.[1];
  return requireVersion(version, `workspace version in ${ROOT_MANIFEST}`);
}

export function releaseArtifactFilenames(version) {
  requireVersion(version);
  return {
    xcframeworkZip: `ReceiverCoreFFI-v${version}-macos-arm64.xcframework.zip`,
    swiftTarGz: `receiver-core-swift-v${version}.tar.gz`,
  };
}

export function parseCliArgs(argv) {
  const parsed = {
    mode: null,
    smokeTest: false,
    rootDir: DEFAULT_ROOT,
    outDir: null,
    xcframeworkPath: null,
    swiftBindingsPath: null,
    packageDir: null,
    githubOutput: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--release") {
      if (parsed.mode && parsed.mode !== "release") {
        throw new Error("Cannot combine --release and --debug");
      }
      parsed.mode = "release";
    } else if (arg === "--debug") {
      if (parsed.mode && parsed.mode !== "debug") {
        throw new Error("Cannot combine --release and --debug");
      }
      parsed.mode = "debug";
    } else if (arg === "--smoke-test") {
      parsed.smokeTest = true;
    } else if (arg === "--root") {
      parsed.rootDir = resolve(requireOptionValue(argv, index, "--root"));
      index += 1;
    } else if (arg === "--out-dir") {
      parsed.outDir = resolve(requireOptionValue(argv, index, "--out-dir"));
      index += 1;
    } else if (arg === "--xcframework") {
      parsed.xcframeworkPath = resolve(requireOptionValue(argv, index, "--xcframework"));
      index += 1;
    } else if (arg === "--swift") {
      parsed.swiftBindingsPath = resolve(requireOptionValue(argv, index, "--swift"));
      index += 1;
    } else if (arg === "--package-dir") {
      parsed.packageDir = resolve(requireOptionValue(argv, index, "--package-dir"));
      index += 1;
    } else if (arg === "--github-output") {
      parsed.githubOutput = resolve(requireOptionValue(argv, index, "--github-output"));
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!parsed.mode && !parsed.smokeTest) {
    throw new Error("Specify one of --release, --debug, or --smoke-test");
  }
  const hasSmokeTarget = Boolean(
    parsed.xcframeworkPath || parsed.swiftBindingsPath || parsed.packageDir,
  );
  if (parsed.mode && hasSmokeTarget) {
    throw new Error(
      "--xcframework, --swift, and --package-dir are only valid for standalone --smoke-test",
    );
  }
  if (!parsed.mode && parsed.outDir) {
    throw new Error("--out-dir is only valid with --release or --debug");
  }
  if (parsed.packageDir && (parsed.xcframeworkPath || parsed.swiftBindingsPath)) {
    throw new Error("Cannot combine --package-dir with --xcframework or --swift");
  }
  if (Boolean(parsed.xcframeworkPath) !== Boolean(parsed.swiftBindingsPath)) {
    throw new Error("Standalone --smoke-test requires both --xcframework and --swift");
  }
  if (!parsed.mode && parsed.smokeTest && !hasSmokeTarget) {
    throw new Error(
      "Standalone --smoke-test requires either --package-dir <dir> or --xcframework <path> --swift <path>",
    );
  }
  if (parsed.githubOutput && parsed.mode !== "release") {
    throw new Error("--github-output is only valid with --release");
  }

  return parsed;
}

export function renderDebugPackageSwift() {
  return `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "${SWIFT_MODULE_NAME}",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "${SWIFT_MODULE_NAME}",
            targets: ["${SWIFT_MODULE_NAME}"]
        ),
    ],
    targets: [
        .binaryTarget(
            name: "${BINARY_TARGET_NAME}",
            path: "${XCFRAMEWORK_NAME}"
        ),
        .target(
            name: "${SWIFT_MODULE_NAME}",
            dependencies: ["${BINARY_TARGET_NAME}"],
            path: "Sources/${SWIFT_MODULE_NAME}"
        ),
    ]
)
`;
}

export function renderSmokeConsumerPackageSwift(ffiPackagePath) {
  const escapedPath = ffiPackagePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ReceiverCoreFFISmokeTest",
    platforms: [
        .macOS(.v14),
    ],
    dependencies: [
        .package(path: "${escapedPath}"),
    ],
    targets: [
        .executableTarget(
            name: "ReceiverCoreFFISmokeTest",
            dependencies: [
                .product(name: "${SWIFT_MODULE_NAME}", package: "${SWIFT_MODULE_NAME}"),
            ],
            path: "Sources/ReceiverCoreFFISmokeTest"
        ),
    ]
)
`;
}

function assertSafeArchivePath(relPath) {
  if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\")) {
    throw new Error(`Archive path must be relative: ${relPath}`);
  }
  const normalized = relPath.split("\\").join("/");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Unsafe archive path segment in: ${relPath}`);
  }
  return normalized;
}

function splitUstarName(name) {
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length <= 100) {
    return { prefix: "", base: name };
  }
  const parts = name.split("/");
  for (let split = parts.length - 1; split >= 1; split -= 1) {
    const prefix = parts.slice(0, split).join("/");
    const base = parts.slice(split).join("/");
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(base, "utf8") <= 100) {
      return { prefix, base };
    }
  }
  throw new Error(`Archive path exceeds POSIX ustar limit: ${name}`);
}

function writeOctalField(header, offset, length, value) {
  const octal = value.toString(8).padStart(length - 1, "0");
  if (octal.length > length - 1) {
    throw new Error(`Tar octal value overflow: ${value}`);
  }
  header.write(`${octal}\0`, offset, length, "ascii");
}

function createTarHeader(entryName, size, mode = 0o644) {
  const { prefix, base } = splitUstarName(entryName);
  const header = Buffer.alloc(512, 0);
  header.write(base, 0, 100, "utf8");
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) {
    checksum += header[index];
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

export function createDeterministicTarGz({ rootDir, files, outputPath }) {
  const resolvedRootDir = resolve(rootDir);
  const resolvedOutputPath = resolve(outputPath);
  const sortedFiles = [...files].map(assertSafeArchivePath).sort(compareByteOrder);
  if (sortedFiles.length === 0) {
    throw new Error("Cannot create deterministic archive with zero files");
  }
  if (new Set(sortedFiles).size !== sortedFiles.length) {
    throw new Error("Duplicate archive entry in deterministic tar.gz");
  }

  const blocks = [];
  for (const relPath of sortedFiles) {
    const fullPath = join(resolvedRootDir, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing file for deterministic archive: ${relPath}`);
    }
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Archive entry must be a regular file: ${relPath}`);
    }
    const payload = readFileSync(fullPath);
    blocks.push(createTarHeader(relPath, payload.length, 0o644));
    if (payload.length > 0) {
      const paddedLength = Math.ceil(payload.length / 512) * 512;
      const padded = Buffer.alloc(paddedLength, 0);
      payload.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));

  const gzipped = gzipSync(Buffer.concat(blocks), { level: 9 });
  // Normalize RFC 1952 header fields like `gzip -n`: no FNAME, MTIME=0, Unix OS byte (3).
  gzipped[3] = 0;
  gzipped.writeUInt32LE(0, 4);
  gzipped[9] = 3;

  mkdirSync(dirname(resolvedOutputPath), { recursive: true });
  const tempPath = `${resolvedOutputPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tempPath, gzipped);
    renameSync(tempPath, resolvedOutputPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }

  return {
    path: resolvedOutputPath,
    size: gzipped.length,
    sha256: sha256Hex(gzipped),
    files: sortedFiles,
  };
}

function readNullTerminatedUtf8(buffer, start, end) {
  let stop = start;
  while (stop < end && buffer[stop] !== 0) stop += 1;
  return buffer.subarray(start, stop).toString("utf8");
}

function parseOctal(buffer, start, end) {
  const text = readNullTerminatedUtf8(buffer, start, end).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid tar octal field: "${text}"`);
  }
  return Number.parseInt(text, 8);
}

export function inspectTarGzEntries(archivePath) {
  const tarBytes = gunzipSync(readFileSync(resolve(archivePath)));
  if (tarBytes.length % 512 !== 0) {
    throw new Error(`Invalid tar archive length (${tarBytes.length} bytes)`);
  }
  const entries = [];
  let offset = 0;

  while (offset < tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) {
      while (offset < tarBytes.length) {
        if (tarBytes[offset] !== 0) {
          throw new Error("Unexpected trailing non-zero data after tar end-of-archive marker");
        }
        offset += 1;
      }
      break;
    }

    const expectedChecksum = parseOctal(header, 148, 156);
    let actualChecksum = 0;
    for (let index = 0; index < 512; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    if (actualChecksum !== expectedChecksum) {
      throw new Error(
        `Corrupted tar header checksum (expected ${expectedChecksum}, got ${actualChecksum})`,
      );
    }

    const rawName = readNullTerminatedUtf8(header, 0, 100);
    const prefix = readNullTerminatedUtf8(header, 345, 500);
    const name = assertSafeArchivePath(prefix ? `${prefix}/${rawName}` : rawName);
    const mode = parseOctal(header, 100, 108);
    const uid = parseOctal(header, 108, 116);
    const gid = parseOctal(header, 116, 124);
    const size = parseOctal(header, 124, 136);
    const mtime = parseOctal(header, 136, 148);
    const typeflag = String.fromCharCode(header[156]);
    if (typeflag !== "0" && typeflag !== "\0") {
      throw new Error(`Non-regular-file entry in Swift bindings archive: ${name}`);
    }
    const linkname = readNullTerminatedUtf8(header, 157, 257);
    if (linkname.length > 0) {
      throw new Error(`Linked entry is forbidden in Swift bindings archive: ${name} -> ${linkname}`);
    }
    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tarBytes.length) {
      throw new Error(`Truncated tar entry payload: ${name}`);
    }
    const content = tarBytes.subarray(offset, offset + size);
    entries.push({ name, mode, uid, gid, mtime, size, content });
    offset += paddedSize;
  }

  return entries;
}

function parseDottedVersion(version) {
  if (!/^\d+(?:\.\d+){1,2}$/.test(version)) {
    throw new Error(`Invalid Mach-O deployment version: "${version}"`);
  }
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  while (parts.length < 3) parts.push(0);
  return parts;
}

function compareDottedVersions(left, right) {
  const a = parseDottedVersion(left);
  const b = parseDottedVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) {
      return a[index] > b[index] ? 1 : -1;
    }
  }
  return 0;
}

export function parseMachoBuildVersions(output) {
  const buildVersions = [];
  const lines = String(output ?? "").split(/\r?\n/);

  let current = null;
  const flush = () => {
    if (current) {
      buildVersions.push(current);
      current = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.endsWith(":")) {
      flush();
      continue;
    }
    if (line.startsWith("Load command ") || /^cmd\s+/.test(line)) {
      if (/^cmd\s+LC_BUILD_VERSION\b/.test(line)) {
        flush();
        current = { platform: null, minos: null, sdk: null };
        continue;
      }
      flush();
      continue;
    }

    if (current) {
      const platformMatch = /^(?:__)?platform\s+(\S+)/i.exec(line);
      if (platformMatch) current.platform = platformMatch[1];
      const minosMatch = /^(?:__)?minos\s+(\S+)/i.exec(line);
      if (minosMatch) current.minos = minosMatch[1];
      const sdkMatch = /^(?:__)?sdk\s+(\S+)/i.exec(line);
      if (sdkMatch) current.sdk = sdkMatch[1];
    }
  }
  flush();

  return { buildVersions };
}

function isMacosPlatform(platform) {
  if (!platform) return false;
  const normalized = platform.toUpperCase();
  return normalized === "1" || normalized === "MACOS";
}

export function verifyArm64Architecture(staticlibPath, { run }) {
  const output = String(run("lipo", ["-archs", staticlibPath]) ?? "").trim();
  const archs = output ? output.split(/\s+/) : [];
  if (archs.length !== 1 || archs[0] !== "arm64") {
    throw new Error(
      `Expected arm64-only Mach-O slice for ${staticlibPath}, got "${output || "(empty)"}"`,
    );
  }
  return archs;
}

export function verifyStaticlibMinos(
  staticlibPath,
  { run, expectedMinos = MACOSX_DEPLOYMENT_TARGET },
) {
  const output = run("otool", ["-l", staticlibPath]);
  const { buildVersions } = parseMachoBuildVersions(output);
  if (buildVersions.length === 0) {
    throw new Error(`No LC_BUILD_VERSION load commands found in ${staticlibPath}`);
  }

  let maxMinos = null;
  for (const entry of buildVersions) {
    if (!isMacosPlatform(entry.platform)) {
      throw new Error(
        `Unexpected Mach-O platform "${String(entry.platform)}" in ${staticlibPath} (expected macOS)`,
      );
    }
    if (!entry.minos) {
      throw new Error(`Missing minos field in LC_BUILD_VERSION for ${staticlibPath}`);
    }
    if (compareDottedVersions(entry.minos, expectedMinos) > 0) {
      throw new Error(
        `Mach-O minos ${entry.minos} in ${staticlibPath} exceeds required ${expectedMinos}`,
      );
    }
    if (!maxMinos || compareDottedVersions(entry.minos, maxMinos) > 0) {
      maxMinos = entry.minos;
    }
  }

  if (compareDottedVersions(maxMinos, expectedMinos) !== 0) {
    throw new Error(
      `Expected maximum Mach-O minos ${expectedMinos} in ${staticlibPath}, found ${maxMinos}`,
    );
  }

  return { maxMinos, buildVersionCount: buildVersions.length };
}

export function verifyLinkedBinaryMinos(
  binaryPath,
  { run, expectedMinos = MACOSX_DEPLOYMENT_TARGET },
) {
  const output = run("vtool", ["-show-build", binaryPath]);
  const { buildVersions } = parseMachoBuildVersions(output);
  if (buildVersions.length === 0) {
    throw new Error(`No LC_BUILD_VERSION found by vtool in ${binaryPath}`);
  }
  for (const entry of buildVersions) {
    if (!isMacosPlatform(entry.platform)) {
      throw new Error(
        `Unexpected vtool platform "${String(entry.platform)}" in ${binaryPath} (expected MACOS)`,
      );
    }
    if (!entry.minos || compareDottedVersions(entry.minos, expectedMinos) !== 0) {
      throw new Error(
        `Expected linked binary minos ${expectedMinos} in ${binaryPath}, found ${String(entry.minos)}`,
      );
    }
  }
  return buildVersions;
}

function parseNmDefinedSymbols(nmOutput) {
  const rawSymbols = new Set();
  const normalizedSymbols = new Set();

  for (const rawLine of String(nmOutput ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.endsWith(":")) continue;
    const parts = line.split(/\s+/);
    let symbol = null;
    if (parts.length >= 3 && /^[0-9a-fA-F]+$/.test(parts[0]) && /^[A-Za-z]$/.test(parts[1])) {
      if (parts[1] === "U" || parts[1] === "u") continue;
      symbol = parts[2];
    } else if (parts.length === 2 && /^[A-Za-z]$/.test(parts[0])) {
      if (parts[0] === "U" || parts[0] === "u") continue;
      symbol = parts[1];
    } else if (parts.length === 1) {
      symbol = parts[0];
    }
    if (!symbol) continue;
    rawSymbols.add(symbol);
    normalizedSymbols.add(symbol.startsWith("_") ? symbol.slice(1) : symbol);
  }

  return { rawSymbols, normalizedSymbols };
}

function isForbiddenArchiveSymbol(rawSymbol) {
  for (const pattern of ALWAYS_FORBIDDEN_SYMBOL_PATTERNS) {
    if (pattern.test(rawSymbol)) return true;
  }
  if (/with_trusted_root/i.test(rawSymbol)) {
    const isAllowedInternalCore =
      RUST_INTERNAL_WITH_TRUSTED_ROOT.test(rawSymbol) &&
      !/receiver_core_ffi|uniffi_|ffi_/i.test(rawSymbol);
    return !isAllowedInternalCore;
  }
  return false;
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveToolchainLlvmNm({
  rootDir = DEFAULT_ROOT,
  run = defaultRun,
  env = process.env,
} = {}) {
  const runOptions = rootDir ? { cwd: resolve(rootDir), env } : { env };
  let sysrootOutput;
  let versionOutput;
  try {
    sysrootOutput = run("rustc", ["--print", "sysroot"], runOptions);
    versionOutput = run("rustc", ["-vV"], runOptions);
  } catch {
    return null;
  }

  const sysroot = String(sysrootOutput ?? "").trim();
  const hostMatch = /^host:[ \t]*(\S+)[ \t]*\r?$/m.exec(String(versionOutput ?? ""));
  const host = hostMatch?.[1];
  if (!sysroot || !host) {
    return null;
  }

  const candidate = join(sysroot, "lib", "rustlib", host, "bin", "llvm-nm");
  return isRegularFile(candidate) ? candidate : null;
}

function readArchiveDefinedSymbols(staticlibPath, { rootDir, run, env }) {
  const llvmNmPath = resolveToolchainLlvmNm({ rootDir, run, env });
  if (llvmNmPath) {
    return run(
      llvmNmPath,
      ["--defined-only", "--extern-only", "--no-llvm-bc", staticlibPath],
      { env },
    );
  }

  try {
    return run("nm", ["-gU", staticlibPath], { env });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (LLVM_BITCODE_READER_ERROR.test(detail)) {
      throw new Error(
        `System \`nm -gU\` failed to parse embedded LLVM bitcode in ${staticlibPath}. Install the pinned Rust toolchain's llvm-tools component (\`rustup component add llvm-tools\`) and retry.\nOriginal error: ${detail}`,
        { cause: error },
      );
    }
    throw error;
  }
}

export function verifySymbolAndBindingHygiene({
  staticlibPath,
  swiftSource,
  headerSource,
  run = defaultRun,
  rootDir = DEFAULT_ROOT,
  env = process.env,
}) {
  const nmOutput = readArchiveDefinedSymbols(staticlibPath, { rootDir, run, env });
  const { rawSymbols, normalizedSymbols } = parseNmDefinedSymbols(nmOutput);

  for (const required of REQUIRED_UNIFFI_SYMBOLS) {
    if (!normalizedSymbols.has(required)) {
      throw new Error(`Missing required UniFFI symbol "${required}" in ${staticlibPath}`);
    }
  }

  const leakedSymbols = [...rawSymbols].filter(isForbiddenArchiveSymbol).sort(compareByteOrder);
  if (leakedSymbols.length > 0) {
    throw new Error(
      `Forbidden symbol(s) leaked into ${staticlibPath}: ${leakedSymbols.slice(0, 5).join(", ")}`,
    );
  }

  for (const marker of REQUIRED_SWIFT_MARKERS) {
    if (!swiftSource.includes(marker)) {
      throw new Error(`Generated Swift bindings are missing required contract marker: ${marker}`);
    }
  }
  if (!headerSource.includes("ffi_receiver_core_ffi_uniffi_contract_version")) {
    throw new Error(
      "Generated C FFI header is missing ffi_receiver_core_ffi_uniffi_contract_version",
    );
  }

  for (const pattern of FORBIDDEN_BINDING_PATTERNS) {
    if (pattern.test(swiftSource)) {
      throw new Error(`Forbidden API pattern ${pattern} leaked into generated Swift bindings`);
    }
    if (pattern.test(headerSource)) {
      throw new Error(`Forbidden API pattern ${pattern} leaked into generated C FFI header`);
    }
  }

  return { symbolCount: rawSymbols.size };
}

export function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_OUTPUT_BUFFER,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${args.join(" ")} failed (${result.status}): ${detail}`);
  }
  return result.stdout;
}

function appleBuildEnv(env) {
  return {
    ...env,
    MACOSX_DEPLOYMENT_TARGET,
  };
}

function collectFilesRecursively(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }
  return files.sort(compareByteOrder);
}

function resolveCargoTargetDir(rootDir, env) {
  return env?.CARGO_TARGET_DIR ? resolve(rootDir, env.CARGO_TARGET_DIR) : join(rootDir, "target");
}

function normalizeStaticlibModulemap(modulemapText) {
  // `uniffi-bindgen-swift --xcframework` emits `framework module <name>`, which requires a
  // `.framework` bundle layout. For static-library XCFrameworks created via
  // `xcodebuild -create-xcframework -library <lib.a> -headers <dir>`, Clang and SwiftPM
  // require a plain `module <name>` declaration inside `<slice>/Headers/module.modulemap`.
  return modulemapText.replace(/^framework\s+module\s+/m, "module ");
}

function buildStaticlib({ rootDir, profile, run, env }) {
  const cargoArgs = [
    "build",
    "--locked",
    ...(profile === "release" ? ["--release"] : []),
    "-p",
    FFI_CRATE,
    "--target",
    APPLE_TARGET,
  ];
  run("cargo", cargoArgs, { cwd: rootDir, env: appleBuildEnv(env) });

  const targetDir = resolveCargoTargetDir(rootDir, env);
  const staticlibPath = join(targetDir, APPLE_TARGET, profile, STATICLIB_FILENAME);
  if (!existsSync(staticlibPath)) {
    throw new Error(`Expected built staticlib at ${staticlibPath}`);
  }
  return staticlibPath;
}

function generateSwiftBindings({ rootDir, staticlibPath, stageDir, run, env }) {
  const bindgenDir = join(stageDir, "bindgen");
  const headersDir = join(stageDir, "headers");
  mkdirSync(bindgenDir, { recursive: true });
  mkdirSync(headersDir, { recursive: true });

  const bindgenArgs = [
    "run",
    "--locked",
    "-p",
    FFI_CRATE,
    "--features",
    "bindgen-cli",
    "--bin",
    "uniffi-bindgen-swift",
    "--",
    "--swift-sources",
    "--headers",
    "--modulemap",
    "--xcframework",
    "--module-name",
    FFI_MODULE_NAME,
    "--modulemap-filename",
    MODULEMAP_FILENAME,
    ...LINK_FRAMEWORKS.flatMap((framework) => ["--link-frameworks", framework]),
    staticlibPath,
    bindgenDir,
  ];
  run("cargo", bindgenArgs, { cwd: rootDir, env });

  const generatedSwiftCandidates = [
    join(bindgenDir, SWIFT_BINDINGS_FILENAME),
    join(bindgenDir, GENERATED_SWIFT_FILENAME),
  ];
  const swiftInputPath = generatedSwiftCandidates.find((candidate) => existsSync(candidate));
  if (!swiftInputPath) {
    throw new Error(
      `Expected generated Swift bindings (${GENERATED_SWIFT_FILENAME} or ${SWIFT_BINDINGS_FILENAME}) in ${bindgenDir}`,
    );
  }

  const generatedHeaderPath = join(bindgenDir, GENERATED_HEADER_FILENAME);
  if (!existsSync(generatedHeaderPath)) {
    throw new Error(`Expected generated C FFI header ${GENERATED_HEADER_FILENAME} in ${bindgenDir}`);
  }

  const generatedModulemapPath = join(bindgenDir, MODULEMAP_FILENAME);
  if (!existsSync(generatedModulemapPath)) {
    throw new Error(`Expected generated modulemap ${MODULEMAP_FILENAME} in ${bindgenDir}`);
  }

  const swiftSource = readFileSync(swiftInputPath, "utf8");
  const headerSource = readFileSync(generatedHeaderPath, "utf8");

  const swiftOutputPath = join(stageDir, SWIFT_BINDINGS_FILENAME);
  writeFileSync(swiftOutputPath, swiftSource);

  for (const file of collectFilesRecursively(bindgenDir)) {
    const name = basename(file);
    if (file.endsWith(".h")) {
      const relPath = relative(bindgenDir, file);
      const target = join(headersDir, relPath);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(file, target);
    } else if (name === MODULEMAP_FILENAME) {
      const relPath = relative(bindgenDir, file);
      const target = join(headersDir, relPath);
      mkdirSync(dirname(target), { recursive: true });
      const normalized = normalizeStaticlibModulemap(readFileSync(file, "utf8"));
      writeFileSync(target, normalized);
    }
  }

  return {
    swiftOutputPath,
    headersDir,
    swiftSource,
    headerSource,
  };
}

function createXcframework({ staticlibPath, headersDir, outputPath, run, env }) {
  const resolvedOutputPath = resolve(outputPath);
  rmSync(resolvedOutputPath, { recursive: true, force: true });
  mkdirSync(dirname(resolvedOutputPath), { recursive: true });
  run(
    "xcodebuild",
    [
      "-create-xcframework",
      "-library",
      staticlibPath,
      "-headers",
      headersDir,
      "-output",
      resolvedOutputPath,
    ],
    { env: appleBuildEnv(env) },
  );
  if (!existsSync(resolvedOutputPath)) {
    throw new Error(`Expected XCFramework bundle at ${resolvedOutputPath}`);
  }
  return resolvedOutputPath;
}

function packageXcframeworkZip({ xcframeworkPath, outputPath, run, env }) {
  const resolvedXcfPath = resolve(xcframeworkPath);
  const resolvedOutputPath = resolve(outputPath);
  mkdirSync(dirname(resolvedOutputPath), { recursive: true });
  rmSync(resolvedOutputPath, { force: true });
  run("zip", ["-r", "-X", "-y", "-q", resolvedOutputPath, basename(resolvedXcfPath)], {
    cwd: dirname(resolvedXcfPath),
    env,
  });
  if (!existsSync(resolvedOutputPath)) {
    throw new Error(`Expected packaged XCFramework archive at ${resolvedOutputPath}`);
  }
  const bytes = readFileSync(resolvedOutputPath);
  if (bytes.length === 0) {
    throw new Error(`Packaged XCFramework archive is empty: ${resolvedOutputPath}`);
  }
  return {
    path: resolvedOutputPath,
    size: bytes.length,
    sha256: sha256Hex(bytes),
  };
}

function stageSmokeFfiPackage({
  workDir,
  packageDir,
  xcframeworkPath,
  swiftBindingsPath,
  run,
  env,
}) {
  const resolvedFfiPackageDir = join(workDir, SWIFT_MODULE_NAME);

  if (packageDir) {
    const sourcePackageDir = resolve(packageDir);
    if (!existsSync(join(sourcePackageDir, "Package.swift"))) {
      throw new Error(`Missing Package.swift in ${sourcePackageDir}`);
    }
    cpSync(sourcePackageDir, resolvedFfiPackageDir, { recursive: true });
    return resolvedFfiPackageDir;
  }

  if (!xcframeworkPath || !swiftBindingsPath) {
    throw new Error(
      "Smoke test requires either packageDir or both xcframeworkPath and swiftBindingsPath",
    );
  }
  const resolvedXcfPath = resolve(xcframeworkPath);
  const resolvedSwiftPath = resolve(swiftBindingsPath);
  const sourcesDir = join(resolvedFfiPackageDir, "Sources", SWIFT_MODULE_NAME);
  mkdirSync(sourcesDir, { recursive: true });
  writeFileSync(join(resolvedFfiPackageDir, "Package.swift"), renderDebugPackageSwift());

  if (resolvedXcfPath.endsWith(".zip")) {
    run("unzip", ["-q", resolvedXcfPath, "-d", resolvedFfiPackageDir], { env });
  } else {
    cpSync(resolvedXcfPath, join(resolvedFfiPackageDir, XCFRAMEWORK_NAME), { recursive: true });
  }
  if (!existsSync(join(resolvedFfiPackageDir, XCFRAMEWORK_NAME))) {
    throw new Error(`Unpacked smoke test package is missing ${XCFRAMEWORK_NAME}`);
  }

  if (resolvedSwiftPath.endsWith(".tar.gz")) {
    const entries = inspectTarGzEntries(resolvedSwiftPath);
    const swiftEntry = entries.find((entry) => entry.name === SWIFT_BINDINGS_FILENAME);
    if (!swiftEntry) {
      throw new Error(
        `Swift bindings archive ${resolvedSwiftPath} is missing ${SWIFT_BINDINGS_FILENAME}`,
      );
    }
    writeFileSync(join(sourcesDir, SWIFT_BINDINGS_FILENAME), swiftEntry.content);
  } else {
    cpSync(resolvedSwiftPath, join(sourcesDir, SWIFT_BINDINGS_FILENAME));
  }

  return resolvedFfiPackageDir;
}

export function runSwiftSmokeTest({
  rootDir = DEFAULT_ROOT,
  packageDir = null,
  xcframeworkPath = null,
  swiftBindingsPath = null,
  smokeTestSourcePath = null,
  run = defaultRun,
  env = process.env,
  tmpBase = tmpdir(),
} = {}) {
  const resolvedRootDir = resolve(rootDir);
  const resolvedSmokeSource = resolve(
    smokeTestSourcePath ?? join(resolvedRootDir, DEFAULT_SMOKE_TEST_REL),
  );
  if (!existsSync(resolvedSmokeSource)) {
    throw new Error(`Missing Swift 6 smoke test harness: ${resolvedSmokeSource}`);
  }

  const resolvedTmpBase = resolve(tmpBase);
  const workDir = mkdtempSync(join(resolvedTmpBase, "receiver-core-swift-smoke-"));
  try {
    const resolvedFfiPackageDir = stageSmokeFfiPackage({
      workDir,
      packageDir,
      xcframeworkPath,
      swiftBindingsPath,
      run,
      env,
    });

    const consumerDir = join(workDir, "smoke-consumer");
    const consumerSourcesDir = join(consumerDir, "Sources", "ReceiverCoreFFISmokeTest");
    mkdirSync(consumerSourcesDir, { recursive: true });
    writeFileSync(
      join(consumerDir, "Package.swift"),
      renderSmokeConsumerPackageSwift(resolvedFfiPackageDir),
    );
    cpSync(resolvedSmokeSource, join(consumerSourcesDir, "main.swift"));

    const buildEnv = appleBuildEnv(env);
    run(
      "swift",
      ["build", "--package-path", consumerDir, "--triple", SWIFT_TARGET_TRIPLE],
      { cwd: consumerDir, env: buildEnv },
    );

    const binDir = String(
      run(
        "swift",
        ["build", "--package-path", consumerDir, "--triple", SWIFT_TARGET_TRIPLE, "--show-bin-path"],
        { cwd: consumerDir, env: buildEnv },
      ) ?? "",
    ).trim();
    if (!binDir) {
      throw new Error("swift build --show-bin-path returned an empty path");
    }

    const binaryPath = join(binDir, "ReceiverCoreFFISmokeTest");
    verifyLinkedBinaryMinos(binaryPath, { run, expectedMinos: MACOSX_DEPLOYMENT_TARGET });
    const smokeOutput = run(binaryPath, [], { cwd: consumerDir, env: buildEnv });

    return {
      triple: SWIFT_TARGET_TRIPLE,
      binaryPath,
      output: String(smokeOutput ?? "").trim(),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function packageReleaseArtifacts({
  rootDir,
  version,
  outDir,
  stageDir,
  staticlibPath,
  headersDir,
  swiftOutputPath,
  smokeTest,
  githubOutput,
  run,
  env,
  tmpBase,
}) {
  const targetOutDir = outDir ? resolve(outDir) : join(rootDir, DEFAULT_RELEASE_OUT_REL);
  mkdirSync(targetOutDir, { recursive: true });
  const filenames = releaseArtifactFilenames(version);

  const xcframeworkPath = createXcframework({
    staticlibPath,
    headersDir,
    outputPath: join(stageDir, XCFRAMEWORK_NAME),
    run,
    env,
  });

  const xcframeworkZip = packageXcframeworkZip({
    xcframeworkPath,
    outputPath: join(targetOutDir, filenames.xcframeworkZip),
    run,
    env,
  });

  const swiftStageDir = join(stageDir, "swift-archive");
  mkdirSync(swiftStageDir, { recursive: true });
  cpSync(swiftOutputPath, join(swiftStageDir, SWIFT_BINDINGS_FILENAME));
  const swiftTarGz = createDeterministicTarGz({
    rootDir: swiftStageDir,
    files: [SWIFT_BINDINGS_FILENAME],
    outputPath: join(targetOutDir, filenames.swiftTarGz),
  });

  let smokeResult = null;
  if (smokeTest) {
    smokeResult = runSwiftSmokeTest({
      rootDir,
      xcframeworkPath: xcframeworkZip.path,
      swiftBindingsPath: swiftTarGz.path,
      run,
      env,
      tmpBase,
    });
  }

  if (githubOutput) {
    appendFileSync(
      resolve(githubOutput),
      [
        `version=${version}`,
        `xcframework_filename=${filenames.xcframeworkZip}`,
        `xcframework_path=${xcframeworkZip.path}`,
        `xcframework_sha256=${xcframeworkZip.sha256}`,
        `xcframework_size=${xcframeworkZip.size}`,
        `swift_filename=${filenames.swiftTarGz}`,
        `swift_path=${swiftTarGz.path}`,
        `swift_sha256=${swiftTarGz.sha256}`,
        `swift_size=${swiftTarGz.size}`,
      ].join("\n") + "\n",
    );
  }

  return {
    xcframeworkZip: { filename: filenames.xcframeworkZip, ...xcframeworkZip },
    swiftTarGz: { filename: filenames.swiftTarGz, ...swiftTarGz },
    smokeResult,
  };
}

function stageDebugSwiftPackage({
  rootDir,
  outDir,
  stageDir,
  staticlibPath,
  headersDir,
  swiftOutputPath,
  smokeTest,
  run,
  env,
  tmpBase,
}) {
  const spmDir = outDir ? resolve(outDir) : join(rootDir, DEFAULT_DEBUG_SPM_REL);
  const stagedPackageDir = join(stageDir, "apple-debug-spm");
  const stagedSourcesDir = join(stagedPackageDir, "Sources", SWIFT_MODULE_NAME);
  mkdirSync(stagedSourcesDir, { recursive: true });

  writeFileSync(join(stagedPackageDir, "Package.swift"), renderDebugPackageSwift());
  cpSync(swiftOutputPath, join(stagedSourcesDir, SWIFT_BINDINGS_FILENAME));
  createXcframework({
    staticlibPath,
    headersDir,
    outputPath: join(stagedPackageDir, XCFRAMEWORK_NAME),
    run,
    env,
  });

  mkdirSync(dirname(spmDir), { recursive: true });
  rmSync(spmDir, { recursive: true, force: true });
  cpSync(stagedPackageDir, spmDir, { recursive: true });

  let smokeResult = null;
  if (smokeTest) {
    smokeResult = runSwiftSmokeTest({
      rootDir,
      packageDir: spmDir,
      run,
      env,
      tmpBase,
    });
  }

  return {
    packageDir: spmDir,
    packageManifestPath: join(spmDir, "Package.swift"),
    swiftBindingsPath: join(spmDir, "Sources", SWIFT_MODULE_NAME, SWIFT_BINDINGS_FILENAME),
    xcframeworkPath: join(spmDir, XCFRAMEWORK_NAME),
    smokeResult,
  };
}

export function buildApple({
  mode,
  rootDir = DEFAULT_ROOT,
  outDir = null,
  smokeTest = false,
  githubOutput = null,
  run = defaultRun,
  env = process.env,
  tmpBase = tmpdir(),
} = {}) {
  if (mode !== "release" && mode !== "debug") {
    throw new Error(`Unsupported Apple build mode: ${String(mode)}`);
  }

  const resolvedRootDir = resolve(rootDir);
  const resolvedTmpBase = resolve(tmpBase);
  const version = readWorkspaceVersion(resolvedRootDir);
  const stageDir = mkdtempSync(join(resolvedTmpBase, `receiver-core-apple-${mode}-`));

  try {
    const staticlibPath = buildStaticlib({ rootDir: resolvedRootDir, profile: mode, run, env });
    const { swiftOutputPath, headersDir, swiftSource, headerSource } = generateSwiftBindings({
      rootDir: resolvedRootDir,
      staticlibPath,
      stageDir,
      run,
      env,
    });

    const archs = verifyArm64Architecture(staticlibPath, { run });
    const minos = verifyStaticlibMinos(staticlibPath, {
      run,
      expectedMinos: MACOSX_DEPLOYMENT_TARGET,
    });
    const hygiene = verifySymbolAndBindingHygiene({
      staticlibPath,
      swiftSource,
      headerSource,
      rootDir: resolvedRootDir,
      run,
      env,
    });

    if (mode === "release") {
      const releaseOutputs = packageReleaseArtifacts({
        rootDir: resolvedRootDir,
        version,
        outDir,
        stageDir,
        staticlibPath,
        headersDir,
        swiftOutputPath,
        smokeTest,
        githubOutput,
        run,
        env,
        tmpBase: resolvedTmpBase,
      });
      return {
        mode,
        version,
        target: APPLE_TARGET,
        deploymentTarget: MACOSX_DEPLOYMENT_TARGET,
        archs,
        minos,
        hygiene,
        ...releaseOutputs,
      };
    }

    const debugOutputs = stageDebugSwiftPackage({
      rootDir: resolvedRootDir,
      outDir,
      stageDir,
      staticlibPath,
      headersDir,
      swiftOutputPath,
      smokeTest,
      run,
      env,
      tmpBase: resolvedTmpBase,
    });
    return {
      mode,
      version,
      target: APPLE_TARGET,
      deploymentTarget: MACOSX_DEPLOYMENT_TARGET,
      archs,
      minos,
      hygiene,
      ...debugOutputs,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.mode) {
      const result = buildApple({
        mode: args.mode,
        rootDir: args.rootDir,
        outDir: args.outDir,
        smokeTest: args.smokeTest,
        githubOutput: args.githubOutput,
      });
      if (result.mode === "release") {
        console.log(
          `Packaged ${result.xcframeworkZip.filename} (${result.xcframeworkZip.size} bytes, sha256=${result.xcframeworkZip.sha256}) and ${result.swiftTarGz.filename} (${result.swiftTarGz.size} bytes, sha256=${result.swiftTarGz.sha256}).`,
        );
      } else {
        console.log(
          `Generated local Apple Silicon debug Swift Package at ${result.packageDir} (v${result.version}, minos ${result.deploymentTarget}).`,
        );
      }
    } else {
      const smokeResult = runSwiftSmokeTest({
        rootDir: args.rootDir,
        packageDir: args.packageDir,
        xcframeworkPath: args.xcframeworkPath,
        swiftBindingsPath: args.swiftBindingsPath,
      });
      console.log(
        smokeResult.output || `Swift 6 smoke test passed for ${smokeResult.triple}.`,
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
