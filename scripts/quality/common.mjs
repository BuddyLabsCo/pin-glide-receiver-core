import { spawnSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DEFAULT_BIN_DIR = join(DEFAULT_ROOT, "target", "quality-tools", "bin");

export function resolveBinDir(env = process.env) {
  return env.QUALITY_TOOLS_BIN_DIR ? resolve(env.QUALITY_TOOLS_BIN_DIR) : DEFAULT_BIN_DIR;
}

export function requireOptionValue(argv, index, optionName, { allowEmpty = false } = {}) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-") || (!allowEmpty && value === "")) {
    throw new Error(`Missing value for option ${optionName}`);
  }
  return value;
}

export function prependPathEnv(baseEnv, directory, pathDelimiter = delimiter) {
  const env = { ...baseEnv };
  if (!directory) return env;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = env[pathKey];
  env[pathKey] = current ? `${directory}${pathDelimiter}${current}` : directory;
  return env;
}

export function runCommand(command, args, options = {}) {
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
        let j = i + 3;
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
