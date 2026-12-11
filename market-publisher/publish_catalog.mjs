import { execFile as execFileCallback } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
export const MAX_APK_BYTES = 250 * 1024 * 1024;
const MAX_CATALOG_BYTES = 512 * 1024;
const MAX_PROVENANCE_BYTES = 128 * 1024;
const MAX_PLUGINS = 200;
const DEV_CATALOG_URL = "https://aegorsuch.github.io/weartak-takwerx-market/catalog.json";
const DEV_PROVENANCE_PREFIX = Buffer.from("WEARTAK-DEV-PROVENANCE\0", "utf8");
const DEV_HOST_PROFILE = {
  repository: "aegorsuch/weartak-wearos",
  packageName: "com.weartak.wearos.dev",
  releaseTag: "WearTAK-Dev",
  signerSha256: "a3ed63aa088d53fcd0b5e3f2dabeda4cf06775bbaa0b5d29e4d4a286a16d4830",
  requiredAbis: ["armeabi-v7a", "x86_64"],
};
const CATALOG_TARGETS = new Map([
  ["wearos", {
    productId: "weartak-wearos",
    repository: "aegorsuch/weartak-wearos",
    packageName: "com.weartak.wearos",
    configFile: "approved-repositories.json",
    catalogUrl: "https://aegorsuch.github.io/weartak-wearos/catalog.json",
    stableCatalogUrl: "https://aegorsuch.github.io/weartak-wearos/stable/catalog.json",
    outputDirectory: "site",
  }],
  ["tracker", {
    productId: "weartak-tracker",
    repository: "aegorsuch/weartak-tracker",
    packageName: "com.tak.weartak_tracker",
    configFile: "approved-tracker-repositories.json",
    catalogUrl: "https://aegorsuch.github.io/weartak-tracker/catalog.json",
    outputDirectory: "tracker-site",
  }],
]);
const PRODUCT_IDS = new Set([...CATALOG_TARGETS.values()].map((profile) => profile.productId));
const EDITION_IDS = new Set(["civ", "mil"]);
const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function catalogTarget(target) {
  const profile = CATALOG_TARGETS.get(target);
  if (!profile) throw new Error("Catalog target must be 'wearos', 'tracker', or 'shared'.");
  return profile;
}

function requireHttps(rawUrl, label) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`${label} must be an HTTPS URL without credentials or a fragment.`);
  }
  return url;
}

async function fetchHttps(fetchImpl, rawUrl, accept, { githubAssetRedirects = false } = {}) {
  let url = requireHttps(rawUrl, "Request URL");
  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    const headers = {
      Accept: accept,
      "User-Agent": "WearTAK-Market-Catalog-Publisher",
    };
    if ((url.hostname === "api.github.com" || url.hostname === "github.com") &&
        process.env.GITHUB_TOKEN) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    const response = await fetchImpl(url, {
      headers,
      redirect: "manual",
    });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirectCount === 5) {
      throw new Error("Release request exceeded redirect limit.");
    }
    const nextUrl = requireHttps(new URL(location, url).toString(), "Redirect URL");
    if (githubAssetRedirects &&
        nextUrl.hostname !== "github.com" &&
        nextUrl.hostname !== "githubusercontent.com" &&
        !nextUrl.hostname.endsWith(".githubusercontent.com")) {
      throw new Error("GitHub release APK redirected to an untrusted host.");
    }
    url = nextUrl;
  }
  throw new Error("Release request exceeded redirect limit.");
}

async function getJson(fetchImpl, url, repository) {
  const response = await fetchHttps(fetchImpl, url, "application/vnd.github+json");
  if (response.status === 404) return null;
  if (!response.ok) {
    const details = [];
    for (const [header, maximum] of [
      ["x-ratelimit-remaining", 1000000000],
      ["x-ratelimit-reset", 9999999999],
      ["retry-after", 86400],
    ]) {
      const value = response.headers.get(header);
      if (value !== null && /^[0-9]{1,10}$/.test(value) && Number(value) <= maximum) {
        details.push(`${header}=${value}`);
      }
    }
    const requestId = response.headers.get("x-github-request-id");
    if (requestId && /^[a-f0-9]{1,16}(?::[a-f0-9]{1,16}){3,5}$/i.test(requestId)) {
      details.push(`x-github-request-id=${requestId}`);
    }
    const suffix = details.length ? `; ${details.join("; ")}` : "";
    throw new Error(`GitHub release API request failed for '${repository}' (HTTP ${response.status}${suffix}).`);
  }
  return response.json();
}

export async function fetchPreviousCatalog(
  fetchImpl,
  publicKeyBase64,
  target = "wearos",
  feed = "root",
) {
  if (feed !== "root" && feed !== "stable") {
    throw new Error("Previously published catalog feed must be 'root' or 'stable'.");
  }
  const profile = target === "wearos-dev" ? null : catalogTarget(target);
  if (feed === "stable" && target !== "wearos") {
    throw new Error("Stable feed is available only for the WearOS catalog target.");
  }
  const catalogUrl = target === "wearos-dev"
    ? DEV_CATALOG_URL
    : feed === "stable" ? profile.stableCatalogUrl || profile.catalogUrl : profile.catalogUrl;
  const response = await fetchHttps(fetchImpl, catalogUrl, "application/json");
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Previously published catalog request failed (HTTP ${response.status}).`);
  }
  const bytes = await readLimitedBody(response, MAX_CATALOG_BYTES, "Previously published catalog");
  let envelope;
  let payload;
  let signature;
  let publicKey;
  try {
    envelope = JSON.parse(bytes.toString("utf8"));
    payload = Buffer.from(envelope.payload, "base64");
    signature = Buffer.from(envelope.signature, "base64");
    publicKey = createPublicKey({
      key: Buffer.from(publicKeyBase64, "base64"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new Error("Previously published catalog envelope is invalid.");
  }
  if (!verify(null, payload, publicKey, signature)) {
    throw new Error("Previously published catalog signature is invalid.");
  }
  let catalog;
  try {
    catalog = JSON.parse(payload.toString("utf8"));
  } catch {
    throw new Error("Previously published catalog payload is invalid.");
  }
  if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.plugins) ||
      catalog.plugins.length > MAX_PLUGINS) {
    throw new Error("Previously published catalog schema is invalid.");
  }
  return catalog;
}

export async function fetchPreviousForBuild(fetchImpl, publicKeyBase64) {
  return await fetchPreviousCatalog(fetchImpl, publicKeyBase64, "wearos", "stable") ||
    await fetchPreviousCatalog(fetchImpl, publicKeyBase64, "wearos");
}

async function readLimitedBody(response, limit, label = "Release APK") {
  if (!response.body) throw new Error(`${label} response is empty.`);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`${label} exceeds size limit.`);
    }
    chunks.push(Buffer.from(value));
  }
  if (total === 0) throw new Error(`${label} response is empty.`);
  return Buffer.concat(chunks, total);
}

export function parseSignerSha256(apksignerOutput) {
  const matches = [...apksignerOutput.matchAll(
    /^\s*Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f:]+)\s*$/gim,
  )];
  if (matches.length !== 1) {
    throw new Error("APK must have exactly one verifiable signing certificate.");
  }
  const digest = matches[0][1].replaceAll(":", "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error("APK signing certificate digest is invalid.");
  }
  return digest;
}

async function runApkTool(binary, args) {
  try {
    const { stdout } = await execFile(binary, args, {
      encoding: "utf8",
      windowsHide: true,
      shell: process.platform === "win32",
    });
    return stdout.trim();
  } catch (error) {
    throw new Error(`APK inspection failed (${path.basename(binary)}): ${error.message}`);
  }
}

async function inspectApk(apkBytes, _asset, source) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "weartak-market-"));
  const apkPath = path.join(tempDir, "release.apk");
  try {
    await writeFile(apkPath, apkBytes, { flag: "wx" });
    const packageName = await runApkTool(
      process.env.APKANALYZER || "apkanalyzer",
      ["manifest", "application-id", apkPath],
    );
    const versionCodeText = await runApkTool(
      process.env.APKANALYZER || "apkanalyzer",
      ["manifest", "version-code", apkPath],
    );
    const versionName = await runApkTool(
      process.env.APKANALYZER || "apkanalyzer",
      ["manifest", "version-name", apkPath],
    );
    const signerOutput = await runApkTool(
      process.env.APKSIGNER || "apksigner",
      ["verify", "--verbose", "--print-certs", apkPath],
    );
    const nativeAbis = source?.hostUpdate &&
      source.packageName === DEV_HOST_PROFILE.packageName
      ? [...new Set((await runApkTool(
        process.env.APKANALYZER || "apkanalyzer",
        ["files", "list", apkPath],
      )).split(/\r?\n/).flatMap((file) => {
        const match = file.match(/^\/?lib\/([^/]+)\/[^/]+\.so$/);
        return match ? [match[1]] : [];
      }))].sort()
      : undefined;
    const versionCode = Number(versionCodeText);
    if (!PACKAGE_PATTERN.test(packageName) || !Number.isSafeInteger(versionCode) ||
        versionCode <= 0 || !versionName) {
      throw new Error("APK package or version metadata is invalid.");
    }
    return {
      packageName,
      versionName,
      versionCode,
      signerSha256: parseSignerSha256(signerOutput),
      ...(nativeAbis ? { nativeAbis } : {}),
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function validBounds(range) {
  return Number.isSafeInteger(range.minHostVersionCode) && range.minHostVersionCode > 0 &&
    (range.maxHostVersionCode === null ||
      (Number.isSafeInteger(range.maxHostVersionCode) &&
        range.maxHostVersionCode >= range.minHostVersionCode));
}

function validateCompatibility(source, schemaVersion) {
  if (schemaVersion === 1) {
    if (!validBounds(source)) {
      throw new Error(`Approved repository '${source.repo}' has invalid host-version bounds.`);
    }
    return;
  }
  const targets = source.targets;
  if (!Array.isArray(targets) || targets.length === 0 ||
      targets.some((item) => !item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).length !== 4 ||
        !Object.hasOwn(item, "productId") || !PRODUCT_IDS.has(item.productId) ||
        !Object.hasOwn(item, "editionIds") || !Array.isArray(item.editionIds) ||
        item.editionIds.length === 0 ||
        item.editionIds.some((id) => !EDITION_IDS.has(id)) ||
        new Set(item.editionIds).size !== item.editionIds.length ||
        !Object.hasOwn(item, "minHostVersionCode") ||
        !Object.hasOwn(item, "maxHostVersionCode") || !validBounds(item)) ||
      new Set(targets.map((item) => item.productId)).size !== targets.length ||
      ["minHostVersionCode", "maxHostVersionCode", "productIds", "editionIds", "hostVersionRanges"]
        .some((field) => Object.hasOwn(source, field))) {
    throw new Error(`Approved repository '${source.repo}' has invalid targets.`);
  }
}

function validateSource(source, target, schemaVersion) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Approved repository entry is invalid.");
  }
  const textLimits = {
    owner: 100,
    repo: 100,
    id: 100,
    name: 100,
    description: 1000,
    publisher: 100,
  };
  for (const [field, maxLength] of Object.entries(textLimits)) {
    if (typeof source[field] !== "string" || !source[field].trim()) {
      throw new Error(`Approved repository has invalid '${field}'.`);
    }
    if (source[field].length > maxLength) {
      throw new Error(`Approved repository '${source.repo}' has an oversized '${field}'.`);
    }
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(source.owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(source.repo)) {
    throw new Error("Approved repository name is invalid.");
  }
  if (target === "wearos-dev") {
    if (!source.name.endsWith(" Dev")) {
      throw new Error(`Dev repository '${source.repo}' display name must end with ' Dev'.`);
    }
    if (source.hostUpdate) {
      if (`${source.owner.toLowerCase()}/${source.repo.toLowerCase()}` !== DEV_HOST_PROFILE.repository ||
          source.id !== "weartak-dev" ||
          source.name !== "WearTAK Dev" ||
          source.publisher !== "WearTAK" ||
          source.packageName !== DEV_HOST_PROFILE.packageName ||
          source.releaseTag !== DEV_HOST_PROFILE.releaseTag ||
          !/^[0-9a-f]{64}$/.test(source.expectedSignerSha256 || "") ||
          source.expectedSignerSha256 !== DEV_HOST_PROFILE.signerSha256 ||
          !Number.isSafeInteger(source.minimumInstalledVersionCode) ||
          source.minimumInstalledVersionCode < 1 ||
          typeof source.provenancePublicKey !== "string" ||
          !source.provenancePublicKey ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source.provenancePublicKey) ||
          Object.hasOwn(source, "provenanceAssetPattern")) {
        throw new Error("WearTAK Dev host approval requires pinned package, signer, local provenance key and release.");
      }
    } else if (typeof source.releaseTag !== "string" ||
        !/^dev-[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(source.releaseTag) ||
        !/^[0-9a-f]{64}$/.test(source.expectedApkSha256 || "")) {
      throw new Error(`Dev repository '${source.repo}' requires a pinned Dev tag and APK digest.`);
    }
  } else if (Object.hasOwn(source, "releaseTag") || Object.hasOwn(source, "expectedApkSha256")) {
    throw new Error("Dev release pins are only supported by the WearOS Dev target.");
  }
  validateCompatibility(source, schemaVersion);
  if (!["official", "community"].includes(source.publisherType) ||
      typeof source.hostUpdate !== "boolean") {
    throw new Error(`Approved repository '${source.repo}' has invalid publisher policy.`);
  }
  if (target === "wearos-dev" && !source.hostUpdate &&
      (source.minHostVersionCode !== 1 || source.maxHostVersionCode !== null)) {
    throw new Error(
      `Dev plugin '${source.repo}' must support all Dev host versions.`,
    );
  }
  const wearOsPluginRange = !source.hostUpdate &&
    (target === "wearos" ? source
      : target === "shared"
        ? source.targets.find((item) => item.productId === "weartak-wearos")
        : null);
  if (wearOsPluginRange &&
      (wearOsPluginRange.minHostVersionCode !== 1 ||
        wearOsPluginRange.maxHostVersionCode !== null)) {
    throw new Error(
      `WearOS plugin '${source.repo}' must support all Release host versions.`,
    );
  }
  if (source.hostUpdate) {
    const isDevHost = target === "wearos-dev" &&
      `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}` === DEV_HOST_PROFILE.repository &&
      source.packageName === DEV_HOST_PROFILE.packageName;
    const hostTarget = isDevHost ? "wearos-dev" : target === "shared"
      ? [...CATALOG_TARGETS.entries()].find(([, host]) =>
        host.packageName === source.packageName &&
        `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}` === host.repository)?.[0]
      : target;
    const profile = hostTarget === "wearos-dev"
      ? DEV_HOST_PROFILE : hostTarget && catalogTarget(hostTarget);
    if (source.publisherType !== "official" ||
        !profile ||
        source.packageName !== profile.packageName ||
        `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}` !== profile.repository ||
        (schemaVersion === 2 &&
          (source.targets.length !== 1 || source.targets[0].productId !== profile.productId))) {
      throw new Error(`Only the official ${target} repository and package may publish host updates.`);
    }
    if (hostTarget === "wearos-dev" &&
        (!validBounds(source) || source.expectedSignerSha256 !== profile.signerSha256)) {
      throw new Error("WearTAK Dev host updates require reviewed bounds and the pinned Dev signer.");
    }
    if (hostTarget === "tracker" && !/^[0-9a-f]{64}$/.test(source.expectedSignerSha256 || "")) {
      throw new Error("Tracker host updates require an approved signer.");
    }
  } else if (source.publisherType !== "community" ||
      typeof source.packageName !== "string" ||
      !PACKAGE_PATTERN.test(source.packageName) ||
      !/^[0-9a-f]{64}$/.test(source.expectedSignerSha256 || "")) {
    throw new Error("Community entries require an approved package and signer.");
  }
  if (!source.hostUpdate &&
      ([...CATALOG_TARGETS.values()].some((host) => host.packageName === source.packageName) ||
        source.packageName === "com.weartak.wearos.dev")) {
    throw new Error("Community repository cannot publish a WearTAK host package.");
  }
  if (typeof source.assetPattern !== "string" || source.assetPattern.length > 200) {
    throw new Error(`Approved repository '${source.repo}' has an invalid asset pattern.`);
  }
  try {
    new RegExp(source.assetPattern);
  } catch {
    throw new Error(`Approved repository '${source.repo}' has an invalid asset pattern.`);
  }
}

function releaseFingerprint(release, assets) {
  const releaseAssets = assets.map(({ id, name, size, updated_at, browser_download_url }) => ({
    id,
    name,
    size,
    updated_at,
    browser_download_url,
  }));
  const content = JSON.stringify({
    tagName: release.tag_name,
    publishedAt: release.published_at,
    assets: releaseAssets,
  });
  return createHash("sha256").update(content).digest("hex");
}

function decodeBase64(value, label) {
  if (typeof value !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`${label} is not valid base64.`);
  }
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value) {
    throw new Error(`${label} is not canonical base64.`);
  }
  return bytes;
}

function hasExactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

async function verifyDevHostProvenance(source, release, fetchImpl) {
  const jsonAssets = (release.assets || [])
    .filter((asset) => asset.name.toLowerCase().endsWith(".json"));
  const manifests = jsonAssets.filter((asset) => asset.name === "provenance.json");
  if (manifests.length !== 1 || jsonAssets.length !== 1) {
    throw new Error("WearTAK Dev release must have exactly one signed provenance manifest.");
  }
  const manifestAsset = manifests[0];
  if (!Number.isSafeInteger(manifestAsset.size) ||
      manifestAsset.size <= 0 || manifestAsset.size > MAX_PROVENANCE_BYTES) {
    throw new Error("WearTAK Dev provenance manifest has an invalid size.");
  }
  const manifestUrl = requireHttps(manifestAsset.browser_download_url, "Provenance URL");
  const expectedManifestPath =
    `/${DEV_HOST_PROFILE.repository}/releases/download/${encodeURIComponent(source.releaseTag)}/${encodeURIComponent(manifestAsset.name)}`;
  if (manifestUrl.hostname !== "github.com" || manifestUrl.pathname !== expectedManifestPath) {
    throw new Error("WearTAK Dev provenance manifest is not hosted under its pinned release tag.");
  }
  const manifestResponse = await fetchHttps(
    fetchImpl,
    manifestUrl.toString(),
    "application/octet-stream",
    { githubAssetRedirects: true },
  );
  if (!manifestResponse.ok) {
    throw new Error(`WearTAK Dev provenance download failed (HTTP ${manifestResponse.status}).`);
  }
  const manifestBytes = await readLimitedBody(
    manifestResponse,
    MAX_PROVENANCE_BYTES,
    "WearTAK Dev provenance manifest",
  );
  let envelope;
  let payloadBytes;
  let signature;
  let publicKey;
  try {
    envelope = JSON.parse(manifestBytes.toString("utf8"));
    if (!hasExactKeys(envelope, ["payload", "signature"])) {
      throw new Error("Unsupported envelope.");
    }
    payloadBytes = decodeBase64(envelope.payload, "Provenance payload");
    signature = decodeBase64(envelope.signature, "Provenance signature");
    publicKey = createPublicKey({
      key: decodeBase64(source.provenancePublicKey, "Pinned provenance public key"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new Error("WearTAK Dev provenance envelope or pinned key is invalid.");
  }
  if (publicKey.asymmetricKeyType !== "rsa" ||
      (publicKey.asymmetricKeyDetails?.modulusLength || 0) < 3072 ||
      !verify("sha256", Buffer.concat([DEV_PROVENANCE_PREFIX, payloadBytes]), publicKey, signature)) {
    throw new Error("WearTAK Dev provenance signature is invalid.");
  }
  const payloadText = payloadBytes.toString("utf8");
  if (!Buffer.from(payloadText, "utf8").equals(payloadBytes)) {
    throw new Error("WearTAK Dev provenance payload is not valid UTF-8.");
  }
  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    throw new Error("WearTAK Dev provenance payload is invalid JSON.");
  }
  const payloadKeys = [
    "repository",
    "sourceCommit",
    "releaseTag",
    "buildVariant",
    "buildTimestamp",
    "gradleVersion",
    "androidGradlePluginVersion",
    "packageName",
    "versionName",
    "versionCode",
    "signerSha256",
    "apks",
  ];
  if (!hasExactKeys(payload, payloadKeys) ||
      payload.repository !== DEV_HOST_PROFILE.repository ||
      !/^[0-9a-f]{40,64}$/.test(payload.sourceCommit || "") ||
      payload.releaseTag !== DEV_HOST_PROFILE.releaseTag ||
      payload.buildVariant !== "dev" ||
      typeof payload.buildTimestamp !== "string" ||
      Number.isNaN(Date.parse(payload.buildTimestamp)) ||
      new Date(payload.buildTimestamp).toISOString() !== payload.buildTimestamp ||
      typeof payload.gradleVersion !== "string" || !payload.gradleVersion ||
      typeof payload.androidGradlePluginVersion !== "string" ||
      !payload.androidGradlePluginVersion ||
      payload.packageName !== DEV_HOST_PROFILE.packageName ||
      typeof payload.versionName !== "string" ||
      !/^[A-Za-z0-9._+-]{1,100}$/.test(payload.versionName) ||
      !Number.isSafeInteger(payload.versionCode) || payload.versionCode < 1 ||
      payload.signerSha256 !== DEV_HOST_PROFILE.signerSha256 ||
      !Array.isArray(payload.apks) || payload.apks.length !== 2) {
    throw new Error("WearTAK Dev provenance payload metadata is invalid.");
  }
  const prefix =
    `WearTAK-Dev-${payload.versionName}-vc${payload.versionCode}-g${payload.sourceCommit.slice(0, 12)}`;
  const records = new Map();
  for (const artifact of payload.apks) {
    if (!hasExactKeys(artifact, ["role", "filename", "sha256", "abis"]) ||
        !["catalog-universal", "emulator"].includes(artifact.role) ||
        records.has(artifact.role) ||
        typeof artifact.filename !== "string" ||
        !/^[0-9a-f]{64}$/.test(artifact.sha256 || "") ||
        !Array.isArray(artifact.abis) ||
        artifact.abis.some((abi) => typeof abi !== "string") ||
        new Set(artifact.abis).size !== artifact.abis.length ||
        JSON.stringify(artifact.abis) !== JSON.stringify([...artifact.abis].sort())) {
      throw new Error("WearTAK Dev provenance APK records are invalid.");
    }
    records.set(artifact.role, artifact);
  }
  const universal = records.get("catalog-universal");
  const emulator = records.get("emulator");
  const universalAbis = [...universal.abis].sort();
  const emulatorAbis = [...emulator.abis].sort();
  const releaseApks = (release.assets || [])
    .filter((asset) => asset.name.toLowerCase().endsWith(".apk"));
  if (universal.filename !== `${prefix}-universal.apk` ||
      emulator.filename !== `${prefix}-x86_64.apk` ||
      !DEV_HOST_PROFILE.requiredAbis.every((abi) => universalAbis.includes(abi)) ||
      emulatorAbis.length !== 1 || emulatorAbis[0] !== "x86_64" ||
      manifestAsset.name !== "provenance.json" ||
      releaseApks.length !== 2) {
    throw new Error("WearTAK Dev provenance artifact roles, names or ABIs are invalid.");
  }
  for (const record of [universal, emulator]) {
    const matches = (release.assets || []).filter((asset) => asset.name === record.filename);
    if (matches.length !== 1 ||
        !Number.isSafeInteger(matches[0].size) ||
        matches[0].size <= 0 || matches[0].size > MAX_APK_BYTES ||
        matches[0].digest !== `sha256:${record.sha256}`) {
      throw new Error(`WearTAK Dev provenance asset '${record.filename}' is missing or inconsistent.`);
    }
  }
  return { payload, universal, emulator };
}

function matchesApprovedSource(entry, source, fingerprint, eligibleAssets, schemaVersion) {
  return entry &&
    entry.publisherReleaseFingerprint === fingerprint &&
    eligibleAssets.some((asset) => asset.browser_download_url === entry.apkUrl) &&
    entry.id === source.id &&
    entry.name === source.name &&
    entry.description === source.description &&
    entry.publisher === source.publisher &&
    entry.publisherType === source.publisherType &&
    entry.packageName === source.packageName &&
    (schemaVersion === 1
      ? entry.minHostVersionCode === source.minHostVersionCode &&
        entry.maxHostVersionCode === source.maxHostVersionCode
      : JSON.stringify(entry.targets) === JSON.stringify(source.targets)) &&
    entry.hostUpdate === source.hostUpdate &&
    (!source.expectedSignerSha256 ||
      entry.signerSha256 === source.expectedSignerSha256.toLowerCase());
}

async function inspectReleaseAssets(source, release, fetchImpl, inspect, previousEntry, schemaVersion, target) {
  const assetPattern = new RegExp(source.assetPattern, "i");
  const assets = (release.assets || [])
    .filter((asset) => assetPattern.test(asset.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  const provenance = target === "wearos-dev" && source.hostUpdate
    ? await verifyDevHostProvenance(source, release, fetchImpl)
    : null;
  if (provenance &&
      (assets.length !== 1 || assets[0].name !== provenance.universal.filename)) {
    throw new Error("WearTAK Dev host approval must select only the signed universal APK.");
  }
  if (assets.length === 0) {
    throw new Error(`Approved repository '${source.repo}' has no matching APK in its latest release.`);
  }
  if (source.expectedApkSha256 && assets.length !== 1) {
    throw new Error(`Dev repository '${source.repo}' must have exactly one matching APK.`);
  }
  for (const asset of assets) {
    if (!asset.name.toLowerCase().endsWith(".apk") ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0) {
      throw new Error(`Approved repository '${source.repo}' has an invalid APK asset.`);
    }
  }
  const eligibleAssets = assets.filter((asset) =>
    Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_APK_BYTES);
  if (eligibleAssets.length === 0) {
    if (source.expectedApkSha256 || source.provenancePublicKey) {
      throw new Error(`Dev repository '${source.repo}' APK exceeds the 250 MiB client limit.`);
    }
    console.warn(`Skipping '${source.repo}': matching APKs exceed the 250 MiB client limit.`);
    return null;
  }
  const fingerprint = releaseFingerprint(release, assets);
  if (matchesApprovedSource(previousEntry, source, fingerprint, eligibleAssets, schemaVersion)) {
    return { entry: previousEntry, reused: true };
  }

  const candidates = [];
  for (const asset of eligibleAssets) {
    const downloadUrl = requireHttps(asset.browser_download_url, "APK URL");
    if (downloadUrl.hostname !== "github.com" ||
        !downloadUrl.pathname.includes(`/${source.owner}/${source.repo}/releases/download/`)) {
      throw new Error(`Approved repository '${source.repo}' APK is not hosted by its GitHub release.`);
    }
    if (source.releaseTag &&
        downloadUrl.pathname !== `/${source.owner}/${source.repo}/releases/download/${encodeURIComponent(source.releaseTag)}/${encodeURIComponent(asset.name)}`) {
      throw new Error(`Dev repository '${source.repo}' APK is not hosted under its pinned release tag.`);
    }
    const response = await fetchHttps(
      fetchImpl,
      downloadUrl.toString(),
      "application/octet-stream",
      { githubAssetRedirects: true },
    );
    if (!response.ok) {
      throw new Error(`APK download failed for '${source.repo}' (HTTP ${response.status}).`);
    }
    const apkBytes = await readLimitedBody(response, MAX_APK_BYTES);
    const apkSha256 = createHash("sha256").update(apkBytes).digest("hex");
    if (source.expectedApkSha256 && apkSha256 !== source.expectedApkSha256) {
      throw new Error(`APK digest mismatch in approved repository '${source.repo}'.`);
    }
    const metadata = await inspect(apkBytes, asset, source);
    if (source.packageName && metadata.packageName !== source.packageName) {
      throw new Error(`WearTAK APK package mismatch in '${source.repo}'.`);
    }
    if (source.expectedSignerSha256 &&
        metadata.signerSha256 !== source.expectedSignerSha256.toLowerCase()) {
      throw new Error(`APK signer mismatch in approved repository '${source.repo}'.`);
    }
    if (provenance) {
      const actualAbis = Array.isArray(metadata.nativeAbis)
        ? [...metadata.nativeAbis].sort() : [];
      const expectedAbis = [...provenance.universal.abis].sort();
      if (apkSha256 !== provenance.universal.sha256 ||
          metadata.versionName !== provenance.payload.versionName ||
          metadata.versionCode !== provenance.payload.versionCode ||
          metadata.signerSha256 !== provenance.payload.signerSha256 ||
          JSON.stringify(actualAbis) !== JSON.stringify(expectedAbis) ||
          JSON.stringify(expectedAbis) !== JSON.stringify(DEV_HOST_PROFILE.requiredAbis)) {
        throw new Error("WearTAK Dev universal APK does not match signed provenance metadata or ABI policy.");
      }
    }
    candidates.push({
      asset,
      apkSha256,
      metadata,
    });
  }

  candidates.sort((left, right) => right.metadata.versionCode - left.metadata.versionCode);
  if (candidates.length > 1 &&
      candidates[0].metadata.versionCode === candidates[1].metadata.versionCode &&
      candidates[0].apkSha256 !== candidates[1].apkSha256) {
    throw new Error(`Approved repository '${source.repo}' has ambiguous APKs at the same version.`);
  }
  return { ...candidates[0], fingerprint, reused: false };
}

export async function buildCatalog(config, {
  fetchImpl = globalThis.fetch,
  inspect = inspectApk,
  previousCatalog = null,
  target = "wearos",
} = {}) {
  if (target !== "shared" && target !== "wearos-dev") catalogTarget(target);
  const schemaVersion = target === "shared" ? 2 : 1;
  if (config?.schemaVersion !== schemaVersion || !Array.isArray(config.repositories) ||
      !Array.isArray(config.pendingRepositories || [])) {
    throw new Error("Approved repository configuration schema is invalid.");
  }
  if ((config.catalogTarget ?? "wearos") !== target) {
    throw new Error("Approved repository configuration does not match the catalog target.");
  }
  if (config.repositories.length > MAX_PLUGINS) {
    throw new Error("Approved repository count exceeds catalog limit.");
  }
  if (target === "wearos-dev" && config.repositories.length === 0) {
    throw new Error("WearOS Dev catalog requires at least one approved plugin.");
  }

  const ids = new Set();
  const repos = new Set();
  for (const source of config.repositories) {
    validateSource(source, target, schemaVersion);
    const fullName = `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}`;
    if (ids.has(source.id) || repos.has(fullName)) {
      throw new Error("Approved repository configuration contains duplicates.");
    }
    ids.add(source.id);
    repos.add(fullName);
  }
  const pendingRepos = new Set();
  for (const repository of config.pendingRepositories || []) {
    if (typeof repository !== "string" ||
        !/^[A-Za-z0-9_.-]+\/weartak-plugin-[A-Za-z0-9_.-]+$/.test(repository)) {
      throw new Error("Pending repository list contains an invalid repository.");
    }
    const fullName = repository.toLowerCase();
    if (repos.has(fullName) || pendingRepos.has(fullName)) {
      throw new Error("Approved and pending repository lists contain duplicates.");
    }
    pendingRepos.add(fullName);
  }

  const plugins = [];
  const previousEntries = new Map(
    (previousCatalog?.schemaVersion === schemaVersion && Array.isArray(previousCatalog.plugins)
      ? previousCatalog.plugins : []).map((plugin) => [plugin.id, plugin]),
  );
  for (const source of config.repositories) {
    const releasePath = target === "wearos-dev"
      ? `tags/${encodeURIComponent(source.releaseTag)}` : "latest";
    const apiUrl = `https://api.github.com/repos/${source.owner}/${source.repo}/releases/${releasePath}`;
    const release = await getJson(fetchImpl, apiUrl, `${source.owner}/${source.repo}`);
    if (release === null) {
      throw new Error(`Approved repository '${source.repo}' has no ${target === "wearos-dev" ? "pinned Dev" : "stable"} release.`);
    }
    if (target === "wearos-dev") {
      if (release.draft || !release.prerelease || release.tag_name !== source.releaseTag) {
        throw new Error(`Approved repository '${source.repo}' does not have the pinned published Dev prerelease.`);
      }
    } else if (release.draft || release.prerelease) continue;

    const selected = await inspectReleaseAssets(
      source,
      release,
      fetchImpl,
      inspect,
      target === "wearos-dev" ? null : previousEntries.get(source.id),
      schemaVersion,
      target,
    );
    if (source.hostUpdate && target === "wearos-dev" && selected !== null) {
      const previousHost = (previousCatalog?.plugins || []).find((entry) =>
        entry.hostUpdate && entry.packageName === DEV_HOST_PROFILE.packageName);
      if (previousHost &&
          (previousHost.id !== source.id ||
            !Number.isSafeInteger(previousHost.versionCode) ||
            !/^[0-9a-f]{64}$/.test(previousHost.apkSha256 || ""))) {
        throw new Error("Previously published WearTAK Dev host entry is invalid.");
      }
      const previousVersionCode = previousHost?.versionCode ?? 0;
      const floor = Math.max(source.minimumInstalledVersionCode, previousVersionCode);
      const unchangedPublishedHost = previousHost &&
        selected.metadata.versionCode === previousVersionCode &&
        selected.apkSha256 === previousHost.apkSha256;
      if (!unchangedPublishedHost && selected.metadata.versionCode <= floor) {
        throw new Error("WearTAK Dev host APK is a rollback or changes bytes without increasing versionCode.");
      }
    }
    if (selected === null) {
      if (source.hostUpdate && target === "wearos-dev") {
        throw new Error("WearTAK Dev host APK is not eligible for the catalog.");
      }
      if (source.hostUpdate && (target === "tracker" ||
          (target === "shared" &&
            source.targets.some((item) => item.productId === "weartak-tracker")))) {
        throw new Error("Tracker host APK exceeds the 250 MiB client limit; catalog was not built.");
      }
      continue;
    }
    if (selected.reused) {
      plugins.push(selected.entry);
      continue;
    }
    const assetUrl = requireHttps(selected.asset.browser_download_url, "APK URL").toString();
    plugins.push({
      id: source.id,
      name: source.name,
      description: source.description,
      publisher: source.publisher,
      publisherType: source.publisherType,
      packageName: selected.metadata.packageName,
      versionName: selected.metadata.versionName,
      versionCode: selected.metadata.versionCode,
      ...(schemaVersion === 1 ? {
        minHostVersionCode: source.minHostVersionCode,
        maxHostVersionCode: source.maxHostVersionCode,
      } : {
        targets: source.targets,
      }),
      apkUrl: assetUrl,
      apkSha256: selected.apkSha256,
      signerSha256: selected.metadata.signerSha256,
      sourceUrl: `https://github.com/${source.owner}/${source.repo}`,
      hostUpdate: source.hostUpdate,
      publisherReleaseFingerprint: selected.fingerprint,
    });
  }

  const packageNames = plugins.map((plugin) => plugin.packageName);
  if (new Set(packageNames).size !== packageNames.length) {
    throw new Error("Catalog sources contain duplicate APK package names.");
  }
  if (target === "wearos-dev") {
    const hostUpdate = plugins.find((plugin) => plugin.hostUpdate);
    if (hostUpdate) {
      const pluginsAboveHostMinimum = plugins.filter((plugin) =>
        !plugin.hostUpdate &&
        plugin.minHostVersionCode > hostUpdate.versionCode);
      if (pluginsAboveHostMinimum.length) {
        throw new Error(`Dev host version ${hostUpdate.versionCode} is below approved plugin minimums: ${pluginsAboveHostMinimum.map((plugin) => plugin.id).join(", ")}.`);
      }
    }
  }
  if ((target === "tracker" || (target === "shared" &&
      config.repositories.some((source) => source.hostUpdate &&
        source.targets.some((item) => item.productId === "weartak-tracker")))) &&
      !plugins.some((plugin) => plugin.hostUpdate &&
        plugin.packageName === CATALOG_TARGETS.get("tracker").packageName)) {
    throw new Error("Tracker catalog requires an eligible verified host APK.");
  }
  plugins.sort((left, right) => left.id.localeCompare(right.id));
  return { schemaVersion, plugins };
}

export function signCatalog(catalog, privateKeyPem, expectedPublicKeyBase64) {
  let privateKey;
  try {
    privateKey = createPrivateKey(privateKeyPem);
  } catch {
    throw new Error("Catalog signing key is not a valid PEM private key.");
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Catalog signing key must use Ed25519.");
  }
  const publicKeyBytes = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" });
  const publicKeyBase64 = Buffer.from(publicKeyBytes).toString("base64");
  if (!expectedPublicKeyBase64 || publicKeyBase64 !== expectedPublicKeyBase64.trim()) {
    throw new Error("Catalog signing key does not match configured public key.");
  }

  const payload = Buffer.from(JSON.stringify(catalog), "utf8");
  if (payload.length > MAX_CATALOG_BYTES || catalog.plugins.length > MAX_PLUGINS) {
    throw new Error("Catalog exceeds supported size or entry count.");
  }
  const signature = sign(null, payload, privateKey);
  return JSON.stringify({
    payload: payload.toString("base64"),
    signature: signature.toString("base64"),
  });
}

export async function writeCatalogs(catalog, outputDir, privateKey, publicKey) {
  const hostProfile = catalogTarget("wearos");
  const hostEntries = catalog.plugins.filter((plugin) => plugin.hostUpdate);
  if (hostEntries.length !== 1 || hostEntries[0].packageName !== hostProfile.packageName) {
    throw new Error("Stable catalog requires exactly one approved WearTAK host.");
  }
  const root = { ...catalog, plugins: catalog.plugins.filter((plugin) => !plugin.hostUpdate) };
  const rootEnvelope = signCatalog(root, privateKey, publicKey);
  const stableEnvelope = signCatalog(catalog, privateKey, publicKey);
  await mkdir(path.join(outputDir, "stable"), { recursive: true });
  await writeFile(path.join(outputDir, "catalog.json"), rootEnvelope, { mode: 0o644 });
  await writeFile(path.join(outputDir, "stable", "catalog.json"), stableEnvelope, { mode: 0o644 });
}

async function main() {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const target = process.env.MARKET_CATALOG_TARGET || "wearos";
  const profile = target === "shared" || target === "wearos-dev" ? null : catalogTarget(target);
  const configPath = process.env.MARKET_APPROVED_REPOSITORIES ||
    (profile && path.join(currentDir, profile.configFile));
  if (!configPath) throw new Error(`${target} catalog requires MARKET_APPROVED_REPOSITORIES.`);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const privateKey = process.env.MARKET_CATALOG_SIGNING_KEY || "";
  const publicKey = process.env.MARKET_CATALOG_PUBLIC_KEY || "";
  signCatalog({ schemaVersion: 1, plugins: [] }, privateKey, publicKey);
  const previousCatalog = target === "wearos"
    ? await fetchPreviousForBuild(globalThis.fetch, publicKey)
    : profile || target === "wearos-dev"
      ? await fetchPreviousCatalog(globalThis.fetch, publicKey, target)
      : null;
  const catalog = await buildCatalog(config, { previousCatalog, target });
  const outputDir = process.env.MARKET_OUTPUT_DIR ||
    path.join(currentDir, profile ? profile.outputDirectory :
      target === "wearos-dev" ? "wearos-dev-site" : "shared-site");
  if (target === "wearos") {
    await writeCatalogs(catalog, outputDir, privateKey, publicKey);
  } else {
    const envelope = signCatalog(catalog, privateKey, publicKey);
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, "catalog.json"), envelope, { mode: 0o644 });
  }
  console.log(`Published catalog envelope with ${catalog.plugins.length} release(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
