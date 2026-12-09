import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildCatalog, MAX_APK_BYTES, signCatalog } from "../publish_catalog.mjs";

const apk = Buffer.from("dev apk");
const digest = createHash("sha256").update(apk).digest("hex");
const source = {
  owner: "aegorsuch",
  repo: "weartak-plugin-example",
  id: "example",
  name: "Example Dev",
  description: "Dev plugin.",
  publisher: "aegorsuch",
  publisherType: "community",
  hostUpdate: false,
  packageName: "org.example.plugin",
  expectedSignerSha256: "a".repeat(64),
  minHostVersionCode: 590,
  maxHostVersionCode: 590,
  assetPattern: "^Example-dev\\.apk$",
  releaseTag: "dev-1",
  expectedApkSha256: digest,
};
const asset = {
  name: "Example-dev.apk",
  size: apk.length,
  browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/dev-1/Example-dev.apk",
};
const config = { schemaVersion: 1, catalogTarget: "wearos-dev", repositories: [source] };
const release = { tag_name: "dev-1", draft: false, prerelease: true, assets: [asset] };
const metadata = {
  packageName: source.packageName,
  versionName: "1-dev",
  versionCode: 1,
  signerSha256: source.expectedSignerSha256,
};

function options({ response = release, bytes = apk, inspected = metadata, calls = [] } = {}) {
  return {
    target: "wearos-dev",
    fetchImpl: async (url) => {
      calls.push(url.toString());
      return url.hostname === "api.github.com"
        ? new Response(JSON.stringify(response))
        : new Response(bytes);
    },
    inspect: async () => inspected,
  };
}

test("builds and signs a pinned Dev release without reusing cached entries", async () => {
  const calls = [];
  const settings = options({ calls });
  const catalog = await buildCatalog(config, settings);
  assert.equal(calls[0], "https://api.github.com/repos/aegorsuch/weartak-plugin-example/releases/tags/dev-1");
  assert.equal(catalog.plugins[0].apkSha256, digest);
  assert.equal(catalog.plugins[0].name, "Example Dev");
  assert.equal(catalog.plugins[0].versionName, "1-dev");
  assert.equal(catalog.plugins[0].signerSha256, source.expectedSignerSha256);
  await buildCatalog(config, { ...settings, previousCatalog: catalog });
  assert.equal(calls.length, 4);
  const keys = generateKeyPairSync("ed25519");
  const pem = keys.privateKey.export({ format: "pem", type: "pkcs8" });
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const envelope = JSON.parse(signCatalog(catalog, pem, publicKey));
  assert.equal(verify(null, Buffer.from(envelope.payload, "base64"), keys.publicKey,
    Buffer.from(envelope.signature, "base64")), true);
});

test("rejects unapproved release state, tag, digest, package, signer and asset", async () => {
  for (const response of [
    { ...release, draft: true },
    { ...release, prerelease: false },
    { ...release, tag_name: "dev-other" },
  ]) {
    await assert.rejects(buildCatalog(config, options({ response })), /pinned published Dev prerelease/);
  }
  await assert.rejects(buildCatalog(config, options({ bytes: Buffer.from("changed") })), /digest mismatch/);
  await assert.rejects(buildCatalog(config, options({ inspected: { ...metadata, packageName: "org.other.plugin" } })), /package mismatch/);
  await assert.rejects(buildCatalog(config, options({ inspected: { ...metadata, signerSha256: "b".repeat(64) } })), /signer mismatch/);
  await assert.rejects(buildCatalog(config, options({ response: { ...release, assets: [asset, asset] } })), /exactly one/);
  await assert.rejects(buildCatalog(config, options({ response: { ...release, assets: [{ ...asset, size: MAX_APK_BYTES + 1 }] } })), /exceeds/);
  await assert.rejects(buildCatalog(config, options({ response: { ...release, assets: [{ ...asset, browser_download_url: asset.browser_download_url.replace("dev-1", "dev-other") }] } })), /pinned release tag/);
});

test("keeps Dev approvals isolated from stable and requires explicit pins", async () => {
  for (const invalid of [
    { ...source, releaseTag: "v1" },
    { ...source, expectedApkSha256: "" },
    { ...source, hostUpdate: true },
  ]) {
    await assert.rejects(buildCatalog({ ...config, repositories: [invalid] }, options()), /pinned Dev tag/);
  }
  await assert.rejects(buildCatalog({ ...config, repositories: [] }, options()), /at least one/);
  await assert.rejects(buildCatalog({ ...config, repositories: [{ ...source, name: "Example" }] }, options()), /display name must end with ' Dev'/);
  await assert.rejects(buildCatalog({ ...config, repositories: [{ ...source, packageName: "com.weartak.wearos.dev" }] }, options()), /cannot publish a WearTAK host package/);
  await assert.rejects(buildCatalog({ schemaVersion: 1, repositories: [source] }), /only supported by the WearOS Dev target/);
  await assert.rejects(buildCatalog(config), /does not match the catalog target/);
});

test("Dev CLI fails closed without an explicit approval file", () => {
  const env = { ...process.env, MARKET_CATALOG_TARGET: "wearos-dev" };
  delete env.MARKET_APPROVED_REPOSITORIES;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../publish_catalog.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /wearos-dev catalog requires MARKET_APPROVED_REPOSITORIES/);
});

test("preserves verified Dev APK version names without requiring a naming convention", async () => {
  const catalog = await buildCatalog(config, options({ inspected: { ...metadata, versionName: "5.9.0" } }));
  assert.equal(catalog.plugins[0].name, "Example Dev");
  assert.equal(catalog.plugins[0].versionName, "5.9.0");
  assert.equal(catalog.plugins[0].apkSha256, digest);
  assert.equal(catalog.plugins[0].signerSha256, source.expectedSignerSha256);
});
