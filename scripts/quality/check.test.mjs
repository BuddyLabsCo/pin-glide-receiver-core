import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  checkAdvisories,
  checkFfiWildcards,
  checkLineLimits,
  checkLint,
  checkSource,
  countPhysicalLines,
  findFfiWildcardViolations,
  parseCliArgs,
  stripRustCommentsAndStrings,
  validateDependenciesMetadata,
} from "./check.mjs";
import { prependPathEnv } from "./common.mjs";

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

test("findFfiWildcardViolations strips escaped char literals, allows range args, reports exact lines, and catches all wildcards", () => {
  const escapedCharClean = `let q = '\\''; let s = "ignored _ => { .. }";`;
  assert.equal(stripRustCommentsAndStrings(escapedCharClean).includes("'"), false);
  assert.deepEqual(findFfiWildcardViolations(escapedCharClean, "char.rs"), []);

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

    fn ranges(items: &[u8], end: usize) {
        foo(items, ..end);
        for idx in 0..7 {
            let _ = &items[..idx];
            for j in 0..=idx {
                let _ = j;
            }
        }
    }
  `;
  assert.deepEqual(findFfiWildcardViolations(cleanSource, "clean.rs"), []);

  // Column-0 match wildcard reports exact line (line 3, not line 2).
  const colZeroMatch = "match status {\n    CoreStatus::Ready => FfiStatus::Ready,\n_ => FfiStatus::Disconnected,\n}\n";
  const colZeroViolations = findFfiWildcardViolations(colZeroMatch, "col0.rs");
  assert.equal(colZeroViolations.length, 1);
  assert.match(colZeroViolations[0], /col0\.rs:3: forbidden match wildcard/);

  const blockGuardWildcard = `
    match status {
        _ if { check_flag() } => FfiStatus::Ready,
    }
  `;
  const guardViolations = findFfiWildcardViolations(blockGuardWildcard, "guard.rs");
  assert.equal(guardViolations.length, 1);
  assert.match(guardViolations[0], /guard\.rs:3: forbidden match wildcard/);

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

  const leadingRestTuple = `
    match pair {
        Pair(.., last) => last,
    }
  `;
  const leadingViolations = findFfiWildcardViolations(leadingRestTuple, "leading.rs");
  assert.equal(leadingViolations.length, 1);
  assert.match(leadingViolations[0], /leading\.rs:3: forbidden struct\/tuple wildcard/);

  const trailingRestTuple = `match pair { Pair(first, ..) => first }`;
  assert.equal(findFfiWildcardViolations(trailingRestTuple, "trailing.rs").length, 1);

  const middleRestTuple = `match triple { Triple(first, .., last) => (first, last) }`;
  assert.equal(findFfiWildcardViolations(middleRestTuple, "middle.rs").length, 1);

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

  // 1. Missing metadata.resolve must fail loudly instead of silently skipping resolved-graph checks
  const missingResolve = makeValidMetadata(rootDir);
  delete missingResolve.resolve;
  const missingResolveRes = validateDependenciesMetadata(missingResolve, { rootDir });
  assert.equal(missingResolveRes.ok, false);
  assert.ok(missingResolveRes.errors.some((e) => /missing resolve\.nodes/.test(e)));

  // 2. native-tls package presence & feature enabled in resolved node
  const withNativeTls = makeValidMetadata(rootDir);
  withNativeTls.packages.push({
    id: "registry#native-tls@0.2.14",
    name: "native-tls",
    manifest_path: "/cargo/native-tls/Cargo.toml",
    features: {},
    dependencies: [],
  });
  withNativeTls.resolve.nodes.find((n) => n.id.includes("reqwest")).features.push("native-tls");
  const nativeTlsRes = validateDependenciesMetadata(withNativeTls, { rootDir });
  assert.equal(nativeTlsRes.ok, false);
  assert.ok(nativeTlsRes.errors.some((e) => /Forbidden native-tls package/.test(e)));
  assert.ok(nativeTlsRes.errors.some((e) => /Forbidden native-tls feature/.test(e)));

  // 3. receiver-core -> uniffi and receiver-core -> receiver-core-ffi
  const coreBadEdges = makeValidMetadata(rootDir);
  coreBadEdges.packages
    .find((p) => p.name === "receiver-core")
    .dependencies.push(
      {
        name: "uniffi",
        kind: null,
        source: "registry+https://github.com/rust-lang/crates.io-index",
        uses_default_features: true,
        features: [],
      },
      {
        name: "receiver-core-ffi",
        kind: null,
        source: null,
        uses_default_features: true,
        features: [],
      },
    );
  coreBadEdges.resolve.nodes
    .find((n) => n.id.includes("receiver-core#"))
    .dependencies.push(
      "registry+https://github.com/rust-lang/crates.io-index#uniffi@0.33.0",
      "path+file:///repo/crates/receiver-core-ffi#0.1.0",
    );
  const coreBadRes = validateDependenciesMetadata(coreBadEdges, { rootDir });
  assert.equal(coreBadRes.ok, false);
  assert.ok(coreBadRes.errors.some((e) => /receiver-core must never depend on "uniffi"/.test(e)));
  assert.ok(coreBadRes.errors.some((e) => /receiver-core must never depend on "receiver-core-ffi"/.test(e)));
  assert.ok(coreBadRes.errors.some((e) => /transitively depends on forbidden crate "uniffi"/.test(e)));
  assert.ok(
    coreBadRes.errors.some((e) => /transitively depends on forbidden crate "receiver-core-ffi"/.test(e)),
  );

  // 4. receiver-core-ffi -> pin-glide-http and pin-glide-wss + feature forwarding
  const ffiBadEdges = makeValidMetadata(rootDir);
  const ffiPkg = ffiBadEdges.packages.find((p) => p.name === "receiver-core-ffi");
  ffiPkg.dependencies.push(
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
  );
  ffiPkg.dependencies.find((d) => d.name === "receiver-core").features.push("development-transport");
  ffiPkg.features["dev"] = ["receiver-core/test-support"];
  const ffiBadRes = validateDependenciesMetadata(ffiBadEdges, { rootDir });
  assert.equal(ffiBadRes.ok, false);
  assert.ok(
    ffiBadRes.errors.some((e) => /receiver-core-ffi must never depend directly on "pin-glide-http"/.test(e)),
  );
  assert.ok(
    ffiBadRes.errors.some((e) => /receiver-core-ffi must never depend directly on "pin-glide-wss"/.test(e)),
  );
  assert.ok(ffiBadRes.errors.some((e) => /never enable "development-transport"/.test(e)));
  assert.ok(ffiBadRes.errors.some((e) => /never forward "receiver-core\/test-support"/.test(e)));

  // 5. pin-glide-http default-features / rustls rule + workspace build dependency check
  const badHttpFeat = makeValidMetadata(rootDir);
  const coreDeps = badHttpFeat.packages.find((p) => p.name === "receiver-core").dependencies;
  const httpDep = coreDeps.find((d) => d.name === "pin-glide-http");
  httpDep.uses_default_features = true;
  httpDep.features = [];
  coreDeps.push({
    name: "pin-glide-wss",
    kind: "build",
    source: null,
    uses_default_features: true,
    features: [],
  });
  const badHttpRes = validateDependenciesMetadata(badHttpFeat, { rootDir });
  assert.equal(badHttpRes.ok, false);
  assert.ok(badHttpRes.errors.some((e) => /pin-glide-http with default-features = false/.test(e)));
  assert.ok(badHttpRes.errors.some((e) => /enable feature "rustls" on pin-glide-http/.test(e)));
  assert.ok(
    badHttpRes.errors.some((e) => /Unallowlisted build workspace\/path dependency "pin-glide-wss"/.test(e)),
  );

  // 6. Missing/misplaced workspace member, extra member, and unallowlisted registry dep
  const badMembers = makeValidMetadata(rootDir);
  badMembers.workspace_members = badMembers.workspace_members.filter((id) => !id.includes("wss-models"));
  badMembers.packages.find((p) => p.name === "pin-glide-http").manifest_path = join(
    rootDir,
    "wrong/http-client/Cargo.toml",
  );
  badMembers.workspace_members.push("path+file:///repo/crates/extra#0.1.0");
  badMembers.packages.push({
    id: "path+file:///repo/crates/extra#0.1.0",
    name: "extra",
    manifest_path: join(rootDir, "crates/extra/Cargo.toml"),
    features: {},
    dependencies: [],
  });
  badMembers.packages
    .find((p) => p.name === "receiver-core")
    .dependencies.push({
      name: "rogue-crate",
      kind: null,
      source: "registry+https://github.com/rust-lang/crates.io-index",
      uses_default_features: true,
      features: [],
    });
  const badMembersRes = validateDependenciesMetadata(badMembers, { rootDir });
  assert.equal(badMembersRes.ok, false);
  assert.ok(badMembersRes.errors.some((e) => /Missing required workspace member "pin-glide-wss"/.test(e)));
  assert.ok(badMembersRes.errors.some((e) => /Workspace member "pin-glide-http" manifest is at/.test(e)));
  assert.ok(badMembersRes.errors.some((e) => /Unexpected workspace member "extra"/.test(e)));
  assert.ok(badMembersRes.errors.some((e) => /Unallowlisted normal registry dependency "rogue-crate"/.test(e)));
});

test("checkLint, checkAdvisories (including Windows Path key), and parseCliArgs behave as contracted", () => {
  const lintCalls = [];
  const lintRes = checkLint({
    rootDir: "/repo",
    run: (cmd, args, opts) => {
      lintCalls.push({ cmd, args, cwd: opts.cwd });
      return "";
    },
  });
  assert.equal(lintRes.ok, true);
  assert.equal(lintRes.checkedTargets, 4);
  assert.deepEqual(
    lintCalls.map((c) => [c.cmd, ...c.args]),
    [
      ["cargo", "clippy", "--locked", "-p", "receiver-core", "--all-targets", "--", "-D", "warnings"],
      [
        "cargo",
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
        "cargo",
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
      ["cargo", "clippy", "--locked", "-p", "receiver-core-ffi", "--all-targets", "--", "-D", "warnings"],
    ],
  );

  // Windows case-insensitive `Path` key preservation in prependPathEnv & checkAdvisories.
  const winEnv = prependPathEnv({ Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" }, "C:\\tools\\bin", ";");
  assert.equal(winEnv.Path, "C:\\tools\\bin;C:\\Windows\\System32");
  assert.equal(Object.prototype.hasOwnProperty.call(winEnv, "PATH"), false);

  const dir = mkdtempSync(join(tmpdir(), "quality-advisories-"));
  try {
    let seenEnv = null;
    checkAdvisories({
      rootDir: dir,
      binDir: dir,
      baseEnv: { Path: "/existing/bin" },
      run: (cmd, args, opts) => {
        assert.equal(cmd, "cargo");
        assert.deepEqual(args, ["deny", "--locked", "check", "advisories"]);
        seenEnv = opts.env;
        return "";
      },
    });
    assert.equal(seenEnv.Path, `${dir}${delimiter}/existing/bin`);
    assert.equal(Object.prototype.hasOwnProperty.call(seenEnv, "PATH"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const parsed = parseCliArgs(["parity", "--root", "/repo", "--bin-dir", "/tools"]);
  assert.equal(parsed.command, "parity");
  assert.equal(parsed.rootDir, resolve("/repo"));
  assert.equal(parsed.binDir, resolve("/tools"));
  assert.equal(parsed.parityPath, join(resolve("/repo"), "crates/receiver-core-ffi/api-parity.json"));
  assert.throws(() => parseCliArgs(["source", "--unknown"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["source", "--root"]), /Missing value for option --root/);
});
