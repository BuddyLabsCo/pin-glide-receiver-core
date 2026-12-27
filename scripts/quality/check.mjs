import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { delimiter, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_BIN_DIR, DEFAULT_LOCKFILE } from "./install-tools.mjs";
import { DEFAULT_PARITY_MANIFEST, runParityCheck } from "./parity.mjs";

export const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MAX_RUST_LINES = 500;

export const HANDWRITTEN_RUST_DIRS = ["crates/receiver-core", "crates/receiver-core-ffi"];
export const FFI_CONVERSION_DIR = "crates/receiver-core-ffi/src";

export const EXPECTED_WORKSPACE_MEMBERS = new Map([
  ["receiver-core", "crates/receiver-core/Cargo.toml"],
  ["receiver-core-ffi", "crates/receiver-core-ffi/Cargo.toml"],
  ["pin-glide-http", "generated/http-client/Cargo.toml"],
  ["pin-glide-wss", "generated/wss-models/Cargo.toml"],
]);

export const DEPENDENCY_ALLOWLISTS = {
  "receiver-core": {
    normalRegistry: new Set([
      "aes-gcm",
      "base64",
      "futures-util",
      "getrandom",
      "hpke",
      "qrcode",
      "reqwest",
      "serde",
      "serde_json",
      "subtle",
      "tempfile",
      "thiserror",
      "time",
      "tokio",
      "tokio-tungstenite",
      "zeroize",
    ]),
    devRegistry: new Set(["hpke", "quircs", "rustls", "rustls-pki-types", "tokio"]),
    buildRegistry: new Set(),
    workspaceNormal: new Set(["pin-glide-http", "pin-glide-wss"]),
    workspaceDev: new Set(),
  },
  "receiver-core-ffi": {
    normalRegistry: new Set(["qrcode", "thiserror", "time", "uniffi", "zeroize"]),
    devRegistry: new Set(["tempfile"]),
    buildRegistry: new Set(),
    workspaceNormal: new Set(["receiver-core"]),
    workspaceDev: new Set(),
  },
};

const FORBIDDEN_CORE_FFI_FEATURES = new Set(["development-transport", "test-support"]);

function normalizePosix(relPath) {
  return relPath.split("\\").join("/");
}

function defaultRun(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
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

function collectRustFiles(rootDir, relDir) {
  const baseDir = join(rootDir, relDir);
  if (!existsSync(baseDir)) return [];
  const results = [];
  const stack = [baseDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "target" || entry.name === ".git") continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        results.push(normalizePosix(relative(rootDir, fullPath)));
      }
    }
  }
  return results.sort();
}

export function countPhysicalLines(text) {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  return normalized.endsWith("\n") ? lines.length - 1 : lines.length;
}

export function checkLineLimits({
  rootDir = DEFAULT_ROOT,
  dirs = HANDWRITTEN_RUST_DIRS,
  maxLines = MAX_RUST_LINES,
} = {}) {
  const violations = [];
  let checkedCount = 0;

  for (const relDir of dirs) {
    for (const relFile of collectRustFiles(rootDir, relDir)) {
      checkedCount += 1;
      const lines = countPhysicalLines(readFileSync(join(rootDir, relFile), "utf8"));
      if (lines > maxLines) {
        violations.push(`${relFile}: ${lines} lines (limit ${maxLines})`);
      }
    }
  }
  return { ok: violations.length === 0, checkedCount, violations };
}

export function stripRustCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  let blockCommentDepth = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        out += "  ";
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < len && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      out += "  ";
      i += 2;
      continue;
    }

    // Raw strings: r"...", r#"..."#, br"...", br#"..."#, cr"..."
    if (
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      const prefixLen = ch === "r" ? 1 : 2;
      let j = i + prefixLen;
      let hashes = 0;
      while (j < len && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (j < len && source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        out += " ".repeat(j - i + 1);
        i = j + 1;
        while (i < len) {
          if (source.startsWith(closing, i)) {
            out += " ".repeat(closing.length);
            i += closing.length;
            break;
          }
          out += source[i] === "\n" ? "\n" : " ";
          i += 1;
        }
        continue;
      }
    }

    // Normal or byte string literals: "..." / b"..." / c"..."
    if (ch === '"') {
      out += " ";
      i += 1;
      while (i < len) {
        if (source[i] === "\\" && i + 1 < len) {
          out += source[i + 1] === "\n" ? " \n" : "  ";
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          out += " ";
          i += 1;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    // Char literals (avoiding Rust lifetimes like `'a` or `'static`)
    if (ch === "'" && i + 2 < len) {
      if (next === "\\" && i + 3 < len) {
        let j = i + 2;
        while (j < len && source[j] !== "'" && source[j] !== "\n") j += 1;
        if (j < len && source[j] === "'") {
          out += " ".repeat(j - i + 1);
          i = j + 1;
          continue;
        }
      } else if (next !== "\n" && next !== "'" && source[i + 2] === "'") {
        out += "   ";
        i += 3;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

export function findFfiWildcardViolations(source, fileLabel = "<memory>") {
  const cleaned = stripRustCommentsAndStrings(source);
  const violations = [];

  // 1. Forbidden match wildcard arms: `_ =>` or `_ if <guard> =>`
  const matchWildcard = /(?:^|[\s{,|;])_\s*(?:if\b[^;{}]*?)?=>/gm;
  for (const match of cleaned.matchAll(matchWildcard)) {
    const line = lineNumberAt(cleaned, match.index);
    violations.push(`${fileLabel}:${line}: forbidden match wildcard (\`_ =>\`)`);
  }

  // 2. Forbidden struct/tuple pattern or struct update wildcards: `{ .. }`, `{ a, .. }`, `{ a, ..base }`, `(a, ..)`
  const structWildcard = /(?:[{,]\s*\.\.(?!=)|[(,]\s*\.\.\s*\))/gm;
  for (const match of cleaned.matchAll(structWildcard)) {
    const line = lineNumberAt(cleaned, match.index);
    violations.push(`${fileLabel}:${line}: forbidden struct/tuple wildcard (\`..\`)`);
  }

  return violations;
}

export function checkFfiWildcards({
  rootDir = DEFAULT_ROOT,
  ffiSrcDir = FFI_CONVERSION_DIR,
} = {}) {
  const violations = [];
  const files = collectRustFiles(rootDir, ffiSrcDir);
  for (const relFile of files) {
    const source = readFileSync(join(rootDir, relFile), "utf8");
    violations.push(...findFfiWildcardViolations(source, relFile));
  }
  return { ok: violations.length === 0, checkedCount: files.length, violations };
}

export function checkSource({
  rootDir = DEFAULT_ROOT,
  run = defaultRun,
  skipFmt = false,
} = {}) {
  if (!skipFmt) {
    run("cargo", ["fmt", "-p", "receiver-core", "-p", "receiver-core-ffi", "--", "--check"], {
      cwd: rootDir,
    });
  }
  const lineResult = checkLineLimits({ rootDir });
  const wildcardResult = checkFfiWildcards({ rootDir });
  const errors = [...lineResult.violations, ...wildcardResult.violations];
  if (errors.length > 0) {
    throw new Error(
      `Source quality check failed (${errors.length} violation(s)):\n${errors.map((e) => `- ${e}`).join("\n")}`,
    );
  }
  return {
    checkedRustFiles: lineResult.checkedCount,
    checkedFfiFiles: wildcardResult.checkedCount,
  };
}

function collectTransitiveIds(startId, resolveById) {
  const visited = new Set();
  const stack = [startId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const node = resolveById.get(id);
    if (!node) continue;
    for (const dep of node.deps ?? []) {
      const depId = typeof dep === "string" ? dep : dep.pkg;
      if (depId && !visited.has(depId)) {
        stack.push(depId);
      }
    }
    for (const depId of node.dependencies ?? []) {
      if (depId && !visited.has(depId)) {
        stack.push(depId);
      }
    }
  }
  return visited;
}

export function validateDependenciesMetadata(metadata, { rootDir = DEFAULT_ROOT } = {}) {
  const errors = [];
  if (!metadata || !Array.isArray(metadata.packages) || !Array.isArray(metadata.workspace_members)) {
    return { ok: false, errors: ["Invalid cargo metadata payload: missing packages or workspace_members"] };
  }

  const packagesById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const workspacePackages = new Map();

  for (const memberId of metadata.workspace_members) {
    const pkg = packagesById.get(memberId);
    if (!pkg) {
      errors.push(`Workspace member ID "${memberId}" missing from cargo metadata packages`);
      continue;
    }
    workspacePackages.set(pkg.name, pkg);
    const expectedRel = EXPECTED_WORKSPACE_MEMBERS.get(pkg.name);
    if (!expectedRel) {
      errors.push(`Unexpected workspace member "${pkg.name}" (${pkg.manifest_path})`);
    } else {
      const actualRel = normalizePosix(relative(rootDir, pkg.manifest_path));
      if (actualRel !== expectedRel) {
        errors.push(
          `Workspace member "${pkg.name}" manifest is at "${actualRel}", expected "${expectedRel}"`,
        );
      }
    }
  }

  for (const [expectedName, expectedRel] of EXPECTED_WORKSPACE_MEMBERS.entries()) {
    if (!workspacePackages.has(expectedName)) {
      errors.push(`Missing required workspace member "${expectedName}" at "${expectedRel}"`);
    }
  }

  // Allowlist check for receiver-core and receiver-core-ffi declared dependencies.
  for (const [crateName, allow] of Object.entries(DEPENDENCY_ALLOWLISTS)) {
    const pkg = workspacePackages.get(crateName);
    if (!pkg) continue;
    for (const dep of pkg.dependencies ?? []) {
      const kind = dep.kind ?? "normal";
      const isRegistry = dep.source !== null && dep.source !== undefined;
      if (isRegistry) {
        const set =
          kind === "dev"
            ? allow.devRegistry
            : kind === "build"
              ? allow.buildRegistry
              : allow.normalRegistry;
        if (!set.has(dep.name)) {
          errors.push(`Unallowlisted ${kind} registry dependency "${dep.name}" in ${crateName}`);
        }
      } else {
        const set = kind === "dev" ? allow.workspaceDev : allow.workspaceNormal;
        if (!set.has(dep.name)) {
          errors.push(`Unallowlisted ${kind} workspace/path dependency "${dep.name}" in ${crateName}`);
        }
      }
    }
  }

  // Explicit forbidden edges & feature rules.
  const corePkg = workspacePackages.get("receiver-core");
  const ffiPkg = workspacePackages.get("receiver-core-ffi");

  if (corePkg) {
    for (const dep of corePkg.dependencies ?? []) {
      if (dep.name === "receiver-core-ffi" || dep.name === "uniffi" || dep.name.startsWith("uniffi_")) {
        errors.push(`receiver-core must never depend on "${dep.name}"`);
      }
      if (dep.name === "pin-glide-http" && (dep.kind ?? "normal") === "normal") {
        if (dep.uses_default_features !== false) {
          errors.push("receiver-core must depend on pin-glide-http with default-features = false");
        }
        if (!(dep.features ?? []).includes("rustls")) {
          errors.push('receiver-core must enable feature "rustls" on pin-glide-http');
        }
      }
    }
  }

  if (ffiPkg) {
    for (const dep of ffiPkg.dependencies ?? []) {
      if (dep.name === "pin-glide-http" || dep.name === "pin-glide-wss") {
        errors.push(`receiver-core-ffi must never depend directly on "${dep.name}"`);
      }
      if (dep.name === "receiver-core") {
        for (const feat of dep.features ?? []) {
          if (FORBIDDEN_CORE_FFI_FEATURES.has(feat)) {
            errors.push(`receiver-core-ffi must never enable "${feat}" on receiver-core`);
          }
        }
      }
    }
    for (const [featName, targets] of Object.entries(ffiPkg.features ?? {})) {
      if (FORBIDDEN_CORE_FFI_FEATURES.has(featName)) {
        errors.push(`receiver-core-ffi must never declare feature "${featName}"`);
      }
      for (const target of targets ?? []) {
        if (
          target.includes("development-transport") ||
          target.includes("test-support")
        ) {
          errors.push(
            `receiver-core-ffi feature "${featName}" must never forward "${target}"`,
          );
        }
      }
    }
  }

  // Resolved graph checks: zero native-tls, transitive isolation, default feature hygiene.
  const resolveNodes = metadata.resolve?.nodes ?? [];
  const resolveById = new Map(resolveNodes.map((node) => [node.id, node]));

  for (const pkg of metadata.packages) {
    if (pkg.name === "native-tls" || pkg.name.includes("native-tls")) {
      errors.push(`Forbidden native-tls package present in metadata: ${pkg.id}`);
    }
  }

  for (const node of resolveNodes) {
    const pkg = packagesById.get(node.id);
    const pkgName = pkg?.name ?? node.id;
    for (const feat of node.features ?? []) {
      if (feat.includes("native-tls")) {
        errors.push(`Forbidden native-tls feature "${feat}" enabled on "${pkgName}"`);
      }
    }
  }

  if (corePkg && resolveById.has(corePkg.id)) {
    const coreTransitive = collectTransitiveIds(corePkg.id, resolveById);
    for (const depId of coreTransitive) {
      if (depId === corePkg.id) continue;
      const depPkg = packagesById.get(depId);
      if (!depPkg) continue;
      if (
        depPkg.name === "receiver-core-ffi" ||
        depPkg.name === "uniffi" ||
        depPkg.name.startsWith("uniffi_")
      ) {
        errors.push(`receiver-core transitively depends on forbidden crate "${depPkg.name}"`);
      }
    }
    const coreNode = resolveById.get(corePkg.id);
    for (const feat of coreNode?.features ?? []) {
      if (FORBIDDEN_CORE_FFI_FEATURES.has(feat)) {
        errors.push(`Default resolved graph must not enable "${feat}" on receiver-core`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function checkDependencies({
  rootDir = DEFAULT_ROOT,
  run = defaultRun,
} = {}) {
  const stdout = run("cargo", ["metadata", "--locked", "--format-version", "1"], { cwd: rootDir });
  const metadata = JSON.parse(stdout);
  const result = validateDependenciesMetadata(metadata, { rootDir });
  if (!result.ok) {
    throw new Error(
      `Dependency boundary check failed (${result.errors.length} violation(s)):\n${result.errors.map((e) => `- ${e}`).join("\n")}`,
    );
  }
  return result;
}

export function checkLint({
  rootDir = DEFAULT_ROOT,
  run = defaultRun,
} = {}) {
  const invocations = [
    ["clippy", "--locked", "-p", "receiver-core", "--all-targets", "--", "-D", "warnings"],
    [
      "clippy",
      "--locked",
      "-p",
      "receiver-core",
      "--features",
      "test-support",
      "--all-targets",
      "--",
      "-D",
      "warnings",
    ],
    [
      "clippy",
      "--locked",
      "-p",
      "receiver-core",
      "--features",
      "development-transport",
      "--all-targets",
      "--",
      "-D",
      "warnings",
    ],
    ["clippy", "--locked", "-p", "receiver-core-ffi", "--all-targets", "--", "-D", "warnings"],
  ];

  for (const args of invocations) {
    run("cargo", args, { cwd: rootDir });
  }
  return { ok: true, checkedTargets: invocations.length };
}

export function checkAdvisories({
  rootDir = DEFAULT_ROOT,
  binDir = process.env.QUALITY_TOOLS_BIN_DIR
    ? resolve(process.env.QUALITY_TOOLS_BIN_DIR)
    : DEFAULT_BIN_DIR,
  run = defaultRun,
} = {}) {
  const env = { ...process.env };
  if (binDir && existsSync(binDir)) {
    env.PATH = `${binDir}${delimiter}${env.PATH ?? ""}`;
  }
  run("cargo", ["deny", "--locked", "check", "advisories"], { cwd: rootDir, env });
  return { ok: true };
}

export function checkParity(options = {}) {
  return runParityCheck(options);
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const parsed = {
    command,
    rootDir: DEFAULT_ROOT,
    lockfilePath: DEFAULT_LOCKFILE,
    parityPath: null,
    binDir: process.env.QUALITY_TOOLS_BIN_DIR
      ? resolve(process.env.QUALITY_TOOLS_BIN_DIR)
      : DEFAULT_BIN_DIR,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--root") {
      const value = rest[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --root");
      parsed.rootDir = resolve(value);
      index += 1;
    } else if (arg === "--lockfile") {
      const value = rest[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --lockfile");
      parsed.lockfilePath = resolve(value);
      index += 1;
    } else if (arg === "--parity") {
      const value = rest[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --parity");
      parsed.parityPath = resolve(value);
      index += 1;
    } else if (arg === "--bin-dir") {
      const value = rest[index + 1];
      if (!value || value.startsWith("-")) throw new Error("Missing value for option --bin-dir");
      parsed.binDir = resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!parsed.parityPath) {
    parsed.parityPath = join(parsed.rootDir, DEFAULT_PARITY_MANIFEST);
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.command === "source") {
      const result = checkSource({ rootDir: args.rootDir });
      console.log(
        `Source quality checks passed (${result.checkedRustFiles} Rust files <= ${MAX_RUST_LINES} lines, ${result.checkedFfiFiles} FFI files wildcard-free).`,
      );
    } else if (args.command === "dependencies") {
      checkDependencies({ rootDir: args.rootDir });
      console.log("Dependency boundary checks passed.");
    } else if (args.command === "lint") {
      const result = checkLint({ rootDir: args.rootDir });
      console.log(`Workspace Clippy lint passed across ${result.checkedTargets} targets.`);
    } else if (args.command === "advisories") {
      checkAdvisories({ rootDir: args.rootDir, binDir: args.binDir });
      console.log("RustSec advisory check passed.");
    } else if (args.command === "parity") {
      const result = checkParity({
        rootDir: args.rootDir,
        lockfilePath: args.lockfilePath,
        parityPath: args.parityPath,
      });
      console.log(
        `Bidirectional API parity passed (${result.stats.mappedCount} mapped, ${result.stats.rustOnlyCount} rust_only, ${result.stats.ffiCount} FFI symbols, toolchain ${result.toolchain}).`,
      );
    } else if (args.command === "all") {
      const sourceRes = checkSource({ rootDir: args.rootDir });
      checkDependencies({ rootDir: args.rootDir });
      const lintRes = checkLint({ rootDir: args.rootDir });
      checkAdvisories({ rootDir: args.rootDir, binDir: args.binDir });
      const parityRes = checkParity({
        rootDir: args.rootDir,
        lockfilePath: args.lockfilePath,
        parityPath: args.parityPath,
      });
      console.log(
        `All quality checks passed (${sourceRes.checkedRustFiles} files, ${lintRes.checkedTargets} lint targets, ${parityRes.stats.mappedCount} mapped + ${parityRes.stats.rustOnlyCount} rust_only symbols).`,
      );
    } else {
      throw new Error(
        "Usage: check.mjs <source|dependencies|lint|advisories|parity|all> [--root <dir>] [--lockfile <path>] [--parity <path>] [--bin-dir <dir>]",
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
