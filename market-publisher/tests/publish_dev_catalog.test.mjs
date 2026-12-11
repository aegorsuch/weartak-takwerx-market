import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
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
  minHostVersionCode: 1,
  maxHostVersionCode: null,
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

const hostSignerSha256 = "a3ed63aa088d53fcd0b5e3f2dabeda4cf06775bbaa0b5d29e4d4a286a16d4830";
const provenancePrefix = Buffer.from("WEARTAK-DEV-PROVENANCE\0", "utf8");
const provenanceKeys = generateKeyPairSync("rsa", { modulusLength: 3072 });
const provenancePublicKey = provenanceKeys.publicKey
  .export({ format: "der", type: "spki" }).toString("base64");

function devHostFixture({
  versionCode = 591,
  universalAbis = ["armeabi-v7a", "x86_64"],
  validSignature = true,
  manifestName = "provenance.json",
  signaturePrefix = provenancePrefix,
} = {}) {
  const sourceCommit = "c".repeat(40);
  const versionName = "5.9.1-dev";
  const prefix = `WearTAK-Dev-${versionName}-vc${versionCode}-g${sourceCommit.slice(0, 12)}`;
  const universalName = `${prefix}-universal.apk`;
  const emulatorName = `${prefix}-x86_64.apk`;
  const universalBytes = Buffer.from("universal apk");
  const emulatorBytes = Buffer.from("emulator apk");
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const payload = {
    repository: "aegorsuch/weartak-wearos",
    sourceCommit,
    releaseTag: "WearTAK-Dev",
    buildVariant: "dev",
    buildTimestamp: "2026-12-11T21:00:00.000Z",
    gradleVersion: "8.9",
    androidGradlePluginVersion: "8.7.3",
    packageName: "com.weartak.wearos.dev",
    versionName,
    versionCode,
    signerSha256: hostSignerSha256,
    apks: [
      {
        role: "catalog-universal",
        filename: universalName,
        sha256: digest(universalBytes),
        abis: universalAbis,
      },
      {
        role: "emulator",
        filename: emulatorName,
        sha256: digest(emulatorBytes),
        abis: ["x86_64"],
      },
    ],
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload));
  const signature = sign(
    "sha256",
    Buffer.concat([signaturePrefix, payloadBytes]),
    provenanceKeys.privateKey,
  );
  const envelope = {
    payload: payloadBytes.toString("base64"),
    signature: (validSignature ? signature : Buffer.alloc(signature.length)).toString("base64"),
  };
  const manifestBytes = Buffer.from(JSON.stringify(envelope));
  const assetUrl = (filename) =>
    `https://github.com/aegorsuch/weartak-wearos/releases/download/WearTAK-Dev/${filename}`;
  const hostAsset = (id, name, bytes) => ({
    id,
    name,
    size: bytes.length,
    digest: `sha256:${digest(bytes)}`,
    browser_download_url: assetUrl(name),
  });
  const hostRelease = {
    tag_name: "WearTAK-Dev",
    draft: false,
    prerelease: true,
    assets: [
      hostAsset(1, universalName, universalBytes),
      hostAsset(2, emulatorName, emulatorBytes),
      hostAsset(3, manifestName, manifestBytes),
    ],
  };
  const files = new Map([
    [universalName, universalBytes],
    [emulatorName, emulatorBytes],
    [manifestName, manifestBytes],
  ]);
  const hostApproval = {
    owner: "aegorsuch",
    repo: "weartak-wearos",
    id: "weartak-dev",
    name: "WearTAK Dev",
    description: "Official WearTAK Dev self-update.",
    publisher: "WearTAK",
    publisherType: "official",
    hostUpdate: true,
    packageName: "com.weartak.wearos.dev",
    expectedSignerSha256: hostSignerSha256,
    minHostVersionCode: 1,
    maxHostVersionCode: null,
    minimumInstalledVersionCode: 590,
    assetPattern: `^${universalName.replaceAll(".", "\\.")}$`,
    releaseTag: "WearTAK-Dev",
    provenancePublicKey,
  };
  return {
    hostApproval,
    release: hostRelease,
    universalName,
    universalBytes,
    manifestBytes,
    fetchImpl: async (url) => {
      if (url.hostname === "api.github.com") {
        return new Response(JSON.stringify(
          url.pathname.includes("/repos/aegorsuch/weartak-wearos/")
            ? hostRelease : release,
        ));
      }
      const filename = decodeURIComponent(url.pathname.split("/").pop());
      const bytes = files.get(filename);
      if (bytes) return new Response(bytes);
      if (filename === asset.name) return new Response(apk);
      return new Response(null, { status: 404 });
    },
    inspect: async (_bytes, _asset, source) => source.hostUpdate
      ? {
        packageName: hostApproval.packageName,
        versionName,
        versionCode,
        signerSha256: hostSignerSha256,
        nativeAbis: [...universalAbis],
      }
      : metadata,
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
  ]) {
    await assert.rejects(buildCatalog({ ...config, repositories: [invalid] }, options()), /pinned Dev tag/);
  }
  await assert.rejects(buildCatalog({
    ...config,
    repositories: [{ ...source, hostUpdate: true }],
  }, options()), /WearTAK Dev host approval/);
  await assert.rejects(buildCatalog({ ...config, repositories: [] }, options()), /at least one/);
  await assert.rejects(buildCatalog({ ...config, repositories: [{ ...source, name: "Example" }] }, options()), /display name must end with ' Dev'/);
  await assert.rejects(buildCatalog({ ...config, repositories: [{ ...source, packageName: "com.weartak.wearos.dev" }] }, options()), /cannot publish a WearTAK host package/);
  await assert.rejects(buildCatalog({ schemaVersion: 1, repositories: [source] }), /only supported by the WearOS Dev target/);
  await assert.rejects(buildCatalog(config), /does not match the catalog target/);
});

test("requires Dev plugins to support every Dev host version", async () => {
  const calls = [];
  for (const invalid of [
    { ...source, minHostVersionCode: 590 },
    { ...source, maxHostVersionCode: 591 },
  ]) {
    await assert.rejects(buildCatalog({
      ...config,
      repositories: [invalid],
    }, options({ calls })), /must support all Dev host versions/);
  }
  assert.equal(calls.length, 0);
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

test("publishes only locally attested universal Dev host APK into canonical catalog", async () => {
  const fixture = devHostFixture();
  const catalog = await buildCatalog({
    schemaVersion: 1,
    catalogTarget: "wearos-dev",
    repositories: [fixture.hostApproval],
  }, {
    target: "wearos-dev",
    fetchImpl: fixture.fetchImpl,
    inspect: fixture.inspect,
  });
  assert.equal(catalog.plugins.length, 1);
  assert.equal(catalog.plugins[0].hostUpdate, true);
  assert.equal(catalog.plugins[0].apkUrl,
    `https://github.com/aegorsuch/weartak-wearos/releases/download/WearTAK-Dev/${fixture.universalName}`);
  assert.equal(catalog.plugins[0].versionCode, 591);
  assert.equal(catalog.plugins[0].apkSha256,
    createHash("sha256").update(fixture.universalBytes).digest("hex"));
  assert.equal(catalog.plugins[0].apkUrl.includes("-x86_64.apk"), false);
  const envelope = JSON.parse(fixture.manifestBytes.toString("utf8"));
  assert.deepEqual(Object.keys(envelope).sort(), ["payload", "signature"]);
  const payload = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
  assert.equal(Object.hasOwn(payload, "schemaVersion"), false);
});

test("rejects invalid local provenance, incomplete universal ABI, and host rollback", async () => {
  const catalogConfig = (hostApproval) => ({
    schemaVersion: 1,
    catalogTarget: "wearos-dev",
    repositories: [hostApproval],
  });
  const invalidSignature = devHostFixture({ validSignature: false });
  await assert.rejects(buildCatalog(catalogConfig(invalidSignature.hostApproval), {
    target: "wearos-dev",
    fetchImpl: invalidSignature.fetchImpl,
    inspect: invalidSignature.inspect,
  }), /provenance signature is invalid/);

  const oldDomain = devHostFixture({
    signaturePrefix: Buffer.from("WEARTAK-DEV-PROVENANCE-V3\0", "utf8"),
  });
  await assert.rejects(buildCatalog(catalogConfig(oldDomain.hostApproval), {
    target: "wearos-dev",
    fetchImpl: oldDomain.fetchImpl,
    inspect: oldDomain.inspect,
  }), /provenance signature is invalid/);

  const oldManifestName = devHostFixture({
    manifestName: "WearTAK-Dev-5.9.1-v3-provenance.json",
  });
  await assert.rejects(buildCatalog(catalogConfig(oldManifestName.hostApproval), {
    target: "wearos-dev",
    fetchImpl: oldManifestName.fetchImpl,
    inspect: oldManifestName.inspect,
  }), /exactly one signed provenance manifest/);

  const missingAbi = devHostFixture({ universalAbis: ["armeabi-v7a"] });
  await assert.rejects(buildCatalog(catalogConfig(missingAbi.hostApproval), {
    target: "wearos-dev",
    fetchImpl: missingAbi.fetchImpl,
    inspect: missingAbi.inspect,
  }), /artifact roles, names or ABIs are invalid/);

  const rollback = devHostFixture({ versionCode: 590 });
  await assert.rejects(buildCatalog(catalogConfig(rollback.hostApproval), {
    target: "wearos-dev",
    fetchImpl: rollback.fetchImpl,
    inspect: rollback.inspect,
  }), /rollback or changes bytes/);

  const newerPublished = devHostFixture();
  await assert.rejects(buildCatalog(catalogConfig(newerPublished.hostApproval), {
    target: "wearos-dev",
    fetchImpl: newerPublished.fetchImpl,
    inspect: newerPublished.inspect,
    previousCatalog: {
      schemaVersion: 1,
      plugins: [{
        id: "weartak-dev",
        packageName: newerPublished.hostApproval.packageName,
        hostUpdate: true,
        versionCode: 592,
        apkSha256: "d".repeat(64),
      }],
    },
  }), /rollback or changes bytes/);

  const unchanged = devHostFixture();
  const unchangedCatalog = await buildCatalog(catalogConfig(unchanged.hostApproval), {
    target: "wearos-dev",
    fetchImpl: unchanged.fetchImpl,
    inspect: unchanged.inspect,
    previousCatalog: {
      schemaVersion: 1,
      plugins: [{
        id: "weartak-dev",
        packageName: unchanged.hostApproval.packageName,
        hostUpdate: true,
        versionCode: 591,
        apkSha256: createHash("sha256").update(unchanged.universalBytes).digest("hex"),
      }],
    },
  });
  assert.equal(unchangedCatalog.plugins[0].versionCode, 591);
});

test("publishes unbounded Dev plugin compatibility with monotonic host updates", async () => {
  const fixture = devHostFixture({ versionCode: 592 });
  const buildWithPlugin = (pluginSource) => buildCatalog({
    ...config,
    repositories: [pluginSource, fixture.hostApproval],
  }, {
    target: "wearos-dev",
    fetchImpl: fixture.fetchImpl,
    inspect: fixture.inspect,
  });
  const catalog = await buildWithPlugin(source);
  assert.equal(catalog.plugins.length, 2);
  assert.equal(catalog.plugins.find((plugin) => plugin.hostUpdate).versionCode, 592);
  assert.equal(catalog.plugins.find((plugin) => plugin.id === source.id).minHostVersionCode, 1);
  assert.equal(catalog.plugins.find((plugin) => plugin.id === source.id).maxHostVersionCode, null);
});
