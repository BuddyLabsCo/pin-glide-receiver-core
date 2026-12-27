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
  buildCandidateBundle,
  buildReleaseManifest,
  formatReleaseBody,
  parseSha256Sums,
  preparePublication,
  publishRelease,
  releaseIdentity,
  renderSha256Sums,
  runPublication,
  validateReleaseManifest,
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

function writePrimaryCandidates(dir, identity, suffix = "") {
  const sourceBytes = Buffer.from(`source-tarball${suffix}`);
  const xcfwBytes = Buffer.from(`xcframework-zip${suffix}`);
  const swiftBytes = Buffer.from(`swift-tarball${suffix}`);
  writeFileSync(join(dir, identity.filenames.rust_source), sourceBytes);
  writeFileSync(join(dir, identity.filenames.macos_arm64_xcframework), xcfwBytes);
  writeFileSync(join(dir, identity.filenames.swift_bindings), swiftBytes);
  return { sourceBytes, xcfwBytes, swiftBytes };
}

function createGitHubStub({
  initialTag = null,
  annotatedTags = new Map(),
  initialReleases = [],
  runArtifacts = [],
} = {}) {
  let nextReleaseId = 100;
  let nextAssetId = 1000;
  let tag = initialTag ? structuredClone(initialTag) : null;
  const releases = new Map(initialReleases.map((release) => [release.id, structuredClone(release)]));
  const calls = [];

  const api = async (method, path, body) => {
    calls.push({ method, path, body: method === "UPLOAD" ? { filename: body.filename, size: body.bytes.length } : body });

    if (method === "POST" && path === "/git/refs") {
      throw new Error("Draft-first immutable publication must never pre-create Git tags via POST /git/refs");
    }

    if (method === "GET" && path.startsWith("/git/ref/tags/")) {
      return tag ? structuredClone(tag) : null;
    }

    if (method === "GET" && path.startsWith("/git/tags/")) {
      const sha = path.slice("/git/tags/".length);
      const target = annotatedTags.get(sha);
      if (!target) throw new Error(`Missing annotated tag ${sha}`);
      return structuredClone(target);
    }

    if (method === "GET" && path.startsWith("/releases?")) {
      return [...releases.values()].map((release) => structuredClone(release));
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
        // GitHub Immutable Releases atomically creates the Git tag when finalizing draft -> published.
        tag = { ref: `refs/tags/${release.tag_name}`, object: { type: "commit", sha: release.target_commitish } };
      }
      return structuredClone(release);
    }

    if (method === "GET" && path.startsWith(`/actions/runs/${RUN_ID}/artifacts`)) {
      return { artifacts: structuredClone(runArtifacts) };
    }

    throw new Error(`Unhandled API call: ${method} ${path}`);
  };

  return {
    api,
    calls,
    getTag: () => tag,
    getRelease: (id) => releases.get(id),
    getAllReleases: () => [...releases.values()],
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

    // 3. Reject unknown asset keys or bad schema_version.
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
    writePrimaryCandidates(dir, identity);
    const stub = createGitHubStub();

    const plan = await preparePublication(stub.api, identity, dir, RUN_ID, async () => {
      throw new Error("should not download when no artifacts exist yet");
    });
    assert.equal(plan, "build");
    assert.equal(stub.getTag(), null);

    const result = await publishRelease(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(result.status, "published");

    // Verify no POST /git/refs occurred, draft was created first, all 5 uploaded, GET inspected, then PATCH draft:false.
    assert.equal(stub.calls.some((c) => c.method === "POST" && c.path === "/git/refs"), false);
    const createCall = stub.calls.find((c) => c.method === "POST" && c.path === "/releases");
    assert.equal(createCall.body.draft, true);
    assert.equal(createCall.body.prerelease, false);
    assert.equal(createCall.body.target_commitish, COMMIT);

    const uploadCalls = stub.calls.filter((c) => c.method === "UPLOAD");
    assert.equal(uploadCalls.length, 5);

    const patchCall = stub.calls.find((c) => c.method === "PATCH");
    assert.deepEqual(patchCall.body, { draft: false });

    const finalRelease = stub.getRelease(result.releaseId);
    assert.equal(finalRelease.draft, false);
    assert.equal(finalRelease.assets.length, 5);
    assert.deepEqual(stub.getTag(), {
      ref: "refs/tags/v0.1.0",
      object: { type: "commit", sha: COMMIT },
    });

    // Subsequent prepare returns complete (idempotent no-op) and publish is a no-op.
    const planAfter = await preparePublication(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(planAfter, "complete");
    const callsBeforeRepeat = stub.calls.length;
    const repeatResult = await publishRelease(stub.api, identity, dir, RUN_ID, async () => {});
    assert.equal(repeatResult.status, "already-published");
    assert.equal(
      stub.calls.slice(callsBeforeRepeat).some((c) => c.method !== "GET"),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry recovers original run candidates, deletes 0-byte starter placeholder, skips verified uploads, and finalizes", async () => {
  const buildDir = mkdtempSync(join(tmpdir(), "release-pub-orig-"));
  const rerunDir = mkdtempSync(join(tmpdir(), "release-pub-rerun-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(buildDir, identity);
    const originalBundle = buildCandidateBundle(buildDir, identity);

    // Simulate a draft where asset 0 uploaded cleanly and asset 1 failed leaving a 0-byte starter placeholder.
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

    const downloadedNames = [];
    const download = async (runId, name, destination) => {
      assert.equal(runId, RUN_ID);
      downloadedNames.push(name);
      if (name === "release-candidate-source") {
        writeFileSync(
          join(destination, identity.filenames.rust_source),
          readFileSync(join(buildDir, identity.filenames.rust_source)),
        );
      } else if (name === "release-candidate-macos-ffi") {
        writeFileSync(
          join(destination, identity.filenames.macos_arm64_xcframework),
          readFileSync(join(buildDir, identity.filenames.macos_arm64_xcframework)),
        );
        writeFileSync(
          join(destination, identity.filenames.swift_bindings),
          readFileSync(join(buildDir, identity.filenames.swift_bindings)),
        );
      }
    };

    const plan = await preparePublication(stub.api, identity, rerunDir, RUN_ID, download);
    assert.equal(plan, "publish");
    assert.deepEqual(downloadedNames, DEFAULT_CANDIDATE_ARTIFACT_NAMES);

    const pubResult = await publishRelease(stub.api, identity, rerunDir, RUN_ID, download);
    assert.equal(pubResult.status, "published");

    // Starter asset 502 must be deleted; asset 0 must NOT be re-uploaded; remaining 4 assets uploaded.
    assert.ok(stub.calls.some((c) => c.method === "DELETE" && c.path === "/releases/assets/502"));
    const uploadedFilenames = stub.calls
      .filter((c) => c.method === "UPLOAD")
      .map((c) => c.body.filename);
    assert.equal(uploadedFilenames.includes(originalBundle.assets[0].filename), false);
    assert.equal(uploadedFilenames.includes(originalBundle.assets[1].filename), true);
    assert.equal(uploadedFilenames.length, 4);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(rerunDir, { recursive: true, force: true });
  }
});

test("already-published release with peeled annotated tag returns complete via runPublication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-annotated-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);
    const bundle = buildCandidateBundle(dir, identity);
    const annotatedSha = "cccccccccccccccccccccccccccccccccccccccc";

    const stub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "tag", sha: annotatedSha } },
      annotatedTags: new Map([[annotatedSha, { object: { type: "commit", sha: COMMIT } }]]),
      initialReleases: [
        {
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
        },
      ],
    });

    let githubOutput = "";
    const result = await runPublication("prepare", {
      env: {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: COMMIT,
        AUTHORIZED_COMMIT: COMMIT,
        GITHUB_RUN_ID: RUN_ID,
        GITHUB_OUTPUT: "/tmp/out",
      },
      commit: COMMIT,
      read: sampleWorkspaceRead("0.1.0"),
      api: stub.api,
      directory: dir,
      download: async () => {},
      writeOutput: (_, text) => {
        githubOutput += text;
      },
    });

    assert.equal(result.plan, "complete");
    assert.equal(githubOutput, "plan=complete\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publication fails loudly without mutating on conflicting tag, draft, body, digest, or missing recovery candidates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-pub-conflict-"));
  const otherDir = mkdtempSync(join(tmpdir(), "release-pub-other-"));
  try {
    const identity = sampleIdentity("0.1.0");
    writePrimaryCandidates(dir, identity);
    const bundle = buildCandidateBundle(dir, identity);

    // 1. Pre-existing Git tag when no release exists -> conflict!
    const preTagStub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: COMMIT } },
    });
    await assert.rejects(
      () => preparePublication(preTagStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting pre-existing tag v0\.1\.0/,
    );

    // 2. Tag pointing to another commit -> conflict!
    const wrongTagStub = createGitHubStub({
      initialTag: { ref: "refs/tags/v0.1.0", object: { type: "commit", sha: OTHER_COMMIT } },
    });
    await assert.rejects(
      () => preparePublication(wrongTagStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting tag v0\.1\.0/,
    );

    // 3. Conflicting release body / missing candidate marker -> conflict!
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
      () => preparePublication(badBodyStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting Release notes/,
    );

    // 4. Existing draft conflicts with rebuilt candidate bytes -> conflict!
    writePrimaryCandidates(otherDir, identity, "-different");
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
    assert.equal(existingDraftStub.calls.some((c) => c.method !== "GET"), false);

    // 5. Conflicting asset digest on uploaded asset -> conflict!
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
      () => preparePublication(badDigestStub.api, identity, dir, RUN_ID, async () => {}),
      /Conflicting Release asset digest or state/,
    );

    // 6. Existing incomplete draft with expired/missing original run artifacts -> fail loudly, never rebuild!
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
    await assert.rejects(
      () => preparePublication(missingCandidatesStub.api, identity, otherDir, RUN_ID, async () => {}),
      /Original verified candidate artifacts are required to recover this draft/,
    );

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
