import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHANGELOG,
  LOCKFILE,
  RUST_TOOLCHAIN,
  SERVICE_LOCK,
  VERIFIED_CANDIDATE_MARKER,
  extractChangelogNotes,
  readRustToolchain,
  readServiceContract,
  readUniffiVersion,
  requireCommitSha,
  requireVersion,
  verifyWorkspaceVersion,
} from "./release-metadata.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MANIFEST_FILENAME = "release-manifest.json";
export const CHECKSUMS_FILENAME = "SHA256SUMS.txt";
export const DEFAULT_CANDIDATE_ARTIFACT_NAMES = [
  "release-candidate-source",
  "release-candidate-macos-ffi",
];

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const ALLOWED_MANIFEST_ASSET_KEYS = new Set([
  "rust_source",
  "macos_arm64_xcframework",
  "swift_bindings",
  "android_aar",
  "kotlin_bindings",
]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function contentTypeFor(filename) {
  if (filename.endsWith(".json")) return "application/json";
  if (filename.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (filename.endsWith(".tar.gz")) return "application/gzip";
  if (filename.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

export function standardAssetFilenames(version) {
  requireVersion(version);
  return {
    rust_source: `receiver-core-source-v${version}.tar.gz`,
    macos_arm64_xcframework: `ReceiverCoreFFI-v${version}-macos-arm64.xcframework.zip`,
    swift_bindings: `receiver-core-swift-v${version}.tar.gz`,
  };
}

export function releaseIdentity({
  commit,
  version,
  changelog,
  rustToolchain,
  uniffiVersion,
  serviceContract,
}) {
  const validCommit = requireCommitSha(commit, "authorized commit");
  const validVersion = requireVersion(version, "release version");
  const notes = extractChangelogNotes(changelog, validVersion);
  if (typeof rustToolchain !== "string" || !rustToolchain.trim()) {
    throw new Error("Expected rust_toolchain version");
  }
  const validUniffi = requireVersion(uniffiVersion, "uniffi version");
  if (
    !serviceContract ||
    typeof serviceContract.repository !== "string" ||
    !REPOSITORY_PATTERN.test(serviceContract.repository) ||
    typeof serviceContract.tag !== "string" ||
    !serviceContract.tag.trim()
  ) {
    throw new Error("Invalid service_contract metadata");
  }
  requireCommitSha(serviceContract.commit, "service_contract commit");

  return {
    commit: validCommit,
    version: validVersion,
    tag: `v${validVersion}`,
    notes,
    rustToolchain,
    uniffiVersion: validUniffi,
    serviceContract: {
      repository: serviceContract.repository,
      tag: serviceContract.tag,
      commit: serviceContract.commit,
    },
    filenames: standardAssetFilenames(validVersion),
  };
}

function assertAssetDigestAndSize(asset, label) {
  if (!asset || typeof asset !== "object") {
    throw new Error(`Missing ${label} asset descriptor`);
  }
  if (typeof asset.filename !== "string" || !SAFE_FILENAME_PATTERN.test(asset.filename)) {
    throw new Error(`Invalid filename for ${label}: ${String(asset.filename)}`);
  }
  if (typeof asset.sha256 !== "string" || !SHA256_PATTERN.test(asset.sha256)) {
    throw new Error(`Invalid sha256 for ${label}`);
  }
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error(`Invalid byte size for ${label}`);
  }
}

export function buildReleaseManifest(identity, assetDescriptors) {
  const { rust_source, macos_arm64_xcframework, swift_bindings, android_aar, kotlin_bindings } =
    assetDescriptors;

  const assets = {
    rust_source: {
      filename: identity.filenames.rust_source,
      sha256: rust_source.sha256,
      size: rust_source.size,
    },
    macos_arm64_xcframework: {
      filename: identity.filenames.macos_arm64_xcframework,
      sha256: macos_arm64_xcframework.sha256,
      size: macos_arm64_xcframework.size,
      target: "aarch64-apple-darwin",
      macos_deployment_target: "14.0",
    },
    swift_bindings: {
      filename: identity.filenames.swift_bindings,
      sha256: swift_bindings.sha256,
      size: swift_bindings.size,
      language: "swift",
    },
  };

  if (android_aar !== undefined) {
    assets.android_aar = { ...android_aar };
  }
  if (kotlin_bindings !== undefined) {
    assets.kotlin_bindings = {
      ...kotlin_bindings,
      language: kotlin_bindings.language ?? "kotlin",
    };
  }

  const manifest = {
    schema_version: 1,
    tag: identity.tag,
    version: identity.version,
    commit: identity.commit,
    rust_toolchain: identity.rustToolchain,
    uniffi_version: identity.uniffiVersion,
    service_contract: { ...identity.serviceContract },
    assets,
  };

  return validateReleaseManifest(manifest, identity);
}

export function validateReleaseManifest(manifest, identity = null) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Release manifest must be a JSON object");
  }
  if (manifest.schema_version !== 1) {
    throw new Error(`Unsupported release manifest schema_version: ${String(manifest.schema_version)}`);
  }
  const version = requireVersion(manifest.version, "manifest version");
  if (manifest.tag !== `v${version}`) {
    throw new Error(`Manifest tag (${manifest.tag}) does not match version (${version})`);
  }
  requireCommitSha(manifest.commit, "manifest commit");
  if (typeof manifest.rust_toolchain !== "string" || !manifest.rust_toolchain.trim()) {
    throw new Error("Manifest missing rust_toolchain");
  }
  requireVersion(manifest.uniffi_version, "manifest uniffi_version");

  const sc = manifest.service_contract;
  if (
    !sc ||
    typeof sc !== "object" ||
    typeof sc.repository !== "string" ||
    !REPOSITORY_PATTERN.test(sc.repository) ||
    typeof sc.tag !== "string" ||
    !sc.tag.trim()
  ) {
    throw new Error("Manifest has invalid service_contract");
  }
  requireCommitSha(sc.commit, "manifest service_contract.commit");

  if (!manifest.assets || typeof manifest.assets !== "object") {
    throw new Error("Manifest missing assets object");
  }
  for (const key of Object.keys(manifest.assets)) {
    if (!ALLOWED_MANIFEST_ASSET_KEYS.has(key)) {
      throw new Error(`Unexpected manifest asset key: ${key}`);
    }
  }

  const expectedNames = standardAssetFilenames(version);
  const { rust_source, macos_arm64_xcframework, swift_bindings, android_aar, kotlin_bindings } =
    manifest.assets;

  assertAssetDigestAndSize(rust_source, "rust_source");
  if (rust_source.filename !== expectedNames.rust_source) {
    throw new Error(`Unexpected rust_source filename: ${rust_source.filename}`);
  }

  assertAssetDigestAndSize(macos_arm64_xcframework, "macos_arm64_xcframework");
  if (macos_arm64_xcframework.filename !== expectedNames.macos_arm64_xcframework) {
    throw new Error(`Unexpected macos_arm64_xcframework filename: ${macos_arm64_xcframework.filename}`);
  }
  if (
    macos_arm64_xcframework.target !== "aarch64-apple-darwin" ||
    macos_arm64_xcframework.macos_deployment_target !== "14.0"
  ) {
    throw new Error("Invalid macos_arm64_xcframework target metadata");
  }

  assertAssetDigestAndSize(swift_bindings, "swift_bindings");
  if (swift_bindings.filename !== expectedNames.swift_bindings) {
    throw new Error(`Unexpected swift_bindings filename: ${swift_bindings.filename}`);
  }
  if (swift_bindings.language !== "swift") {
    throw new Error("Invalid swift_bindings language metadata");
  }

  if (android_aar !== undefined) {
    assertAssetDigestAndSize(android_aar, "android_aar");
  }
  if (kotlin_bindings !== undefined) {
    assertAssetDigestAndSize(kotlin_bindings, "kotlin_bindings");
    if (kotlin_bindings.language !== "kotlin") {
      throw new Error("Invalid kotlin_bindings language metadata");
    }
  }

  const filenames = Object.values(manifest.assets).map((asset) => asset.filename);
  if (new Set(filenames).size !== filenames.length) {
    throw new Error("Duplicate asset filenames in release manifest");
  }

  if (identity) {
    if (
      manifest.version !== identity.version ||
      manifest.tag !== identity.tag ||
      manifest.commit !== identity.commit ||
      manifest.rust_toolchain !== identity.rustToolchain ||
      manifest.uniffi_version !== identity.uniffiVersion ||
      sc.repository !== identity.serviceContract.repository ||
      sc.tag !== identity.serviceContract.tag ||
      sc.commit !== identity.serviceContract.commit
    ) {
      throw new Error("Release manifest identity conflicts with authorized release");
    }
  }

  return manifest;
}

export function renderSha256Sums(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("Expected nonempty list of checksum entries");
  }
  const seen = new Set();
  const lines = entries.map(({ filename, sha256 }) => {
    if (typeof filename !== "string" || !SAFE_FILENAME_PATTERN.test(filename)) {
      throw new Error(`Invalid checksum filename: ${String(filename)}`);
    }
    if (seen.has(filename)) {
      throw new Error(`Duplicate checksum filename: ${filename}`);
    }
    seen.add(filename);
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw new Error(`Invalid checksum digest for ${filename}`);
    }
    return `${sha256}  ${filename}`;
  });
  return `${lines.join("\n")}\n`;
}

export function parseSha256Sums(text) {
  if (typeof text !== "string" || !text.endsWith("\n")) {
    throw new Error("SHA256SUMS.txt must end with a newline");
  }
  const lines = text.slice(0, -1).split("\n");
  return lines.map((line) => {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS.txt line: ${line}`);
    }
    return { sha256: match[1], filename: match[2] };
  });
}

function validateCandidateMetadata(metadata, identity) {
  if (!metadata || typeof metadata !== "object") {
    throw new Error("Invalid verified candidate metadata");
  }
  if (
    metadata.schema_version !== 1 ||
    metadata.commit !== identity.commit ||
    metadata.version !== identity.version ||
    !metadata.assets ||
    typeof metadata.assets !== "object"
  ) {
    throw new Error("Verified candidate metadata conflicts with authorized release");
  }

  const requiredNames = [
    identity.filenames.rust_source,
    identity.filenames.macos_arm64_xcframework,
    identity.filenames.swift_bindings,
    MANIFEST_FILENAME,
    CHECKSUMS_FILENAME,
  ];
  const entries = Object.entries(metadata.assets);
  for (const required of requiredNames) {
    if (!Object.hasOwn(metadata.assets, required)) {
      throw new Error(`Verified candidate metadata is missing asset: ${required}`);
    }
  }
  const normalizedAssets = {};
  for (const [filename, descriptor] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!SAFE_FILENAME_PATTERN.test(filename)) {
      throw new Error(`Invalid asset filename in verified candidate metadata: ${filename}`);
    }
    if (
      !descriptor ||
      typeof descriptor !== "object" ||
      typeof descriptor.sha256 !== "string" ||
      !SHA256_PATTERN.test(descriptor.sha256) ||
      !Number.isSafeInteger(descriptor.size) ||
      descriptor.size <= 0
    ) {
      throw new Error(`Invalid digest or size in verified candidate metadata for ${filename}`);
    }
    normalizedAssets[filename] = { sha256: descriptor.sha256, size: descriptor.size };
  }

  return {
    schema_version: 1,
    commit: identity.commit,
    version: identity.version,
    assets: normalizedAssets,
  };
}

function canonicalCandidateJson(metadata, identity) {
  return JSON.stringify(validateCandidateMetadata(metadata, identity));
}

export function formatReleaseBody(identity, candidateMetadata) {
  return `${identity.notes}${VERIFIED_CANDIDATE_MARKER}${canonicalCandidateJson(candidateMetadata, identity)} -->`;
}

export function buildCandidateBundle(directory, identity, { optionalAssets = {} } = {}) {
  const readAssetFile = (filename) => {
    const filePath = join(directory, filename);
    if (!existsSync(filePath)) {
      throw new Error(`Missing release candidate asset: ${filename}`);
    }
    const bytes = readFileSync(filePath);
    if (bytes.length === 0) {
      throw new Error(`Release candidate asset is empty: ${filename}`);
    }
    return {
      filename,
      bytes,
      size: bytes.length,
      sha256: sha256Hex(bytes),
      contentType: contentTypeFor(filename),
    };
  };

  const rustSource = readAssetFile(identity.filenames.rust_source);
  const macosXcframework = readAssetFile(identity.filenames.macos_arm64_xcframework);
  const swiftBindings = readAssetFile(identity.filenames.swift_bindings);

  const primaryAssets = [rustSource, macosXcframework, swiftBindings];
  const manifestInput = {
    rust_source: { sha256: rustSource.sha256, size: rustSource.size },
    macos_arm64_xcframework: { sha256: macosXcframework.sha256, size: macosXcframework.size },
    swift_bindings: { sha256: swiftBindings.sha256, size: swiftBindings.size },
  };

  if (optionalAssets.android_aar) {
    const androidAsset = readAssetFile(optionalAssets.android_aar.filename);
    primaryAssets.push(androidAsset);
    manifestInput.android_aar = {
      ...optionalAssets.android_aar,
      filename: androidAsset.filename,
      sha256: androidAsset.sha256,
      size: androidAsset.size,
    };
  }
  if (optionalAssets.kotlin_bindings) {
    const kotlinAsset = readAssetFile(optionalAssets.kotlin_bindings.filename);
    primaryAssets.push(kotlinAsset);
    manifestInput.kotlin_bindings = {
      ...optionalAssets.kotlin_bindings,
      filename: kotlinAsset.filename,
      sha256: kotlinAsset.sha256,
      size: kotlinAsset.size,
      language: "kotlin",
    };
  }

  const manifest = buildReleaseManifest(identity, manifestInput);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestBytes = Buffer.from(manifestText, "utf8");
  writeFileSync(join(directory, MANIFEST_FILENAME), manifestBytes);
  const manifestAsset = {
    filename: MANIFEST_FILENAME,
    bytes: manifestBytes,
    size: manifestBytes.length,
    sha256: sha256Hex(manifestBytes),
    contentType: contentTypeFor(MANIFEST_FILENAME),
  };

  const checksumEntries = [...primaryAssets, manifestAsset].map(({ filename, sha256 }) => ({
    filename,
    sha256,
  }));
  const sha256SumsText = renderSha256Sums(checksumEntries);
  const sha256SumsBytes = Buffer.from(sha256SumsText, "utf8");
  writeFileSync(join(directory, CHECKSUMS_FILENAME), sha256SumsBytes);
  const sha256SumsAsset = {
    filename: CHECKSUMS_FILENAME,
    bytes: sha256SumsBytes,
    size: sha256SumsBytes.length,
    sha256: sha256Hex(sha256SumsBytes),
    contentType: contentTypeFor(CHECKSUMS_FILENAME),
  };

  const allAssets = [...primaryAssets, manifestAsset, sha256SumsAsset];
  const metadataAssets = {};
  for (const asset of allAssets) {
    metadataAssets[asset.filename] = { sha256: asset.sha256, size: asset.size };
  }
  const candidateMetadata = validateCandidateMetadata(
    {
      schema_version: 1,
      commit: identity.commit,
      version: identity.version,
      assets: metadataAssets,
    },
    identity,
  );

  return {
    manifest,
    sha256Sums: sha256SumsText,
    candidateMetadata,
    assets: allAssets,
  };
}

function hasLocalPrimaryCandidates(directory, identity, optionalAssets = {}) {
  const required = [
    identity.filenames.rust_source,
    identity.filenames.macos_arm64_xcframework,
    identity.filenames.swift_bindings,
    ...(optionalAssets.android_aar ? [optionalAssets.android_aar.filename] : []),
    ...(optionalAssets.kotlin_bindings ? [optionalAssets.kotlin_bindings.filename] : []),
  ];
  return required.every((filename) => existsSync(join(directory, filename)));
}

async function list(api, path, collection) {
  const results = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const response = await api("GET", `${path}${separator}per_page=100&page=${page}`);
    const items = collection ? response[collection] : response;
    results.push(...items);
    if (items.length < 100) return results;
  }
}

async function inspectTag(api, identity) {
  const tag = await api("GET", `/git/ref/tags/${identity.tag}`);
  if (!tag) return null;
  let object = tag.object;
  const visited = new Set();
  while (object?.type === "tag") {
    if (!/^[0-9a-f]{40}$/.test(object.sha) || visited.has(object.sha)) {
      throw new Error(`Invalid annotated tag ${identity.tag}`);
    }
    visited.add(object.sha);
    object = (await api("GET", `/git/tags/${object.sha}`)).object;
  }
  if (object?.type !== "commit" || object.sha !== identity.commit) {
    throw new Error(`Conflicting tag ${identity.tag}`);
  }
  return tag;
}

function validateRelease(identity, candidateMetadata, tag, id, release) {
  if (release.id !== id) throw new Error("Conflicting Release ID");
  if (
    release.name !== identity.tag ||
    release.tag_name !== identity.tag ||
    release.target_commitish !== identity.commit ||
    release.prerelease !== false ||
    typeof release.draft !== "boolean"
  ) {
    throw new Error("Conflicting Release identity");
  }
  if (release.draft && tag) {
    throw new Error(`Conflicting pre-existing tag ${identity.tag} for draft release`);
  }
  if (!release.draft && !tag) {
    throw new Error(`Published release ${identity.tag} is missing its Git tag`);
  }

  const prefix = `${identity.notes}${VERIFIED_CANDIDATE_MARKER}`;
  if (!release.body?.startsWith(prefix) || !release.body.endsWith(" -->")) {
    throw new Error("Conflicting Release notes or missing verified candidate metadata");
  }
  let parsedRecorded;
  try {
    parsedRecorded = JSON.parse(release.body.slice(prefix.length, -4));
  } catch {
    throw new Error("Malformed verified candidate metadata in Release body");
  }
  const recorded = validateCandidateMetadata(parsedRecorded, identity);
  if (
    candidateMetadata &&
    canonicalCandidateJson(candidateMetadata, identity) !== canonicalCandidateJson(recorded, identity)
  ) {
    throw new Error("Existing Release conflicts with verified candidate");
  }

  if (!Array.isArray(release.assets)) {
    throw new Error("Conflicting Release asset list");
  }
  const expectedAssets = recorded.assets;
  const uploadedNames = new Set();
  const startersByName = new Map();
  const seenNames = new Set();

  for (const asset of release.assets) {
    if (!asset || typeof asset.name !== "string" || !Object.hasOwn(expectedAssets, asset.name)) {
      throw new Error(`Conflicting Release asset identity: ${String(asset?.name)}`);
    }
    if (seenNames.has(asset.name)) {
      throw new Error(`Duplicate Release asset: ${asset.name}`);
    }
    seenNames.add(asset.name);

    const expected = expectedAssets[asset.name];
    const isUploaded =
      asset.state === "uploaded" &&
      asset.size === expected.size &&
      asset.size > 0 &&
      asset.digest === `sha256:${expected.sha256}`;
    const isStarter = release.draft && asset.state === "starter" && asset.size === 0;

    if (isUploaded) {
      uploadedNames.add(asset.name);
    } else if (isStarter) {
      startersByName.set(asset.name, asset);
    } else {
      throw new Error(`Conflicting Release asset digest or state for ${asset.name}`);
    }
  }

  const expectedCount = Object.keys(expectedAssets).length;
  const allUploaded = uploadedNames.size === expectedCount && startersByName.size === 0;
  if (!release.draft && !allUploaded) {
    throw new Error(`Published release ${identity.tag} is missing verified assets`);
  }

  return { tag, release, recorded, uploadedNames, startersByName, allUploaded };
}

async function inspect(api, identity, candidateMetadata = null, releaseId = undefined) {
  const tag = await inspectTag(api, identity);
  const releases = (await list(api, "/releases")).filter(
    (release) => release.tag_name === identity.tag || release.name === identity.tag,
  );
  if (releases.length > 1) throw new Error(`Conflicting releases for ${identity.tag}`);

  const listed = releases[0];
  if (!listed && releaseId === undefined) {
    if (tag) {
      throw new Error(`Conflicting pre-existing tag ${identity.tag}`);
    }
    return {
      tag: null,
      release: null,
      recorded: null,
      uploadedNames: new Set(),
      startersByName: new Map(),
      allUploaded: false,
    };
  }

  const id = releaseId ?? listed.id;
  if (listed && listed.id !== id) throw new Error("Conflicting Release ID");
  const release = await api("GET", `/releases/${id}`);
  return validateRelease(identity, candidateMetadata, tag, id, release);
}

export async function recoverCandidates(
  api,
  directory,
  identity,
  runId,
  download,
  { candidateArtifactNames = DEFAULT_CANDIDATE_ARTIFACT_NAMES, optionalAssets = {} } = {},
) {
  if (!/^\d+$/.test(String(runId ?? ""))) {
    throw new Error("Invalid original workflow run ID");
  }
  const runArtifacts = (await list(api, `/actions/runs/${runId}/artifacts`, "artifacts")).filter(
    (artifact) => !artifact.expired,
  );

  let foundCount = 0;
  for (const name of candidateArtifactNames) {
    const matches = runArtifacts.filter((artifact) => artifact.name === name);
    if (matches.length > 1) {
      throw new Error(`Multiple verified candidate artifacts named "${name}" in original run`);
    }
    if (matches.length === 1) foundCount += 1;
  }

  if (foundCount < candidateArtifactNames.length) {
    return null;
  }

  mkdirSync(directory, { recursive: true });
  for (const name of candidateArtifactNames) {
    await download(String(runId), name, directory);
  }
  return buildCandidateBundle(directory, identity, { optionalAssets });
}

export async function preparePublication(
  api,
  identity,
  directory,
  runId,
  download,
  options = {},
) {
  const state = await inspect(api, identity);
  if (state.release && !state.release.draft) return "complete";

  const recovered = await recoverCandidates(api, directory, identity, runId, download, options);
  if (recovered) {
    await inspect(api, identity, recovered.candidateMetadata);
    return "publish";
  }

  if (state.allUploaded) return "publish";
  if (state.release) {
    throw new Error("Original verified candidate artifacts are required to recover this draft");
  }
  return "build";
}

async function finalizeRelease(api, identity, candidateMetadata, releaseId) {
  const preFinalize = await inspect(api, identity, candidateMetadata, releaseId);
  if (!preFinalize.allUploaded) {
    throw new Error("Release asset uploads were not verified");
  }
  if (!preFinalize.release.draft) return { status: "already-published", releaseId };

  const published = await api("PATCH", `/releases/${releaseId}`, { draft: false });
  if (published.draft !== false) throw new Error("Release remains a draft");
  const tag = await inspectTag(api, identity);
  validateRelease(identity, candidateMetadata, tag, releaseId, published);
  return { status: "published", releaseId };
}

export async function publishRelease(
  api,
  identity,
  directory,
  runId,
  download,
  options = {},
) {
  let state = await inspect(api, identity);
  if (state.release && !state.release.draft) {
    return { status: "already-published", releaseId: state.release.id };
  }

  if (state.release && state.allUploaded) {
    let verified = null;
    if (hasLocalPrimaryCandidates(directory, identity, options.optionalAssets)) {
      verified = buildCandidateBundle(directory, identity, options);
    } else if (/^\d+$/.test(String(runId ?? ""))) {
      verified = await recoverCandidates(api, directory, identity, runId, download, options);
    }
    return finalizeRelease(
      api,
      identity,
      verified?.candidateMetadata ?? state.recorded,
      state.release.id,
    );
  }

  let bundle;
  if (hasLocalPrimaryCandidates(directory, identity, options.optionalAssets)) {
    bundle = buildCandidateBundle(directory, identity, options);
  } else {
    bundle = await recoverCandidates(api, directory, identity, runId, download, options);
    if (!bundle) {
      throw new Error("Verified candidate artifacts are missing and could not be recovered");
    }
  }

  state = await inspect(api, identity, bundle.candidateMetadata, state.release?.id);
  if (!state.release) {
    const created = await api("POST", "/releases", {
      tag_name: identity.tag,
      target_commitish: identity.commit,
      name: identity.tag,
      body: formatReleaseBody(identity, bundle.candidateMetadata),
      draft: true,
      prerelease: false,
    });
    state = await inspect(api, identity, bundle.candidateMetadata, created.id);
  }

  if (!state.release.draft) {
    return { status: "already-published", releaseId: state.release.id };
  }

  for (const asset of bundle.assets) {
    if (state.uploadedNames.has(asset.filename)) continue;
    const starter = state.startersByName.get(asset.filename);
    if (starter) {
      await api("DELETE", `/releases/assets/${starter.id}`);
    }
    await api("UPLOAD", `/releases/${state.release.id}/assets`, {
      filename: asset.filename,
      bytes: asset.bytes,
      contentType: asset.contentType,
    });
  }

  return finalizeRelease(api, identity, bundle.candidateMetadata, state.release.id);
}

export function githubApi(repository, token) {
  if (!token || !REPOSITORY_PATTERN.test(repository ?? "")) {
    throw new Error("Missing GitHub publication configuration");
  }
  return async (method, path, body) => {
    const upload = method === "UPLOAD";
    const url = upload
      ? `https://uploads.github.com/repos/${repository}${path}?name=${encodeURIComponent(body.filename)}`
      : `https://api.github.com/repos/${repository}${path}`;
    const response = await fetch(url, {
      method: upload ? "POST" : method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body
          ? {
              "Content-Type": upload
                ? body.contentType ?? "application/octet-stream"
                : "application/json",
            }
          : {}),
      },
      ...(body ? { body: upload ? body.bytes : JSON.stringify(body) } : {}),
      redirect: "error",
    });
    if (method === "GET" && path.startsWith("/git/ref/tags/") && response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path} failed (${response.status})`);
    }
    return response.status === 204 ? null : response.json();
  };
}

export function loadWorkspaceReleaseIdentity(read, commit) {
  const { version } = verifyWorkspaceVersion(read, { requireChangelog: true });
  return releaseIdentity({
    commit,
    version,
    changelog: read(CHANGELOG),
    rustToolchain: readRustToolchain(read(RUST_TOOLCHAIN)),
    uniffiVersion: readUniffiVersion(read(LOCKFILE)),
    serviceContract: readServiceContract(read(SERVICE_LOCK)),
  });
}

export async function runPublication(
  command,
  {
    env,
    commit,
    read,
    api,
    directory,
    download,
    options = {},
    writeOutput = (path, content) => appendFileSync(path, content),
  },
) {
  if (
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    commit !== env.AUTHORIZED_COMMIT ||
    commit !== env.GITHUB_SHA
  ) {
    throw new Error("Unauthorized release event or checkout");
  }
  const identity = loadWorkspaceReleaseIdentity(read, commit);
  if (command === "prepare") {
    const tempDir = directory ? null : mkdtempSync(join(tmpdir(), "receiver-core-prepare-"));
    try {
      const plan = await preparePublication(
        api,
        identity,
        directory ?? tempDir,
        env.GITHUB_RUN_ID,
        download,
        options,
      );
      if (env.GITHUB_OUTPUT) {
        writeOutput(env.GITHUB_OUTPUT, `plan=${plan}\n`);
      }
      console.log(`Release ${identity.tag}: ${plan}`);
      return { command, plan, tag: identity.tag };
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  }
  if (command === "publish") {
    const result = await publishRelease(api, identity, directory, env.GITHUB_RUN_ID, download, options);
    console.log(`Release ${identity.tag}: ${result.status}`);
    return { command, ...result, tag: identity.tag };
  }
  throw new Error("Expected prepare or publish");
}

function defaultReadFromRoot(rootDir) {
  return (relPath) => {
    try {
      return readFileSync(join(rootDir, relPath), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  let directory = process.env.RELEASE_CANDIDATES_DIR
    ? resolve(process.env.RELEASE_CANDIDATES_DIR)
    : null;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--dir") directory = resolve(rest[++index]);
    else throw new Error(`Unknown option: ${rest[index]}`);
  }
  return { command, directory };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { command, directory } = parseCliArgs(process.argv.slice(2));
    const env = process.env;
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: DEFAULT_ROOT,
      encoding: "utf8",
    }).trim();
    const targetDir =
      directory ?? (command === "publish" ? join(DEFAULT_ROOT, "target", "release") : null);
    await runPublication(command, {
      env,
      commit,
      read: defaultReadFromRoot(DEFAULT_ROOT),
      api: githubApi(env.GITHUB_REPOSITORY, env.GH_TOKEN),
      directory: targetDir,
      download: (runId, name, destination) =>
        execFileSync(
          "gh",
          [
            "run",
            "download",
            runId,
            "--repo",
            env.GITHUB_REPOSITORY,
            "--name",
            name,
            "--dir",
            destination,
          ],
          { stdio: "inherit" },
        ),
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
