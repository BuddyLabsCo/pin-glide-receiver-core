import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  VERIFIED_CANDIDATE_MARKER,
  extractChangelogNotes,
  requireCommitSha,
  requireVersion,
  validateServiceContract,
} from "./release-metadata.mjs";

export const MANIFEST_FILENAME = "release-manifest.json";
export const CHECKSUMS_FILENAME = "SHA256SUMS.txt";
export const WINDOWS_VERIFICATION_FILENAME = "windows-verification.json";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const ALLOWED_MANIFEST_ASSET_KEYS = new Set([
  "rust_source",
  "macos_arm64_xcframework",
  "swift_bindings",
  "android_aar",
  "kotlin_bindings",
]);

export function sha256Hex(bytes) {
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
  changelog = null,
  notes = null,
  rustToolchain,
  uniffiVersion,
  serviceContract,
}) {
  const validCommit = requireCommitSha(commit, "authorized commit");
  const validVersion = requireVersion(version, "release version");
  const resolvedNotes =
    typeof notes === "string" && notes.trim() && !notes.includes(VERIFIED_CANDIDATE_MARKER)
      ? notes.trim()
      : extractChangelogNotes(changelog, validVersion);
  if (typeof rustToolchain !== "string" || !rustToolchain.trim()) {
    throw new Error("Expected rust_toolchain version");
  }
  const validUniffi = requireVersion(uniffiVersion, "uniffi version");
  const validServiceContract = validateServiceContract(serviceContract, "service_contract");

  return {
    commit: validCommit,
    version: validVersion,
    tag: `v${validVersion}`,
    notes: resolvedNotes,
    rustToolchain,
    uniffiVersion: validUniffi,
    serviceContract: validServiceContract,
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
  const sc = validateServiceContract(manifest.service_contract, "manifest service_contract");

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

export function validateCandidateMetadata(metadata, identity) {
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

export function canonicalCandidateJson(metadata, identity) {
  return JSON.stringify(validateCandidateMetadata(metadata, identity));
}

export function formatReleaseBody(identity, candidateMetadata) {
  return `${identity.notes}${VERIFIED_CANDIDATE_MARKER}${canonicalCandidateJson(candidateMetadata, identity)} -->`;
}

export function buildWindowsVerificationReceipt(identity, sourcePath) {
  if (!existsSync(sourcePath)) {
    throw new Error(`Core Source Bundle not found for Windows verification receipt: ${sourcePath}`);
  }
  const bytes = readFileSync(sourcePath);
  if (bytes.length === 0) {
    throw new Error(`Core Source Bundle is empty: ${sourcePath}`);
  }
  return {
    schema_version: 1,
    commit: identity.commit,
    version: identity.version,
    source_bundle: {
      filename: identity.filenames.rust_source,
      sha256: sha256Hex(bytes),
    },
    verified: true,
  };
}

export function writeWindowsVerificationReceipt(identity, sourcePath, outputPath) {
  const receipt = buildWindowsVerificationReceipt(identity, sourcePath);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

export function validateWindowsVerificationReceipt(receipt, identity, sourceAsset) {
  if (!receipt || typeof receipt !== "object") {
    throw new Error("Invalid Windows verification receipt");
  }
  if (
    receipt.schema_version !== 1 ||
    receipt.verified !== true ||
    receipt.commit !== identity.commit ||
    receipt.version !== identity.version ||
    !receipt.source_bundle ||
    receipt.source_bundle.filename !== sourceAsset.filename ||
    receipt.source_bundle.sha256 !== sourceAsset.sha256
  ) {
    throw new Error("Windows verification receipt conflicts with authorized Core Source Bundle");
  }
  return receipt;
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
