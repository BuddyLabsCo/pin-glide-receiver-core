import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  APPROVED_RUST_ONLY_SYMBOLS,
  DEFAULT_PARITY_MANIFEST,
  DEFAULT_ROOT,
  extractPublicApi,
  verifyParity,
} from "./parity.mjs";

function makeCoreRustdocFixture({ extraMethod = false } = {}) {
  const index = {
    1: {
      id: 1,
      name: "receiver_core",
      visibility: "public",
      inner: { module: { items: [2, 3, 10, 20, 30, 40, 50] } },
    },
    // Re-export Storage at root AND expose storage module to verify canonical deduplication
    2: {
      id: 2,
      name: null,
      visibility: "public",
      inner: { use: { name: "Storage", id: 31, is_glob: false } },
    },
    3: {
      id: 3,
      name: "storage",
      visibility: "public",
      inner: { module: { items: [31, 32] } },
    },
    10: {
      id: 10,
      name: "Core",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [11] } },
    },
    11: {
      id: 11,
      name: null,
      visibility: "default",
      inner: { impl: { trait: null, items: extraMethod ? [12, 13] : [12] } },
    },
    12: {
      id: 12,
      name: "start",
      visibility: "public",
      inner: { function: {} },
    },
    13: {
      id: 13,
      name: "new_unmapped_api",
      visibility: "public",
      inner: { function: {} },
    },
    20: {
      id: 20,
      name: "Status",
      visibility: "public",
      inner: { enum: { variants: [21, 22], impls: [] } },
    },
    21: { id: 21, name: "Ready", visibility: "public", inner: { variant: {} } },
    22: { id: 22, name: "Stopped", visibility: "public", inner: { variant: {} } },
    30: {
      id: 30,
      name: "Snapshot",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [35] } }, impls: [] } },
    },
    35: { id: 35, name: "status", visibility: "public", inner: { struct_field: {} } },
    31: {
      id: 31,
      name: "Storage",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [33] } },
    },
    32: {
      id: 32,
      name: "stage_json",
      visibility: "public",
      inner: { function: {} },
    },
    33: {
      id: 33,
      name: null,
      visibility: "default",
      inner: { impl: { trait: null, items: [34] } },
    },
    34: {
      id: 34,
      name: "from_fns",
      visibility: "public",
      inner: { function: {} },
    },
    40: {
      id: 40,
      name: "SecretProtector",
      visibility: "public",
      inner: { trait: { items: [41] } },
    },
    41: { id: 41, name: "protect", visibility: "public", inner: { function: {} } },
    50: {
      id: 50,
      name: "CustomModel",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [51] } },
    },
    51: {
      id: 51,
      name: null,
      visibility: "default",
      inner: { impl: { trait: null, items: [52] } },
    },
    52: { id: 52, name: "is_configured", visibility: "public", inner: { function: {} } },
  };
  return { root: 1, index };
}

function makeFfiRustdocFixture({
  dropStoppedVariant = false,
  omitCoreExportAttr = false,
  omitStatusTypeId = false,
} = {}) {
  const index = {
    1: {
      id: 1,
      name: "receiver_core_ffi",
      visibility: "public",
      inner: { module: { items: [10, 20, 30, 40, 50, 51] } },
    },
    10: {
      id: 10,
      name: "Core",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [11, 100] } },
    },
    11: {
      id: 11,
      name: null,
      visibility: "default",
      span: { filename: "src/lib.rs", begin: [omitCoreExportAttr ? 20 : 4, 1], end: [6, 2] },
      inner: { impl: { trait: null, items: [12] } },
    },
    12: { id: 12, name: "start", visibility: "public", inner: { function: {} } },
    100: { id: 100, name: null, inner: { impl: { trait: { path: "TypeId" }, items: [] } } },
    20: {
      id: 20,
      name: "Status",
      visibility: "public",
      inner: {
        enum: {
          variants: dropStoppedVariant ? [21] : [21, 22],
          impls: omitStatusTypeId ? [] : [200],
        },
      },
    },
    21: { id: 21, name: "Ready", visibility: "public", inner: { variant: {} } },
    22: { id: 22, name: "Stopped", visibility: "public", inner: { variant: {} } },
    200: { id: 200, name: null, inner: { impl: { trait: { path: "FfiConverter" }, items: [] } } },
    30: {
      id: 30,
      name: "Snapshot",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [35] } }, impls: [300] } },
    },
    35: { id: 35, name: "status", visibility: "public", inner: { struct_field: {} } },
    300: { id: 300, name: null, inner: { impl: { trait: { path: "TypeId" }, items: [] } } },
    40: {
      id: 40,
      name: "SecretProtector",
      visibility: "public",
      span: { filename: "src/lib.rs", begin: [8, 1], end: [8, 27] },
      inner: { trait: { items: [41] } },
    },
    41: { id: 41, name: "protect", visibility: "public", inner: { function: {} } },
    50: {
      id: 50,
      name: "CustomModel",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [500] } },
    },
    500: { id: 500, name: null, inner: { impl: { trait: { path: "TypeId" }, items: [] } } },
    51: {
      id: 51,
      name: "custom_model_is_configured",
      visibility: "public",
      span: { filename: "src/lib.rs", begin: [13, 1], end: [15, 2] },
      inner: { function: {} },
    },
  };
  return { root: 1, index };
}

function makeBaseParityManifest() {
  return {
    schema_version: 1,
    mapped: {
      Core: "Core",
      "Core::start": "Core::start",
      CustomModel: "CustomModel",
      "CustomModel::is_configured": "custom_model_is_configured",
      SecretProtector: "SecretProtector",
      "SecretProtector::protect": "SecretProtector::protect",
      Snapshot: "Snapshot",
      "Snapshot.status": "Snapshot.status",
      Status: "Status",
      "Status::Ready": "Status::Ready",
      "Status::Stopped": "Status::Stopped",
      Storage: "Core::start",
    },
    rust_only: {
      "Storage::from_fns": {
        reason: "Rust-Host convenience constructor accepting function pointers.",
      },
      "storage::stage_json": {
        reason: "Rust-Host atomic JSON staging helper returning NamedTempFile.",
      },
    },
  };
}

function writeFfiStubSource(dir) {
  const file = join(dir, "src/lib.rs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      "uniffi::setup_scaffolding!();", // 1
      "", // 2
      "#[uniffi::export]", // 3
      "impl Core {", // 4
      "    pub fn start() {}", // 5
      "}", // 6
      "", // 7
      "#[uniffi::export(foreign)]", // 8
      "pub trait SecretProtector {", // 9
      "    fn protect(&self);", // 10
      "}", // 11
      "#[uniffi::export]", // 12
      "pub fn custom_model_is_configured() -> bool {", // 13
      "    true", // 14
      "}", // 15
      "", // 16
      "", // 17
      "", // 18
      "// no export attr here", // 19
      "impl Core {}", // 20
    ].join("\n") + "\n",
  );
}

test("bidirectional parity passes on matched Core <-> api-parity.json <-> FFI UniFFI surface", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-parity-ok-"));
  try {
    writeFfiStubSource(dir);
    const coreSymbols = extractPublicApi(makeCoreRustdocFixture());
    const ffiSymbols = extractPublicApi(makeFfiRustdocFixture(), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });

    // Storage is deduplicated to root canonical path (not duplicated under storage::Storage).
    assert.equal(coreSymbols.has("Storage"), true);
    assert.equal(coreSymbols.has("storage::Storage"), false);
    assert.equal(coreSymbols.has("storage::stage_json"), true);

    const res = verifyParity({
      coreSymbols,
      ffiSymbols,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(res.ok, true, res.errors.join("\n"));
    assert.equal(res.stats.mappedCount, 12);
    assert.equal(res.stats.rustOnlyCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bidirectional parity rejects unmapped Core API, stale FFI targets, missing UniFFI exports, and invalid rust_only entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-parity-neg-"));
  try {
    writeFfiStubSource(dir);
    const baseCore = extractPublicApi(makeCoreRustdocFixture());
    const baseFfi = extractPublicApi(makeFfiRustdocFixture(), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });

    // 1. Unmapped new Core API
    const expandedCore = extractPublicApi(makeCoreRustdocFixture({ extraMethod: true }));
    const unmappedRes = verifyParity({
      coreSymbols: expandedCore,
      ffiSymbols: baseFfi,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(unmappedRes.ok, false);
    assert.ok(unmappedRes.errors.some((e) => /Unmapped public receiver-core symbol "Core::new_unmapped_api"/.test(e)));

    // 2. Stale mapped target missing from FFI
    const missingVariantFfi = extractPublicApi(makeFfiRustdocFixture({ dropStoppedVariant: true }), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });
    const staleFfiRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: missingVariantFfi,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(staleFfiRes.ok, false);
    assert.ok(
      staleFfiRes.errors.some((e) => /Stale or missing FFI target "Status::Stopped"/.test(e)),
    );

    // 3. Plain Rust pub struct/impl without UniFFI TypeId or #[uniffi::export] is rejected
    const unexportedImplFfi = extractPublicApi(makeFfiRustdocFixture({ omitCoreExportAttr: true }), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });
    const unexportedImplRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: unexportedImplFfi,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(unexportedImplRes.ok, false);
    assert.ok(
      unexportedImplRes.errors.some((e) => /Stale or missing FFI target "Core::start"/.test(e)),
    );

    const unexportedEnumFfi = extractPublicApi(makeFfiRustdocFixture({ omitStatusTypeId: true }), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });
    const unexportedEnumRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: unexportedEnumFfi,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(unexportedEnumRes.ok, false);
    assert.ok(unexportedEnumRes.errors.some((e) => /Stale or missing FFI target "Status"/.test(e)));

    // 4. Missing reason in rust_only
    const noReasonManifest = makeBaseParityManifest();
    noReasonManifest.rust_only["Storage::from_fns"] = { reason: "   " };
    const noReasonRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: baseFfi,
      parityManifest: noReasonManifest,
    });
    assert.equal(noReasonRes.ok, false);
    assert.ok(
      noReasonRes.errors.some((e) => /rust_only entry "Storage::from_fns" is missing a non-empty reason/.test(e)),
    );

    // 5. Unapproved symbol placed in rust_only
    const unapprovedManifest = makeBaseParityManifest();
    delete unapprovedManifest.mapped["Status::Stopped"];
    unapprovedManifest.rust_only["Status::Stopped"] = { reason: "trying to skip FFI" };
    const unapprovedRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: baseFfi,
      parityManifest: unapprovedManifest,
    });
    assert.equal(unapprovedRes.ok, false);
    assert.ok(
      unapprovedRes.errors.some((e) => /Unapproved rust_only symbol "Status::Stopped"/.test(e)),
    );

    // 6. Stale mapped Core symbol and duplicate mapped + rust_only symbol
    const staleCoreManifest = makeBaseParityManifest();
    staleCoreManifest.mapped["Ghost::method"] = "Core::start";
    staleCoreManifest.rust_only["Core::start"] = { reason: "duplicate" };
    const staleCoreRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: baseFfi,
      parityManifest: staleCoreManifest,
    });
    assert.equal(staleCoreRes.ok, false);
    assert.ok(staleCoreRes.errors.some((e) => /Stale mapped symbol "Ghost::method"/.test(e)));
    assert.ok(staleCoreRes.errors.some((e) => /cannot appear in both mapped and rust_only/.test(e)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live crates/receiver-core-ffi/api-parity.json adheres to schema and approved Rust-Only Allowlist", () => {
  const manifest = JSON.parse(
    readFileSync(join(DEFAULT_ROOT, DEFAULT_PARITY_MANIFEST), "utf8"),
  );
  assert.equal(manifest.schema_version, 1);
  assert.ok(Object.keys(manifest.mapped).length > 100);
  for (const [symbol, entry] of Object.entries(manifest.rust_only)) {
    assert.equal(
      APPROVED_RUST_ONLY_SYMBOLS.has(symbol),
      true,
      `Unexpected rust_only symbol: ${symbol}`,
    );
    assert.equal(typeof entry.reason, "string");
    assert.ok(entry.reason.trim().length > 0);
  }
});
