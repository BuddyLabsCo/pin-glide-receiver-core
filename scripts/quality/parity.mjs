import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ROOT, runCommand, stripRustCommentsAndStrings } from "./common.mjs";
import { DEFAULT_LOCKFILE, loadToolsLock } from "./install-tools.mjs";

export { DEFAULT_ROOT };
export const DEFAULT_PARITY_MANIFEST = "crates/receiver-core-ffi/api-parity.json";

export const APPROVED_RUST_ONLY_SYMBOLS = new Set([
  "storage::stage_json",
  "storage::replace_json",
  "Storage::from_fns",
  "Commands::update_session",
  "LatestOtp::with_current",
  "Service::with_trusted_root",
  "PairingSettings.test_code",
]);

function compareCanonicalPaths(left, right) {
  const leftDepth = left.split("::").length;
  const rightDepth = right.split("::").length;
  if (leftDepth !== rightDepth) return leftDepth - rightDepth;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function uniffiTraitsForItem(item, index, paths) {
  const implIds = item.inner.struct?.impls ?? item.inner.enum?.impls ?? [];
  const found = new Set();
  for (const implId of implIds) {
    const traitRef = index[implId]?.inner?.impl?.trait;
    if (!traitRef) continue;
    const resolved = traitRef.id !== undefined ? paths?.[traitRef.id]?.path : null;
    if (Array.isArray(resolved)) {
      if (resolved[0] !== "uniffi_core") continue;
      found.add(resolved[resolved.length - 1]);
    }
  }
  return found;
}

function hasUniffiExportAttribute(rootDir, span, fileCache) {
  if (!rootDir || !span?.filename || !Array.isArray(span.begin)) {
    return false;
  }
  const fullPath = join(rootDir, span.filename);
  if (!existsSync(fullPath)) {
    return false;
  }
  let lines = fileCache.get(fullPath);
  if (!lines) {
    const raw = readFileSync(fullPath, "utf8").replace(/\r\n/g, "\n");
    lines = stripRustCommentsAndStrings(raw).split("\n");
    fileCache.set(fullPath, lines);
  }
  const startLineIndex = span.begin[0] - 1;
  if (startLineIndex >= 0 && startLineIndex < lines.length) {
    if (/#\[\s*uniffi::export\b/.test(lines[startLineIndex])) {
      return true;
    }
  }
  let insideBlockAttr = 0;
  for (let lineIdx = startLineIndex - 1; lineIdx >= 0; lineIdx -= 1) {
    const trimmed = lines[lineIdx].trim();
    if (trimmed === "") {
      continue;
    }
    if (/#\[\s*uniffi::export\b/.test(trimmed)) {
      return true;
    }
    if (trimmed.startsWith("#[")) {
      insideBlockAttr = Math.max(0, insideBlockAttr - 1);
      continue;
    }
    if (trimmed.endsWith("]")) {
      insideBlockAttr += 1;
      continue;
    }
    if (insideBlockAttr > 0) {
      continue;
    }
    break;
  }
  return false;
}

export function extractPublicApi(
  rustdocJson,
  { uniffiExportOnly = false, rootDir = null, verifyUniffiAttributes = false } = {},
) {
  if (!rustdocJson || rustdocJson.root === undefined || !rustdocJson.index) {
    throw new Error("Invalid rustdoc JSON: missing root or index");
  }
  const index = rustdocJson.index;
  const paths = rustdocJson.paths ?? {};
  const canonicalPathById = new Map();
  const externalReexports = new Map();
  const visitedModules = new Set();

  function recordCandidate(itemId, path) {
    const existing = canonicalPathById.get(itemId);
    if (!existing || compareCanonicalPaths(path, existing) < 0) {
      canonicalPathById.set(itemId, path);
    }
  }

  function walkModule(modId, prefix) {
    const visitKey = `${modId}:${prefix}`;
    if (visitedModules.has(visitKey)) return;
    visitedModules.add(visitKey);

    const modItem = index[modId];
    if (!modItem?.inner?.module) return;
    for (const childId of modItem.inner.module.items ?? []) {
      const child = index[childId];
      if (!child || child.visibility !== "public") continue;
      if (child.inner?.use) {
        const useInfo = child.inner.use;
        const target = index[useInfo.id];
        if (!target) {
          if (!uniffiExportOnly && !useInfo.is_glob && useInfo.name) {
            const externalPath = paths[useInfo.id];
            if (externalPath) {
              const exposed = prefix ? `${prefix}::${useInfo.name}` : useInfo.name;
              externalReexports.set(exposed, {
                kind: externalPath.kind ?? "external",
                name: exposed,
              });
            }
          }
          continue;
        }
        if (useInfo.is_glob && target.inner?.module) {
          walkModule(target.id, prefix);
        } else {
          walkItem(target, prefix, useInfo.name);
        }
      } else {
        walkItem(child, prefix, child.name);
      }
    }
  }

  function walkItem(item, prefix, exposedName) {
    if (!exposedName) return;
    const path = prefix ? `${prefix}::${exposedName}` : exposedName;
    if (item.inner?.module) {
      walkModule(item.id, path);
      return;
    }
    recordCandidate(item.id, path);
  }

  walkModule(rustdocJson.root, "");

  const symbols = new Map();
  const fileCache = new Map();

  function collectInherentMembers(path, implIds) {
    for (const implId of implIds ?? []) {
      const implItem = index[implId];
      if (!implItem?.inner?.impl || implItem.inner.impl.trait) continue;
      if (
        uniffiExportOnly &&
        verifyUniffiAttributes &&
        !hasUniffiExportAttribute(rootDir, implItem.span, fileCache)
      ) {
        continue;
      }
      for (const memberId of implItem.inner.impl.items ?? []) {
        const member = index[memberId];
        if (!member || member.visibility !== "public" || !member.name) continue;
        if (member.inner?.function) {
          symbols.set(`${path}::${member.name}`, {
            kind: "method",
            name: `${path}::${member.name}`,
          });
        } else if (member.inner?.assoc_const) {
          symbols.set(`${path}::${member.name}`, {
            kind: "const",
            name: `${path}::${member.name}`,
          });
        }
      }
    }
  }

  const orderedEntries = [...canonicalPathById.entries()].sort(([, left], [, right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  for (const [itemId, path] of orderedEntries) {
    const item = index[itemId];
    if (!item?.inner) continue;

    if (item.inner.struct) {
      let includeStructFields = true;
      if (uniffiExportOnly) {
        const uniffiTraits = uniffiTraitsForItem(item, index, paths);
        if (!uniffiTraits.has("TypeId") && !uniffiTraits.has("FfiConverter")) {
          continue;
        }
        // Only UniFFI Records (which implement FfiConverter) expose struct fields; Objects do not.
        includeStructFields = uniffiTraits.has("FfiConverter");
      }
      symbols.set(path, { kind: "struct", name: path });
      const structInner = item.inner.struct;
      if (includeStructFields) {
        if (structInner.kind?.plain) {
          for (const fieldId of structInner.kind.plain.fields ?? []) {
            const field = index[fieldId];
            if (field && field.visibility === "public" && field.name) {
              symbols.set(`${path}.${field.name}`, {
                kind: "field",
                name: `${path}.${field.name}`,
              });
            }
          }
        } else if (Array.isArray(structInner.kind?.tuple)) {
          structInner.kind.tuple.forEach((fieldId, idx) => {
            if (fieldId === null || fieldId === undefined) return;
            const field = index[fieldId];
            if (field && field.visibility === "public") {
              symbols.set(`${path}.${idx}`, { kind: "field", name: `${path}.${idx}` });
            }
          });
        }
      }
      collectInherentMembers(path, structInner.impls);
    } else if (item.inner.enum) {
      if (uniffiExportOnly) {
        const uniffiTraits = uniffiTraitsForItem(item, index, paths);
        if (!uniffiTraits.has("TypeId") && !uniffiTraits.has("FfiConverter")) {
          continue;
        }
      }
      symbols.set(path, { kind: "enum", name: path });
      const enumInner = item.inner.enum;
      for (const variantId of enumInner.variants ?? []) {
        const variant = index[variantId];
        if (variant?.name) {
          symbols.set(`${path}::${variant.name}`, {
            kind: "variant",
            name: `${path}::${variant.name}`,
          });
        }
      }
      collectInherentMembers(path, enumInner.impls);
    } else if (item.inner.trait) {
      if (
        uniffiExportOnly &&
        verifyUniffiAttributes &&
        !hasUniffiExportAttribute(rootDir, item.span, fileCache)
      ) {
        continue;
      }
      symbols.set(path, { kind: "trait", name: path });
      for (const memberId of item.inner.trait.items ?? []) {
        const member = index[memberId];
        if (member?.inner?.function && member.name) {
          symbols.set(`${path}::${member.name}`, {
            kind: "trait_method",
            name: `${path}::${member.name}`,
          });
        }
      }
    } else if (item.inner.function) {
      if (
        uniffiExportOnly &&
        verifyUniffiAttributes &&
        !hasUniffiExportAttribute(rootDir, item.span, fileCache)
      ) {
        continue;
      }
      symbols.set(path, { kind: "function", name: path });
    } else if (!uniffiExportOnly && item.inner.type_alias) {
      symbols.set(path, { kind: "type_alias", name: path });
    } else if (!uniffiExportOnly && (item.inner.constant || item.inner.static)) {
      symbols.set(path, { kind: "constant", name: path });
    }
  }

  for (const [exposed, meta] of [...externalReexports.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    if (!symbols.has(exposed)) {
      symbols.set(exposed, meta);
    }
  }

  return symbols;
}

export function validateParityManifestSchema(
  parityManifest,
  approvedRustOnly = APPROVED_RUST_ONLY_SYMBOLS,
) {
  const errors = [];
  if (!parityManifest || typeof parityManifest !== "object" || Array.isArray(parityManifest)) {
    return { ok: false, errors: ["api-parity.json must be a JSON object"] };
  }
  if (parityManifest.schema_version !== 1) {
    errors.push(
      `api-parity.json schema_version must be 1, found ${String(parityManifest.schema_version)}`,
    );
  }
  const mapped = parityManifest.mapped;
  const rustOnly = parityManifest.rust_only;
  if (!mapped || typeof mapped !== "object" || Array.isArray(mapped)) {
    errors.push("api-parity.json must contain a mapped object");
  }
  if (!rustOnly || typeof rustOnly !== "object" || Array.isArray(rustOnly)) {
    errors.push("api-parity.json must contain a rust_only object");
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  for (const [coreSymbol, ffiTarget] of Object.entries(mapped)) {
    if (Object.prototype.hasOwnProperty.call(rustOnly, coreSymbol)) {
      errors.push(`Symbol "${coreSymbol}" cannot appear in both mapped and rust_only`);
    }
    if (typeof ffiTarget !== "string" || !ffiTarget.trim()) {
      errors.push(`Mapped symbol "${coreSymbol}" must map to a non-empty FFI symbol name`);
    }
  }

  for (const [coreSymbol, entry] of Object.entries(rustOnly)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`rust_only entry "${coreSymbol}" must be an object with a non-empty reason`);
    } else if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      errors.push(`rust_only entry "${coreSymbol}" is missing a non-empty reason`);
    }
    if (!approvedRustOnly.has(coreSymbol)) {
      errors.push(
        `Unapproved rust_only symbol "${coreSymbol}" is not in the approved Rust-Host allowlist`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

export function verifyParity({
  coreSymbols,
  ffiSymbols,
  parityManifest,
  approvedRustOnly = APPROVED_RUST_ONLY_SYMBOLS,
}) {
  const schema = validateParityManifestSchema(parityManifest, approvedRustOnly);
  if (
    !parityManifest ||
    typeof parityManifest !== "object" ||
    Array.isArray(parityManifest) ||
    !parityManifest.mapped ||
    typeof parityManifest.mapped !== "object" ||
    Array.isArray(parityManifest.mapped) ||
    !parityManifest.rust_only ||
    typeof parityManifest.rust_only !== "object" ||
    Array.isArray(parityManifest.rust_only)
  ) {
    return {
      ok: false,
      errors: schema.errors,
      stats: {
        coreCount: coreSymbols.size,
        ffiCount: ffiSymbols.size,
        mappedCount: 0,
        rustOnlyCount: 0,
      },
    };
  }

  const errors = [...schema.errors];
  const mapped = parityManifest.mapped;
  const rustOnly = parityManifest.rust_only;
  const mappedEntries = Object.entries(mapped);
  const rustOnlyEntries = Object.entries(rustOnly);

  for (const [coreSymbol, ffiTarget] of mappedEntries) {
    if (!coreSymbols.has(coreSymbol)) {
      errors.push(`Stale mapped symbol "${coreSymbol}" does not exist in receiver-core public API`);
    }
    if (typeof ffiTarget === "string" && ffiTarget.trim() && !ffiSymbols.has(ffiTarget)) {
      errors.push(
        `Stale or missing FFI target "${ffiTarget}" for mapped symbol "${coreSymbol}" in receiver-core-ffi exported UniFFI surface`,
      );
    }
  }

  for (const [coreSymbol] of rustOnlyEntries) {
    if (!coreSymbols.has(coreSymbol)) {
      errors.push(
        `Stale rust_only symbol "${coreSymbol}" does not exist in receiver-core public API`,
      );
    }
  }

  for (const coreSymbol of [...coreSymbols.keys()].sort()) {
    const inMapped = Object.prototype.hasOwnProperty.call(mapped, coreSymbol);
    const inRustOnly = Object.prototype.hasOwnProperty.call(rustOnly, coreSymbol);
    if (!inMapped && !inRustOnly) {
      errors.push(
        `Unmapped public receiver-core symbol "${coreSymbol}" (${coreSymbols.get(coreSymbol).kind}) is missing from api-parity.json`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      coreCount: coreSymbols.size,
      ffiCount: ffiSymbols.size,
      mappedCount: mappedEntries.length,
      rustOnlyCount: rustOnlyEntries.length,
    },
  };
}

export function runParityCheck({
  rootDir = DEFAULT_ROOT,
  lockfilePath = DEFAULT_LOCKFILE,
  parityPath = join(rootDir, DEFAULT_PARITY_MANIFEST),
  targetDir = join(rootDir, "target", "rustdoc-json"),
  run = runCommand,
} = {}) {
  const lock = loadToolsLock(lockfilePath);
  const toolchain = lock.rustdocNightly.toolchain;

  run(
    "cargo",
    [
      `+${toolchain}`,
      "doc",
      "--locked",
      "--no-deps",
      "--lib",
      "--target-dir",
      targetDir,
      "-p",
      "receiver-core",
      "-p",
      "receiver-core-ffi",
    ],
    {
      cwd: rootDir,
      env: {
        ...process.env,
        RUSTDOCFLAGS: "-Z unstable-options --output-format json",
      },
    },
  );

  const coreDocPath = join(targetDir, "doc", "receiver_core.json");
  const ffiDocPath = join(targetDir, "doc", "receiver_core_ffi.json");
  const coreDoc = JSON.parse(readFileSync(coreDocPath, "utf8"));
  const ffiDoc = JSON.parse(readFileSync(ffiDocPath, "utf8"));
  const parityManifest = JSON.parse(readFileSync(parityPath, "utf8"));

  const coreSymbols = extractPublicApi(coreDoc, { uniffiExportOnly: false });
  const ffiSymbols = extractPublicApi(ffiDoc, {
    uniffiExportOnly: true,
    rootDir,
    verifyUniffiAttributes: true,
  });

  const result = verifyParity({ coreSymbols, ffiSymbols, parityManifest });
  if (!result.ok) {
    throw new Error(
      `Bidirectional API parity check failed (${result.errors.length} issue(s)):\n${result.errors.map((err) => `- ${err}`).join("\n")}`,
    );
  }
  return { toolchain, ...result };
}
