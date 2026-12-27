import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CHECKSUMS_FILENAME,
  DEFAULT_CANDIDATE_ARTIFACT_NAMES,
  MANIFEST_FILENAME,
  WINDOWS_VERIFICATION_ARTIFACT_NAME,
  WINDOWS_VERIFICATION_FILENAME,
  buildCandidateBundle,
  buildReleaseManifest,
  formatReleaseBody,
  githubApi,
  parseCliArgs,
  parseSha256Sums,
  preparePublication,
  publishRelease,
  releaseIdentity,
  renderSha256Sums,
  runPublication,
  validateReleaseManifest,
  writeWindowsVerificationReceipt,
} from "./release-publication.mjs";

const REPO = "BuddyLabsCo/pin-glide-receiver-core";
const COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const RUN_ID = "987654321";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sampleIdentity(version = "0.1.0") {
  return releaseIdentity({
    commit: COMMIT,
    version,
    changelog: `# Changelog\n\n## ${version}\n\n- Core engine\n- Apple Silicon XCFramework\n`,
    rustToolchain: "1.99.1",
    uniffiVersion: "0.33.0",
    serviceContract: {
      repository: "BuddyLabsCo/pin-glide-service",
      tag: "v1.0.4",
      commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
    },
  });
}

function sampleWorkspaceRead(version = "0.1.0") {
  const files = new Map([
    [
      "Cargo.toml",
      `[workspace]\nmembers = ["crates/receiver-core", "crates/receiver-core-ffi"]\n\n[workspace.package]\nversion = "${version}"\n`,
    ],
    ["crates/receiver-core/Cargo.toml", '[package]\nname = "receiver-core"\nversion.workspace = true\n'],
    [
      "crates/receiver-core-ffi/Cargo.toml",
      '[package]\nname = "receiver-core-ffi"\nversion.workspace = true\n',
    ],
    [
      "Cargo.lock",
      `[[package]]\nname = "receiver-core"\nversion = "${version}"\n\n[[package]]\nname = "receiver-core-ffi"\nversion = "${version}"\n\n[[package]]\nname = "uniffi"\nversion = "0.33.0"\n`,
    ],
    ["CHANGELOG.md", `# Changelog\n\n## ${version}\n\n- Core engine\n- Apple Silicon XCFramework\n`],
    ["rust-toolchain.toml", '[toolchain]\nchannel = "1.99.1"\n'],
    [
      "scripts/contracts/service.lock.json",
      JSON.stringify({
        repository: "BuddyLabsCo/pin-glide-service",
        tag: "v1.0.4",
        commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
      }),
    ],
  ]);
  return (path) => files.get(path) ?? null;
}

function writePrimaryCandidates(dir, identity, { suffix = "", withWindowsReceipt = false } = {}) {
  const sourceBytes = Buffer.from(`source-tarball${suffix}`);
  const xcfwBytes = Buffer.from(`xcframework-zip${suffix}`);
  const swiftBytes = Buffer.from(`swift-tarball${suffix}`);
  const sourcePath = join(dir, identity.filenames.rust_source);
  writeFileSync(sourcePath, sourceBytes);
  writeFileSync(join(dir, identity.filenames.macos_arm64_xcframework), xcfwBytes);
  writeFileSync(join(dir, identity.filenames.swift_bindings), swiftBytes);
  if (withWindowsReceipt) {
    writeWindowsVerificationReceipt(identity, sourcePath, join(dir, WINDOWS_VERIFICATION_FILENAME));
  }
  return { sourceBytes, xcfwBytes, swiftBytes };
}

function createArtifactDownloader(sourceDir, identity, recordedDownloads = []) {
  return async (runId, name, destination) => {
    assert.equal(runId, RUN_ID);
    recordedDownloads.push({ destination, name });
    if (name === "release-candidate-source") {
      writeFileSync(
        join(destination, identity.filenames.rust_source),
        readFileSync(join(sourceDir, identity.filenames.rust_source)),
      );
    } else if (name === "release-candidate-macos-ffi") {
      writeFileSync(
        join(destination, identity.filenames.macos_arm64_xcframework),
        readFileSync(join(sourceDir, identity.filenames.macos_arm64_xcframework)),
      );
      writeFileSync(
        join(destination, identity.filenames.swift_bindings),
        readFileSync(join(sourceDir, identity.filenames.swift_bindings)),
      );
    } else if (name === WINDOWS_VERIFICATION_ARTIFACT_NAME) {
      writeFileSync(
        join(destination, WINDOWS_VERIFICATION_FILENAME),
        readFileSync(join(sourceDir, WINDOWS_VERIFICATION_FILENAME)),
      );
    } else {
      throw new Error(`Unexpected artifact download: ${name}`);
    }
  };
}

function createGitHubStub({
  initialTag = null,
  tagResponseOverride = null,
  annotatedTags = new Map(),
  initialReleases = [],
  runArtifacts = [],
} = {}) {
  let nextReleaseId = 100;
  let nextAssetId = 1000;
  let tag = initialTag ? structuredClone(initialTag) : null;
  let useTagOverride = tagResponseOverride !== null;
  const releases = new Map(initialReleases.map((release) => [release.id, structuredClone(release)]));
  const calls = [];

  const paginate = (items, path) => {
    const url = new URL(`https://example.test${path}`);
    const perPage = Number(url.searchParams.get("per_page") ?? "100");
    const page = Number(url.searchParams.get("page") ?? "1");
    const start = (page - 1) * perPage;
    return items.slice(start, start + perPage);
  };

  const api = async (method, path, body) => {
    calls.push({
      method,
      path,
      body: method === "UPLOAD" ? { filename: body.filename, size: body.bytes.length } : body,
    });

    if (method === "POST" && path === "/git/refs") {
      throw new Error("Draft-first immutable publication must never pre-create Git tags via POST /git/refs");
    }

    if (method === "GET" && path.startsWith("/git/ref/tags/")) {
      if (useTagOverride && !tag) return structuredClone(tagResponseOverride);
      return tag ? structuredClone(tag) : null;
    }

    if (method === "GET" && path.startsWith("/git/tags/")) {
      const sha = path.slice("/git/tags/".length);
      const target = annotatedTags.get(sha);
      if (!target) throw new Error(`Missing annotated tag ${sha}`);
      return structuredClone(target);
    }

    if (method === "GET" && path.startsWith("/releases?")) {
      return paginate([...releases.values()].map((release) => structuredClone(release)), path);
    }

    if (method === "GET" && /^\/releases\/\d+$/.test(path)) {
      const id = Number(path.slice("/releases/".length));
      const release = releases.get(id);
      if (!release) throw new Error(`Release ${id} not found`);
      return structuredClone(release);
    }

    if (method === "POST" && path === "/releases") {
      const id = nextReleaseId++;
      const release = {
        id,
        tag_name: body.tag_name,
        target_commitish: body.target_commitish,
        name: body.name,
        body: body.body,
        draft: body.draft,
        prerelease: body.prerelease,
        assets: [],
      };
      releases.set(id, release);
      return structuredClone(release);
    }

    if (method === "DELETE" && /^\/releases\/assets\/\d+$/.test(path)) {
      const assetId = Number(path.slice("/releases/assets/".length));
      for (const release of releases.values()) {
        release.assets = release.assets.filter((asset) => asset.id !== assetId);
      }
      return null;
    }

    if (method === "UPLOAD" && /^\/releases\/\d+\/assets$/.test(path)) {
      const id = Number(path.split("/")[2]);
      const release = releases.get(id);
      if (!release) throw new Error(`Release ${id} not found`);
      const asset = {
        id: nextAssetId++,
        name: body.filename,
        state: "uploaded",
        size: body.bytes.length,
        digest: `sha256:${sha256(body.bytes)}`,
      };
      release.assets.push(asset);
      return structuredClone(asset);
    }

    if (method === "PATCH" && /^\/releases\/\d+$/.test(path)) {
      const id = Number(path.slice("/releases/".length));
      const release = releases.get(id);
      if (!release) throw new Error(`Release ${id} not found`);
      if (body.draft === false) {
        release.draft = false;
        useTagOverride = false;
        tag = {
          ref: `refs/tags/${release.tag_name}`,
          object: { type: "commit", sha: release.target_commitish },
        };
      }
      return structuredClone(release);
    }

    if (method === "GET" && path.startsWith(`/actions/runs/${RUN_ID}/artifacts`)) {
      return { artifacts: paginate(structuredClone(runArtifacts), path) };
    }

    throw new Error(`Unhandled API call: ${method} ${path}`);
  };

  return {
    api,
    calls,
    getTag: () => tag,
    getRelease: (id) => releases.get(id),
    hasMutatingCall: (fromIndex = 0) =>
      calls.slice(fromIndex).some((call) => call.method !== "GET"),
  };
}

test("release-manifest.json v1 and SHA256SUMS.txt cover standard assets and optional additive Android slots", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-manifest-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);

    // 1. Standard 5-asset release (no Android keys in JSON).
    const standard = buildCandidateBundle(dir, identity);
    assert.equal(standard.manifest.schema_version, 1);
    assert.equal(standard.manifest.tag, "v0.1.0");
    assert.equal(standard.manifest.version, "0.1.0");
    assert.equal(standard.manifest.commit, COMMIT);
    assert.equal(standard.manifest.rust_toolchain, "1.99.1");
    assert.equal(standard.manifest.uniffi_version, "0.33.0");
    assert.deepEqual(standard.manifest.service_contract, {
      repository: "BuddyLabsCo/pin-glide-service",
      tag: "v1.0.4",
      commit: "a6a2426ffca2fcd00aea67595373195da9e5946c",
    });
    assert.equal("android_aar" in standard.manifest.assets, false);
    assert.equal("kotlin_bindings" in standard.manifest.assets, false);
    assert.equal(standard.manifest.assets.macos_arm64_xcframework.target, "aarch64-apple-darwin");
    assert.equal(standard.manifest.assets.macos_arm64_xcframework.macos_deployment_target, "14.0");
    assert.equal(standard.manifest.assets.swift_bindings.language, "swift");

    const parsedSums = parseSha256Sums(readFileSync(join(dir, CHECKSUMS_FILENAME), "utf8"));
    assert.deepEqual(
      parsedSums.map((entry) => entry.filename),
      [
        "receiver-core-source-v0.1.0.tar.gz",
        "ReceiverCoreFFI-v0.1.0-macos-arm64.xcframework.zip",
        "receiver-core-swift-v0.1.0.tar.gz",
        "release-manifest.json",
      ],
    );
    assert.equal(standard.assets.length, 5);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, MANIFEST_FILENAME), "utf8")),
      standard.manifest,
    );

    // Verify SHA256SUMS.txt passes real `sha256sum -c`.
    const sumCheck = spawnSync("sha256sum", ["-c", CHECKSUMS_FILENAME], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(sumCheck.status, 0, sumCheck.stderr || sumCheck.stdout);

    // 2. Additive Android AAR + Kotlin bindings without bumping schema_version.
    const aarFile = "receiver-core-v0.1.0-android.aar";
    const ktFile = "receiver-core-kotlin-v0.1.0.tar.gz";
    writeFileSync(join(dir, aarFile), Buffer.from("android-aar-bytes"));
    writeFileSync(join(dir, ktFile), Buffer.from("kotlin-bindings-bytes"));
    const withAndroid = buildCandidateBundle(dir, identity, {
      optionalAssets: {
        android_aar: { filename: aarFile, target: "android" },
        kotlin_bindings: { filename: ktFile },
      },
    });
    assert.equal(withAndroid.manifest.schema_version, 1);
    assert.equal(withAndroid.manifest.assets.android_aar.filename, aarFile);
    assert.equal(withAndroid.manifest.assets.kotlin_bindings.language, "kotlin");
    const androidSums = parseSha256Sums(withAndroid.sha256Sums);
    assert.equal(androidSums.length, 6);
    assert.ok(androidSums.some((e) => e.filename === aarFile));
    assert.ok(androidSums.some((e) => e.filename === ktFile));

    // 3. Reject unknown asset keys or bad digests.
    const badManifest = structuredClone(standard.manifest);
    badManifest.assets.unknown_slot = { filename: "x.bin", sha256: "a".repeat(64), size: 10 };
    assert.throws(() => validateReleaseManifest(badManifest, identity), /Unexpected manifest asset key/);

    assert.throws(
      () =>
        buildReleaseManifest(identity, {
          rust_source: { sha256: "not-hex", size: 10 },
          macos_arm64_xcframework: { sha256: "a".repeat(64), size: 10 },
          swift_bindings: { sha256: "b".repeat(64), size: 10 },
        }),
      /Invalid sha256/,
    );
    assert.throws(() => renderSha256Sums([]), /nonempty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh draft-first publication creates draft without pre-creating tag, uploads 5 assets, verifies digests, and finalizes atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-fresh-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity, { withWindowsReceipt: true });
    const stub = createGitHubStub();

    const plan = await preparePublication(stub.api, identity, dir, RUN_ID, async () => {
      throw new Error("should not download when no artifacts exist yet");
    });
    assert.equal(plan, "build");
    assert.equal(stub.getTag(), null);

    const result = await publishRelease(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(result.status, "published");

    assert.equal(stub.calls.some((c) => c.method === "POST" && c.path === "/git/refs"), false);
    const createCall = stub.calls.find((c) => c.method === "POST" && c.path === "/releases");
    assert.equal(createCall.body.draft, true);
    assert.equal(createCall.body.prerelease, false);
    assert.equal(createCall.body.target_commitish, COMMIT);

    const uploadCalls = stub.calls.filter((c) => c.method === "UPLOAD");
    assert.equal(uploadCalls.length, 5);
    assert.equal(
      uploadCalls.some((c) => c.body.filename === WINDOWS_VERIFICATION_FILENAME),
      false,
    );

    const patchCall = stub.calls.find((c) => c.method === "PATCH");
    assert.deepEqual(patchCall.body, { draft: false });

    const finalRelease = stub.getRelease(result.releaseId);
    assert.equal(finalRelease.draft, false);
    assert.equal(finalRelease.assets.length, 5);
    assert.deepEqual(stub.getTag(), {
      ref: "refs/tags/v0.1.0",
      object: { type: "commit", sha: COMMIT },
    });

    // Subsequent prepare returns complete and publish is an idempotent no-op.
    const planAfter = await preparePublication(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(planAfter, "complete");
    const callsBeforeRepeat = stub.calls.length;
    const repeatResult = await publishRelease(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(repeatResult.status, "already-published");
    assert.equal(stub.hasMutatingCall(callsBeforeRepeat), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry recovers original run candidates in fresh publish directory, deletes 0-byte starter, skips verified uploads, and finalizes", async () => {
  const buildDir = mkdtempSync(join(tmpdir(), "release-pub-orig-"));
  const prepareDir = mkdtempSync(join(tmpdir(), "release-pub-prepare-"));
  const publishDir = mkdtempSync(join(tmpdir(), "release-pub-publish-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(buildDir, identity, { withWindowsReceipt: true });
    const originalBundle = buildCandidateBundle(buildDir, identity);

    const existingDraft = {
      id: 55,
      tag_name: "v0.1.0",
      target_commitish: COMMIT,
      name: "v0.1.0",
      body: formatReleaseBody(identity, originalBundle.candidateMetadata),
      draft: true,
      prerelease: false,
      assets: [
        {
          id: 501,
          name: originalBundle.assets[0].filename,
          state: "uploaded",
          size: originalBundle.assets[0].size,
          digest: `sha256:${originalBundle.assets[0].sha256}`,
        },
        {
          id: 502,
          name: originalBundle.assets[1].filename,
          state: "starter",
          size: 0,
          digest: null,
        },
      ],
    };

    const stub = createGitHubStub({
      initialReleases: [existingDraft],
      runArtifacts: DEFAULT_CANDIDATE_ARTIFACT_NAMES.map((name, i) => ({
        id: i + 1,
        name,
        expired: false,
      })),
    });

    const prepareDownloads = [];
    const plan = await preparePublication(
      stub.api,
      identity,
      prepareDir,
      RUN_ID,
      createArtifactDownloader(buildDir, identity, prepareDownloads),
    );
    assert.equal(plan, "publish");
    assert.deepEqual(
      prepareDownloads.map((d) => d.name),
      DEFAULT_CANDIDATE_ARTIFACT_NAMES,
    );

    // Use a separate empty publishDir (matching separate GitHub Actions jobs!) so publishRelease exercises its recovery path.
    const publishDownloads = [];
    const pubResult = await publishRelease(
      stub.api,
      identity,
      publishDir,
      RUN_ID,
      createArtifactDownloader(buildDir, identity, publishDownloads),
    );
    assert.equal(pubResult.status, "published");
    assert.deepEqual(
      publishDownloads.map((d) => d.name),
      DEFAULT_CANDIDATE_ARTIFACT_NAMES,
    );

    assert.ok(stub.calls.some((c) => c.method === "DELETE" && c.path === "/releases/assets/502"));
    const uploadedFilenames = stub.calls
      .filter((c) => c.method === "UPLOAD")
      .map((c) => c.body.filename);
    assert.equal(uploadedFilenames.includes(originalBundle.assets[0].filename), false);
    assert.equal(uploadedFilenames.includes(originalBundle.assets[1].filename), true);
    assert.equal(uploadedFilenames.length, 4);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(prepareDir, { recursive: true, force: true });
    rmSync(publishDir, { recursive: true, force: true });
  }
});

test("rerun recovery does NOT skip verify-windows when Windows verification receipt is missing or mismatched", async () => {
  const buildDir = mkdtempSync(join(tmpdir(), "release-pub-win-orig-"));
  const prepareDir = mkdtempSync(join(tmpdir(), "release-pub-win-prep-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(buildDir, identity, { withWindowsReceipt: true });

    // 1. build-source and build-macos-ffi succeeded, but verify-windows FAILED (no release-verification-windows artifact).
    const failedWinStub = createGitHubStub({
      runArtifacts: [
        { id: 1, name: "release-candidate-source", expired: false },
        { id: 2, name: "release-candidate-macos-ffi", expired: false },
      ],
    });
    const plan = await preparePublication(
      failedWinStub.api,
      identity,
      prepareDir,
      RUN_ID,
      createArtifactDownloader(buildDir, identity),
    );
    assert.equal(plan, "build");

    // 2. Tampered Windows verification receipt bound to wrong source bundle SHA-256 fails loudly!
    const badReceiptDir = mkdtempSync(join(tmpdir(), "release-pub-win-bad-"));
    try {
      writePrimaryCandidates(badReceiptDir, identity);
      writeFileSync(
        join(badReceiptDir, WINDOWS_VERIFICATION_FILENAME),
        JSON.stringify({
          schema_version: 1,
          commit: COMMIT,
          version: "0.1.0",
          source_bundle: {
            filename: identity.filenames.rust_source,
            sha256: "0".repeat(64),
          },
          verified: true,
        }),
      );
      const tamperedStub = createGitHubStub({
        runArtifacts: DEFAULT_CANDIDATE_ARTIFACT_NAMES.map((name, i) => ({
          id: i + 1,
          name,
          expired: false,
        })),
      });
      await assert.rejects(
        () =>
          preparePublication(
            tamperedStub.api,
            identity,
            prepareDir,
            RUN_ID,
            createArtifactDownloader(badReceiptDir, identity),
          ),
        /Windows verification receipt conflicts/,
      );
    } finally {
      rmSync(badReceiptDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(prepareDir, { recursive: true, force: true });
  }
});

test("inspectTag handles GitHub REST prefix-match arrays without false conflicts and detects exact array matches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-prefix-tag-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);

    // 1. Prefix-match array containing only v0.1.0-rc.1 means exact v0.1.0 does not exist yet!
    const prefixOnlyStub = createGitHubStub({
      tagResponseOverride: [
        { ref: "refs/tags/v0.1.0-rc.1", object: { type: "commit", sha: OTHER_COMMIT } },
      ],
    });
    const plan = await preparePublication(prefixOnlyStub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(plan, "build");
    const published = await publishRelease(prefixOnlyStub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(published.status, "published");

    // 2. Prefix-match array containing exact refs/tags/v0.1.0 pointing to wrong commit fails loudly!
    const exactConflictStub = createGitHubStub({
      tagResponseOverride: [
        { ref: "refs/tags/v0.1.0-rc.1", object: { type: "commit", sha: OTHER_COMMIT } },
        { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: OTHER_COMMIT } },
      ],
    });
    await assert.rejects(
      () => publishRelease(exactConflictStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting tag v0\.1\.0/,
    );
    assert.equal(exactConflictStub.hasMutatingCall(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-page pagination and runPublication prepare/publish work end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-pages-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);
    const bundle = buildCandidateBundle(dir, identity);
    const annotatedSha = "cccccccccccccccccccccccccccccccccccccccc";

    // Create 105 older releases so target release v0.1.0 sits on page 2 (>100 items)!
    const fillerReleases = Array.from({ length: 105 }, (_, i) => ({
      id: 1000 + i,
      tag_name: `v0.0.${i}`,
      target_commitish: OTHER_COMMIT,
      name: `v0.0.${i}`,
      body: "older",
      draft: false,
      prerelease: false,
      assets: [],
    }));
    const targetRelease = {
      id: 88,
      tag_name: "v0.1.0",
      target_commitish: COMMIT,
      name: "v0.1.0",
      body: formatReleaseBody(identity, bundle.candidateMetadata),
      draft: false,
      prerelease: false,
      assets: bundle.assets.map((asset, i) => ({
        id: 900 + i,
        name: asset.filename,
        state: "uploaded",
        size: asset.size,
        digest: `sha256:${asset.sha256}`,
      })),
    };

    const stub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "tag", sha: annotatedSha } },
      annotatedTags: new Map([[annotatedSha, { object: { type: "commit", sha: COMMIT } }]]),
      initialReleases: [...fillerReleases, targetRelease],
    });

    const baseEnv = {
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: COMMIT,
      AUTHORIZED_COMMIT: COMMIT,
      GITHUB_RUN_ID: RUN_ID,
      GITHUB_OUTPUT: "/tmp/out",
    };

    let githubOutput = "";
    const prepResult = await runPublication("prepare", {
      env: baseEnv,
      commit: COMMIT,
      read: sampleWorkspaceRead("0.1.0"),
      api: stub.api,
      directory: dir,
      download: async () => {},
      writeOutput: (_, text) => {
        githubOutput += text;
      },
    });
    assert.equal(prepResult.plan, "complete");
    assert.equal(githubOutput, "plan=complete\n");
    assert.ok(stub.calls.some((c) => c.path.includes("page=2")));

    // Exercise runPublication("publish", ...) on a fresh stub.
    const freshStub = createGitHubStub();
    const pubResult = await runPublication("publish", {
      env: baseEnv,
      commit: COMMIT,
      read: sampleWorkspaceRead("0.1.0"),
      api: freshStub.api,
      directory: dir,
      download: async () => {},
    });
    assert.equal(pubResult.status, "published");
    assert.equal(freshStub.getRelease(pubResult.releaseId).draft, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishRelease fails loudly with zero mutating calls on every conflict state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-conflict-"));
  const otherDir = mkdtempSync(join(tmpdir(), "release-pub-other-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);
    const bundle = buildCandidateBundle(dir, identity);

    // 1. Pre-existing Git tag when no release exists -> publishRelease rejects with zero mutations!
    const preTagStub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: COMMIT } },
    });
    await assert.rejects(
      () => publishRelease(preTagStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting pre-existing tag v0\.1\.0/,
    );
    assert.equal(preTagStub.hasMutatingCall(), false);

    // 2. Tag pointing to another commit -> publishRelease rejects with zero mutations!
    const wrongTagStub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: OTHER_COMMIT } },
    });
    await assert.rejects(
      () => publishRelease(wrongTagStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting tag v0\.1\.0/,
    );
    assert.equal(wrongTagStub.hasMutatingCall(), false);

    // 3. Conflicting release body / missing candidate marker -> publishRelease rejects with zero mutations!
    const badBodyStub = createGitHubStub({
      initialReleases: [
        {
          id: 10,
          tag_name: "v0.1.0",
          target_commitish: COMMIT,
          name: "v0.1.0",
          body: "Hand-edited release notes",
          draft: true,
          prerelease: false,
          assets: [],
        },
      ],
    });
    await assert.rejects(
      () => publishRelease(badBodyStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting Release notes/,
    );
    assert.equal(badBodyStub.hasMutatingCall(), false);

    // 4. Existing draft conflicts with rebuilt candidate bytes -> publishRelease rejects with zero mutations!
    writePrimaryCandidates(otherDir, identity, { suffix: "-different" });
    const existingDraftStub = createGitHubStub({
      initialReleases: [
        {
          id: 11,
          tag_name: "v0.1.0",
          target_commitish: COMMIT,
          name: "v0.1.0",
          body: formatReleaseBody(identity, bundle.candidateMetadata),
          draft: true,
          prerelease: false,
          assets: [],
        },
      ],
    });
    await assert.rejects(
      () => publishRelease(existingDraftStub.api, identity, otherDir, RUN_ID, async () => {}),
      /Existing Release conflicts with verified candidate/,
    );
    assert.equal(existingDraftStub.hasMutatingCall(), false);

    // 5. Conflicting asset digest on published release -> publishRelease rejects with zero mutations!
    const badDigestStub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: COMMIT } },
      initialReleases: [
        {
          id: 12,
          tag_name: "v0.1.0",
          target_commitish: COMMIT,
          name: "v0.1.0",
          body: formatReleaseBody(identity, bundle.candidateMetadata),
          draft: false,
          prerelease: false,
          assets: bundle.assets.map((asset, i) => ({
            id: 700 + i,
            name: asset.filename,
            state: "uploaded",
            size: asset.size,
            digest: i === 0 ? `sha256:${"0".repeat(64)}` : `sha256:${asset.sha256}`,
          })),
        },
      ],
    });
    await assert.rejects(
      () => publishRelease(badDigestStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting Release asset digest or state/,
    );
    assert.equal(badDigestStub.hasMutatingCall(), false);

    // 6. Existing incomplete draft with expired/missing run artifacts -> prepare & publish fail with zero mutations!
    const missingCandidatesStub = createGitHubStub({
      initialReleases: [
        {
          id: 13,
          tag_name: "v0.1.0",
          target_commitish: COMMIT,
          name: "v0.1.0",
          body: formatReleaseBody(identity, bundle.candidateMetadata),
          draft: true,
          prerelease: false,
          assets: [],
        },
      ],
      runArtifacts: [],
    });
    const emptyMissingDir = mkdtempSync(join(tmpdir(), "release-pub-missing-"));
    try {
      await assert.rejects(
        () => preparePublication(missingCandidatesStub.api, identity, emptyMissingDir, RUN_ID, async () => {}),
        /Original verified candidate artifacts are required to recover this draft/,
      );
      await assert.rejects(
        () => publishRelease(missingCandidatesStub.api, identity, emptyMissingDir, RUN_ID, async () => {}),
        /Verified candidate artifacts are missing/,
      );
      assert.equal(missingCandidatesStub.hasMutatingCall(), false);
    } finally {
      rmSync(emptyMissingDir, { recursive: true, force: true });
    }

    // 7. Server-reported digest mismatch after upload blocks PATCH { draft: false }!
    const corruptUploadStub = createGitHubStub();
    const corruptApi = async (method, path, body) => {
      const response = await corruptUploadStub.api(method, path, body);
      if (method === "UPLOAD" && body.filename === MANIFEST_FILENAME) {
        const release = corruptUploadStub.getRelease(100);
        const manifestAsset = release.assets.find((a) => a.name === MANIFEST_FILENAME);
        manifestAsset.digest = `sha256:${"f".repeat(64)}`;
      }
      return response;
    };
    await assert.rejects(
      () => publishRelease(corruptApi, identity, dir, RUN_ID, async () => {}),
      /Conflicting Release asset digest or state/,
    );
    assert.equal(corruptUploadStub.calls.some((c) => c.method === "PATCH"), false);
    assert.equal(corruptUploadStub.getTag(), null);

    // 8. Draft with all 5 verified assets already uploaded finalizes cleanly even if run artifacts expired.
    const readyDraftStub = createGitHubStub({
      initialReleases: [
        {
          id: 20,
          tag_name: "v0.1.0",
          target_commitish: COMMIT,
          name: "v0.1.0",
          body: formatReleaseBody(identity, bundle.candidateMetadata),
          draft: true,
          prerelease: false,
          assets: bundle.assets.map((asset, i) => ({
            id: 800 + i,
            name: asset.filename,
            state: "uploaded",
            size: asset.size,
            digest: `sha256:${asset.sha256}`,
          })),
        },
      ],
      runArtifacts: [],
    });
    const emptyDir = mkdtempSync(join(tmpdir(), "release-pub-empty-"));
    try {
      const plan = await preparePublication(readyDraftStub.api, identity, emptyDir, RUN_ID, async () => {});
      assert.equal(plan, "publish");
      const finalized = await publishRelease(readyDraftStub.api, identity, emptyDir, RUN_ID, async () => {});
      assert.equal(finalized.status, "published");
      assert.equal(readyDraftStub.calls.some((c) => c.method === "UPLOAD"), false);
      assert.equal(readyDraftStub.getRelease(20).draft, false);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
  }
});

test("githubApi routes api vs uploads hosts, scopes 404->null strictly to tags, handles 204, and CLI validates options", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  try {
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      if (url.includes("/git/ref/tags/v0.1.0")) {
        return { ok: false, status: 404 };
      }
      if (url.includes("/releases/999")) {
        return { ok: false, status: 404 };
      }
      if (url.includes("/releases/assets/12")) {
        return { ok: true, status: 204 };
      }
      if (url.startsWith("https://uploads.github.com/")) {
        return { ok: true, status: 201, json: async () => ({ id: 42 }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: 1 }) };
    };

    const api = githubApi(REPO, "test-token");
    assert.equal(await api("GET", "/git/ref/tags/v0.1.0"), null);
    assert.equal(await api("DELETE", "/releases/assets/12"), null);
    const uploaded = await api("UPLOAD", "/releases/1/assets", {
      filename: "SHA256SUMS.txt",
      bytes: Buffer.from("abc"),
      contentType: "text/plain; charset=utf-8",
    });
    assert.deepEqual(uploaded, { id: 42 });
    await assert.rejects(() => api("GET", "/releases/999"), /GitHub GET \/releases\/999 failed \(404\)/);

    assert.equal(requests[0].url, `https://api.github.com/repos/${REPO}/git/ref/tags/v0.1.0`);
    assert.equal(requests[1].url, `https://api.github.com/repos/${REPO}/releases/assets/12`);
    assert.equal(
      requests[2].url,
      `https://uploads.github.com/repos/${REPO}/releases/1/assets?name=SHA256SUMS.txt`,
    );
    assert.equal(requests[2].init.method, "POST");
    assert.equal(requests[2].init.redirect, "error");
    assert.equal(requests[3].url, `https://api.github.com/repos/${REPO}/releases/999`);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.throws(() => parseCliArgs(["publish", "--dir"]), /Missing value for option --dir/);
  assert.throws(
    () => parseCliArgs(["record-windows-verification", "--source"]),
    /Missing value for option --source/,
  );
  assert.throws(
    () => parseCliArgs(["record-windows-verification", "--output"]),
    /Missing value for option --output/,
  );
  assert.throws(
    () => parseCliArgs(["publish", "--source", "foo.tar.gz"]),
    /Option --source is only valid for record-windows-verification/,
  );
  assert.throws(
    () => parseCliArgs(["prepare", "--output", "out.json"]),
    /Option --output is only valid for record-windows-verification/,
  );
  assert.throws(() => parseCliArgs(["publish", "--bogus"]), /Unknown option/);
});
