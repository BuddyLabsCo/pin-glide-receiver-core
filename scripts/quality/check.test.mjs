import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  checkFfiWildcards,
  checkLineLimits,
  checkSource,
  countPhysicalLines,
  findFfiWildcardViolations,
  validateDependenciesMetadata,
} from "./check.mjs";

function writeRel(root, relPath, content) {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function makeValidMetadata(rootDir) {
  const ids = {
    core: "path+file:///repo/crates/receiver-core#0.1.0",
    ffi: "path+file:///repo/crates/receiver-core-ffi#0.1.0",
    http: "path+file:///repo/generated/http-client#1.0.4",
    wss: "path+file:///repo/generated/wss-models#1.0.4",
    reqwest: "registry+https://github.com/rust-lang/crates.io-index#reqwest@0.13.5",
    uniffi: "registry+https://github.com/rust-lang/crates.io-index#uniffi@0.33.0",
  };
  return {
    workspace_members: [ids.core, ids.ffi, ids.http, ids.wss],
    packages: [
      {
        id: ids.core,
        name: "receiver-core",
        manifest_path: join(rootDir, "crates/receiver-core/Cargo.toml"),
        features: { "development-transport": [], "test-support": [] },
        dependencies: [
          {
            name: "pin-glide-http",
            kind: null,
            source: null,
            uses_default_features: false,
            features: ["rustls"],
          },
          {
            name: "pin-glide-wss",
            kind: null,
            source: null,
            uses_default_features: true,
            features: [],
          },
          {
            name: "reqwest",
            kind: null,
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: false,
            features: ["rustls"],
          },
          {
            name: "tokio",
            kind: "dev",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: true,
            features: ["test-util"],
          },
        ],
      },
      {
        id: ids.ffi,
        name: "receiver-core-ffi",
        manifest_path: join(rootDir, "crates/receiver-core-ffi/Cargo.toml"),
        features: { "bindgen-cli": ["uniffi/cli"] },
        dependencies: [
          {
            name: "receiver-core",
            kind: null,
            source: null,
            uses_default_features: true,
            features: [],
          },
          {
            name: "uniffi",
            kind: null,
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: true,
            features: [],
          },
          {
            name: "tempfile",
            kind: "dev",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: true,
            features: [],
          },
        ],
      },
      {
        id: ids.http,
        name: "pin-glide-http",
        manifest_path: join(rootDir, "generated/http-client/Cargo.toml"),
        features: { rustls: ["reqwest/rustls"] },
        dependencies: [],
      },
      {
        id: ids.wss,
        name: "pin-glide-wss",
        manifest_path: join(rootDir, "generated/wss-models/Cargo.toml"),
        features: {},
        dependencies: [],
      },
      {
        id: ids.reqwest,
        name: "reqwest",
        manifest_path: "/cargo/reqwest/Cargo.toml",
        features: { rustls: [] },
        dependencies: [],
      },
      {
        id: ids.uniffi,
        name: "uniffi",
        manifest_path: "/cargo/uniffi/Cargo.toml",
        features: {},
        dependencies: [],
      },
    ],
    resolve: {
      nodes: [
        { id: ids.core, features: [], dependencies: [ids.http, ids.wss, ids.reqwest] },
        { id: ids.ffi, features: [], dependencies: [ids.core, ids.uniffi] },
        { id: ids.http, features: ["rustls"], dependencies: [ids.reqwest] },
        { id: ids.wss, features: [], dependencies: [] },
        { id: ids.reqwest, features: ["rustls"], dependencies: [] },
        { id: ids.uniffi, features: [], dependencies: [] },
      ],
    },
  };
}

test("countPhysicalLines and checkLineLimits enforce the 500 physical-line cap", () => {
  assert.equal(countPhysicalLines(""), 0);
  assert.equal(countPhysicalLines("a\nb\n"), 2);
  assert.equal(countPhysicalLines("a\r\nb\r\n"), 2);
  assert.equal(countPhysicalLines("a\nb"), 2);

  const dir = mkdtempSync(join(tmpdir(), "quality-lines-"));
  try {
    writeRel(dir, "crates/receiver-core/src/ok.rs", `${"fn f() {}\n".repeat(500)}`);
    writeRel(dir, "crates/receiver-core-ffi/src/ok.rs", "pub struct Ok;\n");
    const ok = checkLineLimits({ rootDir: dir });
    assert.equal(ok.ok, true);
    assert.equal(ok.checkedCount, 2);

    writeRel(dir, "crates/receiver-core/src/too_long.rs", `${"fn f() {}\n".repeat(501)}`);
    const fail = checkLineLimits({ rootDir: dir });
    assert.equal(fail.ok, false);
    assert.match(fail.violations[0], /crates\/receiver-core\/src\/too_long\.rs: 501 lines \(limit 500\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findFfiWildcardViolations allows exhaustive conversions and ranges while rejecting wildcards", () => {
  const cleanSource = `
    // Comment mentioning _ => and Foo { .. } must be ignored.
    /* Block comment /* nested _ => */ Foo { a, .. } */
    const DOC: &str = "match x { _ => (), Foo { .. } => () }";
    const RAW: &str = r#"Foo { a, .. } _ => ()"#;

    impl From<CoreEnum> for FfiEnum {
        fn from(value: CoreEnum) -> Self {
            match value {
                CoreEnum::A => Self::A,
                CoreEnum::B { x, y } => Self::B { x, y },
            }
        }
    }

    fn ranges(items: &[u8]) {
        for idx in 0..7 {
            let _ = &items[..idx];
            for j in 0..=idx {
                let _ = j;
            }
        }
    }
  `;
  assert.deepEqual(findFfiWildcardViolations(cleanSource, "clean.rs"), []);

  const matchWildcard = `
    match status {
        CoreStatus::Ready => FfiStatus::Ready,
        _ => FfiStatus::Disconnected,
    }
  `;
  const matchViolations = findFfiWildcardViolations(matchWildcard, "bad_match.rs");
  assert.equal(matchViolations.length, 1);
  assert.match(matchViolations[0], /bad_match\.rs:4: forbidden match wildcard/);

  const guardWildcard = `
    match status {
        _ if flag => FfiStatus::Ready,
    }
  `;
  assert.equal(findFfiWildcardViolations(guardWildcard, "guard.rs").length, 1);

  const structPatternWildcard = `
    let CoreSnapshot { delivery, .. } = snapshot;
  `;
  const structViolations = findFfiWildcardViolations(structPatternWildcard, "bad_struct.rs");
  assert.equal(structViolations.length, 1);
  assert.match(structViolations[0], /bad_struct\.rs:2: forbidden struct\/tuple wildcard/);

  const structUpdateWildcard = `
    let updated = FfiSnapshot { delivery, ..base };
  `;
  assert.equal(findFfiWildcardViolations(structUpdateWildcard, "update.rs").length, 1);

  const tupleWildcard = `
    match pair {
        Pair(first, ..) => first,
    }
  `;
  assert.equal(findFfiWildcardViolations(tupleWildcard, "tuple.rs").length, 1);

  const dir = mkdtempSync(join(tmpdir(), "quality-wildcards-"));
  try {
    writeRel(dir, "crates/receiver-core/src/lib.rs", "pub fn ok() {}\n");
    writeRel(dir, "crates/receiver-core-ffi/src/bad.rs", structPatternWildcard);
    const res = checkFfiWildcards({ rootDir: dir });
    assert.equal(res.ok, false);
    assert.throws(() => checkSource({ rootDir: dir, skipFmt: true }), /forbidden struct\/tuple wildcard/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateDependenciesMetadata accepts valid 4-member workspace and rejects forbidden graphs", () => {
  const rootDir = "/repo";
  const valid = validateDependenciesMetadata(makeValidMetadata(rootDir), { rootDir });
  assert.equal(valid.ok, true, valid.errors.join("\n"));

  // 1. native-tls package presence
  const withNativeTlsPkg = makeValidMetadata(rootDir);
  withNativeTlsPkg.packages.push({
    id: "registry#native-tls@0.2.14",
    name: "native-tls",
    manifest_path: "/cargo/native-tls/Cargo.toml",
    features: {},
    dependencies: [],
  });
  const nativeTlsPkgRes = validateDependenciesMetadata(withNativeTlsPkg, { rootDir });
  assert.equal(nativeTlsPkgRes.ok, false);
  assert.ok(nativeTlsPkgRes.errors.some((e) => /native-tls/.test(e)));

  // 2. native-tls feature enabled in resolved node
  const withNativeTlsFeat = makeValidMetadata(rootDir);
  withNativeTlsFeat.resolve.nodes.find((n) => n.id.includes("reqwest")).features.push("native-tls");
  const nativeTlsFeatRes = validateDependenciesMetadata(withNativeTlsFeat, { rootDir });
  assert.equal(nativeTlsFeatRes.ok, false);
  assert.ok(nativeTlsFeatRes.errors.some((e) => /native-tls/.test(e)));

  // 3. receiver-core -> uniffi (direct and transitive)
  const coreDependsUniffi = makeValidMetadata(rootDir);
  coreDependsUniffi.packages
    .find((p) => p.name === "receiver-core")
    .dependencies.push({
      name: "uniffi",
      kind: null,
      source: "registry+https://github.com/rust-lang/crates.io-index",
      uses_default_features: true,
      features: [],
    });
  coreDependsUniffi.resolve.nodes
    .find((n) => n.id.includes("receiver-core#"))
    .dependencies.push("registry+https://github.com/rust-lang/crates.io-index#uniffi@0.33.0");
  const coreUniffiRes = validateDependenciesMetadata(coreDependsUniffi, { rootDir });
  assert.equal(coreUniffiRes.ok, false);
  assert.ok(coreUniffiRes.errors.some((e) => /receiver-core must never depend on "uniffi"/.test(e)));
  assert.ok(coreUniffiRes.errors.some((e) => /transitively depends on forbidden crate "uniffi"/.test(e)));

  // 4. receiver-core-ffi -> pin-glide-http
  const ffiDependsHttp = makeValidMetadata(rootDir);
  ffiDependsHttp.packages
    .find((p) => p.name === "receiver-core-ffi")
    .dependencies.push({
      name: "pin-glide-http",
      kind: null,
      source: null,
      uses_default_features: false,
      features: ["rustls"],
    });
  const ffiHttpRes = validateDependenciesMetadata(ffiDependsHttp, { rootDir });
  assert.equal(ffiHttpRes.ok, false);
  assert.ok(
    ffiHttpRes.errors.some((e) => /receiver-core-ffi must never depend directly on "pin-glide-http"/.test(e)),
  );

  // 5. receiver-core-ffi forwarding development-transport or test-support
  const ffiDevTransport = makeValidMetadata(rootDir);
  ffiDevTransport.packages
    .find((p) => p.name === "receiver-core-ffi")
    .dependencies.find((d) => d.name === "receiver-core")
    .features.push("development-transport");
  ffiDevTransport.packages.find((p) => p.name === "receiver-core-ffi").features["dev"] = [
    "receiver-core/test-support",
  ];
  const ffiFeatRes = validateDependenciesMetadata(ffiDevTransport, { rootDir });
  assert.equal(ffiFeatRes.ok, false);
  assert.ok(ffiFeatRes.errors.some((e) => /never enable "development-transport"/.test(e)));
  assert.ok(ffiFeatRes.errors.some((e) => /never forward "receiver-core\/test-support"/.test(e)));

  // 6. Unexpected workspace member and unallowlisted registry dependency
  const extraMember = makeValidMetadata(rootDir);
  extraMember.workspace_members.push("path+file:///repo/crates/extra#0.1.0");
  extraMember.packages.push({
    id: "path+file:///repo/crates/extra#0.1.0",
    name: "extra",
    manifest_path: join(rootDir, "crates/extra/Cargo.toml"),
    features: {},
    dependencies: [],
  });
  extraMember.packages
    .find((p) => p.name === "receiver-core")
    .dependencies.push({
      name: "rogue-crate",
      kind: null,
      source: "registry+https://github.com/rust-lang/crates.io-index",
      uses_default_features: true,
      features: [],
    });
  const extraRes = validateDependenciesMetadata(extraMember, { rootDir });
  assert.equal(extraRes.ok, false);
  assert.ok(extraRes.errors.some((e) => /Unexpected workspace member "extra"/.test(e)));
  assert.ok(extraRes.errors.some((e) => /Unallowlisted normal registry dependency "rogue-crate"/.test(e)));
});
