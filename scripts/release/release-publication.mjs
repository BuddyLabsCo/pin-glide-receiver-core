import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CHECKSUMS_FILENAME,
  MANIFEST_FILENAME,
  WINDOWS_VERIFICATION_FILENAME,
  buildCandidateBundle,
  buildReleaseManifest,
  buildWindowsVerificationReceipt,
  canonicalCandidateJson,
  formatReleaseBody,
  parseSha256Sums,
  releaseIdentity,
  renderSha256Sums,
  standardAssetFilenames,
  validateCandidateMetadata,
  validateReleaseManifest,
  validateWindowsVerificationReceipt,
  writeWindowsVerificationReceipt,
} from "./release-manifest.mjs";
import {
  DEFAULT_ROOT,
  LOCKFILE,
  REPOSITORY_PATTERN,
  RUST_TOOLCHAIN,
  SERVICE_LOCK,
  VERIFIED_CANDIDATE_MARKER,
  defaultReadFromRoot,
  readRustToolchain,
  readServiceContract,
  readUniffiVersion,
  requireOptionValue,
  verifyWorkspaceVersion,
} from "./release-metadata.mjs";

export {
  CHECKSUMS_FILENAME,
  MANIFEST_FILENAME,
  WINDOWS_VERIFICATION_FILENAME,
  buildCandidateBundle,
  buildReleaseManifest,
  buildWindowsVerificationReceipt,
  formatReleaseBody,
  parseSha256Sums,
  releaseIdentity,
  renderSha256Sums,
  standardAssetFilenames,
  validateReleaseManifest,
  validateWindowsVerificationReceipt,
  writeWindowsVerificationReceipt,
};

export const WINDOWS_VERIFICATION_ARTIFACT_NAME = "release-verification-windows";
export const DEFAULT_CANDIDATE_ARTIFACT_NAMES = [
  "release-candidate-source",
  "release-candidate-macos-ffi",
  WINDOWS_VERIFICATION_ARTIFACT_NAME,
];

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

function verifyWindowsReceiptInDirectory(directory, identity, bundle, { required = false } = {}) {
  const receiptPath = join(directory, WINDOWS_VERIFICATION_FILENAME);
  if (!existsSync(receiptPath)) {
    if (required) {
      throw new Error(
        `Missing Windows verification receipt (${WINDOWS_VERIFICATION_FILENAME}) for ${identity.tag}`,
      );
    }
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON in ${WINDOWS_VERIFICATION_FILENAME}: ${error.message}`);
  }
  const sourceAsset = bundle.assets.find((asset) => asset.filename === identity.filenames.rust_source);
  return validateWindowsVerificationReceipt(parsed, identity, sourceAsset);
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
  const expectedRef = `refs/tags/${identity.tag}`;
  const response = await api("GET", `/git/ref/tags/${identity.tag}`);
  if (!response) return null;
  const tag = Array.isArray(response)
    ? response.find((entry) => entry?.ref === expectedRef) ?? null
    : response;
  if (!tag) return null;
  if (tag.ref !== expectedRef) {
    throw new Error(`Conflicting tag ${identity.tag}`);
  }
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
  identity,
  directory,
  runId,
  download,
  {
    candidateArtifactNames = DEFAULT_CANDIDATE_ARTIFACT_NAMES,
    optionalAssets = {},
    requireWindowsReceipt = candidateArtifactNames.includes(WINDOWS_VERIFICATION_ARTIFACT_NAME),
  } = {},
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
  const bundle = buildCandidateBundle(directory, identity, { optionalAssets });
  verifyWindowsReceiptInDirectory(directory, identity, bundle, {
    required: requireWindowsReceipt,
  });
  return bundle;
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

  const recovered = await recoverCandidates(api, identity, directory, runId, download, options);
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
      verifyWindowsReceiptInDirectory(directory, identity, verified, { required: false });
    } else if (/^\d+$/.test(String(runId ?? ""))) {
      verified = await recoverCandidates(api, identity, directory, runId, download, options);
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
    verifyWindowsReceiptInDirectory(directory, identity, bundle, {
      required: Boolean(options.requireWindowsReceipt),
    });
  } else {
    bundle = await recoverCandidates(api, identity, directory, runId, download, options);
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
  const { version, notes } = verifyWorkspaceVersion(read, { requireChangelog: true });
  return releaseIdentity({
    commit,
    version,
    notes,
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
    const result = await publishRelease(
      api,
      identity,
      directory,
      env.GITHUB_RUN_ID,
      download,
      options,
    );
    console.log(`Release ${identity.tag}: ${result.status}`);
    return { command, ...result, tag: identity.tag };
  }
  throw new Error("Expected prepare or publish");
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const parsed = {
    command,
    directory: process.env.RELEASE_CANDIDATES_DIR
      ? resolve(process.env.RELEASE_CANDIDATES_DIR)
      : null,
    sourcePath: null,
    outputPath: null,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--dir") {
      parsed.directory = resolve(requireOptionValue(rest, index, "--dir"));
      index += 1;
    } else if (arg === "--source") {
      if (command !== "record-windows-verification") {
        throw new Error(`Option --source is only valid for record-windows-verification`);
      }
      parsed.sourcePath = resolve(requireOptionValue(rest, index, "--source"));
      index += 1;
    } else if (arg === "--output") {
      if (command !== "record-windows-verification") {
        throw new Error(`Option --output is only valid for record-windows-verification`);
      }
      parsed.outputPath = resolve(requireOptionValue(rest, index, "--output"));
      index += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const env = process.env;
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: DEFAULT_ROOT,
      encoding: "utf8",
    }).trim();
    const read = defaultReadFromRoot(DEFAULT_ROOT);

    if (args.command === "record-windows-verification") {
      const identity = loadWorkspaceReleaseIdentity(read, commit);
      const sourcePath =
        args.sourcePath ??
        join(args.directory ?? join(DEFAULT_ROOT, "target", "release"), identity.filenames.rust_source);
      const outputPath =
        args.outputPath ??
        join(args.directory ?? join(DEFAULT_ROOT, "target", "release"), WINDOWS_VERIFICATION_FILENAME);
      const receipt = writeWindowsVerificationReceipt(identity, sourcePath, outputPath);
      console.log(
        `Recorded Windows verification receipt for ${identity.tag} (${receipt.source_bundle.sha256}).`,
      );
    } else {
      const targetDir =
        args.directory ?? (args.command === "publish" ? join(DEFAULT_ROOT, "target", "release") : null);
      await runPublication(args.command, {
        env,
        commit,
        read,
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
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
