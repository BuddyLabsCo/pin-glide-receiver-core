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
  runParityCheck,
  validateParityManifestSchema,
  verifyParity,
} from "./parity.mjs";

function makeCoreRustdocFixture({
  extraMethod = false,
  includePrivateUse = false,
  includeExternalReexport = false,
} = {}) {
  const rootItems = [2, 3, 10, 20, 30, 40, 50];
  if (includePrivateUse) rootItems.push(60);
  if (includeExternalReexport) rootItems.push(61);

  const index = {
    1: {
      id: 1,
      name: "receiver_core",
      visibility: "public",
      inner: { module: { items: rootItems } },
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
    12: { id: 12, name: "start", visibility: "public", inner: { function: {} } },
    13: { id: 13, name: "new_unmapped_api", visibility: "public", inner: { function: {} } },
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
    32: { id: 32, name: "stage_json", visibility: "public", inner: { function: {} } },
    33: {
      id: 33,
      name: null,
      visibility: "default",
      inner: { impl: { trait: null, items: [34] } },
    },
    34: { id: 34, name: "from_fns", visibility: "public", inner: { function: {} } },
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
    60: {
      id: 60,
      name: null,
      visibility: "crate",
      inner: { use: { name: "PrivateAlias", id: 30, is_glob: false } },
    },
    61: {
      id: 61,
      name: null,
      visibility: "public",
      inner: { use: { name: "ExternalType", id: 999, is_glob: false } },
    },
  };
  const paths = {
    999: { crate_id: 2, path: ["other_crate", "ExternalType"], kind: "struct" },
  };
  return { root: 1, index, paths };
}

function makeFfiRustdocFixture({
  dropStoppedVariant = false,
  omitCoreExportAttr = false,
  commentFakeExportAttr = false,
  omitFreeFnExportAttr = false,
  omitStatusTypeId = false,
  fakeCrateTypeId = false,
  coreHasPublicField = false,
  snapshotIsObjectOnly = false,
} = {}) {
  const coreImplLine = commentFakeExportAttr ? 23 : omitCoreExportAttr ? 20 : 5;
  const freeFnLine = omitFreeFnExportAttr ? 26 : 16;

  const index = {
    1: {
      id: 1,
      name: "receiver_core_ffi",
      visibility: "public",
      inner: { module: { items: [10, 20, 30, 40, 50, 51] } },
    },
    // Core is a UniFFI Object (TypeId only, NO FfiConverter).
    10: {
      id: 10,
      name: "Core",
      visibility: "public",
      inner: {
        struct: {
          kind: { plain: { fields: coreHasPublicField ? [15] : [] } },
          impls: [11, 100],
        },
      },
    },
    15: { id: 15, name: "secret_field", visibility: "public", inner: { struct_field: {} } },
    11: {
      id: 11,
      name: null,
      visibility: "default",
      span: { filename: "src/lib.rs", begin: [coreImplLine, 1], end: [coreImplLine + 2, 2] },
      inner: { impl: { trait: null, items: [12] } },
    },
    12: { id: 12, name: "start", visibility: "public", inner: { function: {} } },
    100: {
      id: 100,
      name: null,
      inner: { impl: { trait: { path: "TypeId", id: 901 }, items: [] } },
    },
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
    200: {
      id: 200,
      name: null,
      inner: {
        impl: {
          trait: { path: "FfiConverter", id: fakeCrateTypeId ? 999 : 902 },
          items: [],
        },
      },
    },
    // Snapshot is a UniFFI Record (FfiConverter + TypeId) unless snapshotIsObjectOnly is set.
    30: {
      id: 30,
      name: "Snapshot",
      visibility: "public",
      inner: {
        struct: {
          kind: { plain: { fields: [35] } },
          impls: snapshotIsObjectOnly ? [301] : [300, 301],
        },
      },
    },
    35: { id: 35, name: "status", visibility: "public", inner: { struct_field: {} } },
    300: {
      id: 300,
      name: null,
      inner: { impl: { trait: { path: "FfiConverter", id: 902 }, items: [] } },
    },
    301: {
      id: 301,
      name: null,
      inner: { impl: { trait: { path: "TypeId", id: 901 }, items: [] } },
    },
    40: {
      id: 40,
      name: "SecretProtector",
      visibility: "public",
      span: { filename: "src/lib.rs", begin: [11, 1], end: [11, 27] },
      inner: { trait: { items: [41] } },
    },
    41: { id: 41, name: "protect", visibility: "public", inner: { function: {} } },
    50: {
      id: 50,
      name: "CustomModel",
      visibility: "public",
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [500] } },
    },
    500: {
      id: 500,
      name: null,
      inner: { impl: { trait: { path: "FfiConverter", id: 902 }, items: [] } },
    },
    51: {
      id: 51,
      name: "custom_model_is_configured",
      visibility: "public",
      span: { filename: "src/lib.rs", begin: [freeFnLine, 1], end: [freeFnLine + 2, 2] },
      inner: { function: {} },
    },
  };
  const paths = {
    901: { crate_id: 1, path: ["uniffi_core", "ffi_converter_traits", "TypeId"], kind: "trait" },
    902: {
      crate_id: 1,
      path: ["uniffi_core", "ffi_converter_traits", "FfiConverter"],
      kind: "trait",
    },
    999: { crate_id: 2, path: ["fake_crate", "FfiConverter"], kind: "trait" },
  };
  return { root: 1, index, paths };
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
      "#[uniffi::export]", // 2
      "/** Block doc comment between attribute and impl */", // 3
      "// line doc", // 4
      "impl Core {", // 5
      "    pub fn start() {}", // 6
      "}", // 7
      "", // 8
      "/** Foreign trait doc */", // 9
      "#[uniffi::export(foreign)]", // 10
      "pub trait SecretProtector {", // 11
      "    fn protect(&self);", // 12
      "}", // 13
      "#[uniffi::export]", // 14
      "/** free fn doc */", // 15
      "pub fn custom_model_is_configured() -> bool {", // 16
      "    true", // 17
      "}", // 18
      "// no export attr here", // 19
      "impl Core {}", // 20
      "", // 21
      "", // 22
      "impl Core { // #[uniffi::export]", // 23
      "    pub fn start() {}", // 24
      "}", // 25
      "pub fn unexported_helper() -> bool { false }", // 26
    ].join("\n") + "\n",
  );
}

test("bidirectional parity passes on matched Core <-> api-parity.json <-> FFI UniFFI surface and ignores private use & Object fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-parity-ok-"));
  try {
    writeFfiStubSource(dir);
    const coreSymbols = extractPublicApi(makeCoreRustdocFixture({ includePrivateUse: true }));
    const ffiSymbols = extractPublicApi(makeFfiRustdocFixture({ coreHasPublicField: true }), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });

    // Storage is deduplicated to root canonical path; private use aliases are ignored.
    assert.equal(coreSymbols.has("Storage"), true);
    assert.equal(coreSymbols.has("storage::Storage"), false);
    assert.equal(coreSymbols.has("PrivateAlias"), false);
    assert.equal(coreSymbols.has("storage::stage_json"), true);

    // UniFFI Object public fields are NOT exported over FFI; Record fields ARE exported.
    assert.equal(ffiSymbols.has("Core.secret_field"), false);
    assert.equal(ffiSymbols.has("Snapshot.status"), true);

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

test("bidirectional parity rejects unmapped Core API, external re-exports, fake/missing UniFFI exports, and invalid rust_only entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-parity-neg-"));
  try {
    writeFfiStubSource(dir);
    const baseCore = extractPublicApi(makeCoreRustdocFixture());
    const baseFfi = extractPublicApi(makeFfiRustdocFixture(), {
      uniffiExportOnly: true,
      rootDir: dir,
      verifyUniffiAttributes: true,
    });

    // 1. Unmapped new Core API & external pub use re-export
    const expandedCore = extractPublicApi(
      makeCoreRustdocFixture({ extraMethod: true, includeExternalReexport: true }),
    );
    const unmappedRes = verifyParity({
      coreSymbols: expandedCore,
      ffiSymbols: baseFfi,
      parityManifest: makeBaseParityManifest(),
    });
    assert.equal(unmappedRes.ok, false);
    assert.ok(
      unmappedRes.errors.some((e) =>
        /Unmapped public receiver-core symbol "Core::new_unmapped_api"/.test(e),
      ),
    );
    assert.ok(
      unmappedRes.errors.some((e) =>
        /Unmapped public receiver-core symbol "ExternalType"/.test(e),
      ),
    );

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

    // 3. Plain Rust impl, commented fake #[uniffi::export], unexported free fn, non-uniffi_core trait, and Object-only struct fields all fail
    for (const [fixtureOpts, expectedTarget] of [
      [{ omitCoreExportAttr: true }, "Core::start"],
      [{ commentFakeExportAttr: true }, "Core::start"],
      [{ omitFreeFnExportAttr: true }, "custom_model_is_configured"],
      [{ omitStatusTypeId: true }, "Status"],
      [{ fakeCrateTypeId: true }, "Status"],
      [{ snapshotIsObjectOnly: true }, "Snapshot.status"],
    ]) {
      const badFfi = extractPublicApi(makeFfiRustdocFixture(fixtureOpts), {
        uniffiExportOnly: true,
        rootDir: dir,
        verifyUniffiAttributes: true,
      });
      const res = verifyParity({
        coreSymbols: baseCore,
        ffiSymbols: badFfi,
        parityManifest: makeBaseParityManifest(),
      });
      assert.equal(res.ok, false, `Expected failure for ${JSON.stringify(fixtureOpts)}`);
      assert.ok(
        res.errors.some((e) => e.includes(`Stale or missing FFI target "${expectedTarget}"`)),
        `Expected target "${expectedTarget}" error, got: ${res.errors.join("; ")}`,
      );
    }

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
      noReasonRes.errors.some((e) =>
        /rust_only entry "Storage::from_fns" is missing a non-empty reason/.test(e),
      ),
    );

    // 5. Unapproved symbol placed in rust_only (including ReceiverRegistration::rename_sender)
    assert.equal(APPROVED_RUST_ONLY_SYMBOLS.has("ReceiverRegistration::rename_sender"), false);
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

    // 6. Stale mapped Core symbol, stale rust_only symbol, and duplicate mapped + rust_only symbol
    const staleManifest = makeBaseParityManifest();
    staleManifest.mapped["Ghost::method"] = "Core::start";
    staleManifest.rust_only["Commands::update_session"] = { reason: "removed from fixture core" };
    staleManifest.rust_only["Core::start"] = { reason: "duplicate" };
    const staleRes = verifyParity({
      coreSymbols: baseCore,
      ffiSymbols: baseFfi,
      parityManifest: staleManifest,
    });
    assert.equal(staleRes.ok, false);
    assert.ok(staleRes.errors.some((e) => /Stale mapped symbol "Ghost::method"/.test(e)));
    assert.ok(
      staleRes.errors.some((e) => /Stale rust_only symbol "Commands::update_session"/.test(e)),
    );
    assert.ok(staleRes.errors.some((e) => /cannot appear in both mapped and rust_only/.test(e)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runParityCheck invokes pinned nightly rustdoc JSON with exact flags and validates outputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "quality-parity-run-"));
  try {
    writeFfiStubSource(dir);
    const targetDir = join(dir, "rustdoc-out");
    const docDir = join(targetDir, "doc");
    mkdirSync(docDir, { recursive: true });
    writeFileSync(join(docDir, "receiver_core.json"), JSON.stringify(makeCoreRustdocFixture()));
    writeFileSync(join(docDir, "receiver_core_ffi.json"), JSON.stringify(makeFfiRustdocFixture()));
    const parityPath = join(dir, "api-parity.json");
    writeFileSync(parityPath, JSON.stringify(makeBaseParityManifest()));
    const lockfilePath = join(dir, "tools.lock.json");
    const dummySha = "a".repeat(64);
    writeFileSync(
      lockfilePath,
      JSON.stringify({
        cargoDeny: {
          version: "0.22.3",
          tag: "0.22.3",
          targets: {
            "linux-x64": {
              asset: "cargo-deny-linux.tar.gz",
              url: "https://example.invalid/linux.tar.gz",
              executable: "cargo-deny",
              sha256: dummySha,
            },
            "win32-x64": {
              asset: "cargo-deny-win.tar.gz",
              url: "https://example.invalid/win.tar.gz",
              executable: "cargo-deny.exe",
              sha256: dummySha,
            },
            "darwin-arm64": {
              asset: "cargo-deny-mac.tar.gz",
              url: "https://example.invalid/mac.tar.gz",
              executable: "cargo-deny",
              sha256: dummySha,
            },
          },
        },
        rustdocNightly: {
          toolchain: "nightly-2026-06-15",
          date: "2026-06-15",
          profile: "minimal",
        },
      }),
    );

    const calls = [];
    const result = runParityCheck({
      rootDir: dir,
      lockfilePath,
      parityPath,
      targetDir,
      run: (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
        return "";
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.toolchain, "nightly-2026-06-15");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "cargo");
    assert.deepEqual(calls[0].args, [
      "+nightly-2026-06-15",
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
    ]);
    assert.equal(calls[0].env.RUSTDOCFLAGS, "-Z unstable-options --output-format json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live crates/receiver-core-ffi/api-parity.json passes strict manifest schema validation", () => {
  const manifest = JSON.parse(
    readFileSync(join(DEFAULT_ROOT, DEFAULT_PARITY_MANIFEST), "utf8"),
  );
  const schema = validateParityManifestSchema(manifest);
  assert.equal(schema.ok, true, schema.errors.join("\n"));
  assert.equal(Object.keys(manifest.rust_only).length, APPROVED_RUST_ONLY_SYMBOLS.size);
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.mapped, "ReceiverRegistration::rename_sender"), true);
});
