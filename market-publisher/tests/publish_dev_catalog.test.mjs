import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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

function devHostFixture({
  versionCode = 593,
  versionName = "5.9.0",
  universalAbis = ["armeabi-v7a", "x86_64"],
  emulatorAbis = ["x86_64"],
  watchAbis = ["armeabi-v7a"],
  extraAssets = [],
  downloadOverrides = {},
  metadataOverrides = {},
  minimumInstalledVersionCode = 592,
} = {}) {
  const sourceCommit = "6c215fc96f03335b5fde8e7340cd1c6cc0f03ad5";
  const prefix = `WearTAK-Dev-${versionName}-vc${versionCode}-g${sourceCommit.slice(0, 12)}`;
  const universalName = `${prefix}-universal.apk`;
  const emulatorName = `${prefix}-Emulator-x86_64.apk`;
  const watchName = `${prefix}-Watch-armeabi-v7a.apk`;
  const universalBytes = Buffer.from(`universal apk ${versionCode}`);
  const emulatorBytes = Buffer.from(`emulator apk ${versionCode}`);
  const watchBytes = Buffer.from(`watch apk ${versionCode}`);
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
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
      hostAsset(3, watchName, watchBytes),
      ...extraAssets,
    ],
  };
  const files = new Map([
    [universalName, universalBytes],
    [emulatorName, emulatorBytes],
    [watchName, watchBytes],
  ]);
  const hostApproval = {
    owner: "aegorsuch",
    repo: "weartak-wearos",
    id: "weartak-dev",
    name: "WearTAK-WearOS-Dev",
    description: "Official WearTAK Dev self-update.",
    publisher: "WearTAK",
    publisherType: "official",
    hostUpdate: true,
    packageName: "com.weartak.wearos.dev",
    expectedSignerSha256: hostSignerSha256,
    minHostVersionCode: 1,
    maxHostVersionCode: null,
    minimumInstalledVersionCode,
    assetPattern: "^WearTAK-Dev-.*-universal\\.apk$",
    releaseTag: "WearTAK-Dev",
  };
  return {
    hostApproval,
    release: hostRelease,
    universalName,
    watchName,
    universalBytes,
    fetchImpl: async (url) => {
      if (url.hostname === "api.github.com") {
        return new Response(JSON.stringify(
          url.pathname.includes("/repos/aegorsuch/weartak-wearos/")
            ? hostRelease : release,
        ));
      }
      const filename = decodeURIComponent(url.pathname.split("/").pop());
      const bytes = downloadOverrides[filename] || files.get(filename);
      if (bytes) return new Response(bytes);
      if (filename === asset.name) return new Response(apk);
      return new Response(null, { status: 404 });
    },
    inspect: async (_bytes, asset, source) => source.hostUpdate
      ? {
        packageName: hostApproval.packageName,
        versionName,
        versionCode,
        signerSha256: hostSignerSha256,
        nativeAbis: asset.name === universalName ? [...universalAbis]
          : asset.name === watchName ? [...watchAbis] : [...emulatorAbis],
        payload: {
          commonSha256: "c".repeat(64),
          native: Object.fromEntries((asset.name === universalName ? ["armeabi-v7a", "x86_64"]
            : asset.name === watchName ? ["armeabi-v7a"] : ["x86_64"])
            .map((abi) => [abi, { "libhost.so": abi === "armeabi-v7a" ? "a".repeat(64) : "b".repeat(64) }])),
        },
        ...(metadataOverrides[asset.name] || {}),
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

test("tracks the newest published approved Dev release and verifies its digest and identity", async () => {
  const { releaseTag, expectedApkSha256, ...base } = source;
  const tracked = { ...base, assetPattern: "^Example.*\\.apk$", latestDev: true };
  const older = { ...release, published_at: "2026-01-01T00:00:00Z" };
  const newestAsset = {
    ...asset,
    digest: `sha256:${digest}`,
    browser_download_url: asset.browser_download_url.replace("dev-1", "dev-2"),
  };
  const newest = { ...release, tag_name: "dev-2", published_at: "2026-01-02T00:00:00Z", assets: [newestAsset] };
  let releases = [older, newest, { ...newest, tag_name: "v3", prerelease: false }];
  const calls = [];
  const settings = {
    target: "wearos-dev",
    fetchImpl: async (url) => {
      calls.push(url.toString());
      return url.hostname === "api.github.com"
        ? new Response(JSON.stringify(releases))
        : new Response(apk);
    },
    inspect: async () => metadata,
  };
  const trackedConfig = { ...config, repositories: [tracked] };
  const catalog = await buildCatalog(trackedConfig, settings);
  assert.equal(catalog.plugins[0].apkUrl, newestAsset.browser_download_url);
  assert.equal(catalog.plugins[0].apkSha256, digest);
  assert.equal(calls.filter((url) => url.includes("/releases/download/")).length, 1);
  assert.ok(calls[0].includes("/releases?per_page=100&page=1"));

  releases = [older, { ...newest, assets: [{ ...newestAsset, digest: `sha256:${"f".repeat(64)}` }] }];
  await assert.rejects(buildCatalog(trackedConfig, settings), /digest mismatch/);
  const olderBytes = Buffer.from("older dev apk");
  const olderAsset = {
    ...newestAsset,
    name: "Example-older.apk",
    browser_download_url: newestAsset.browser_download_url.replace("Example-dev.apk", "Example-older.apk"),
    digest: `sha256:${createHash("sha256").update(olderBytes).digest("hex")}`,
    size: olderBytes.length,
  };
  releases = [older, { ...newest, assets: [newestAsset, olderAsset] }];
  const multiSettings = {
    ...settings,
    fetchImpl: async (url) => url.toString() === olderAsset.browser_download_url
      ? new Response(olderBytes) : settings.fetchImpl(url),
    inspect: async (_bytes, entry) => ({
      ...metadata, versionCode: entry.name === olderAsset.name ? 1 : 2,
    }),
  };
  const newestOnly = await buildCatalog(trackedConfig, multiSettings);
  assert.equal(newestOnly.plugins[0].apkUrl, newestAsset.browser_download_url);
  await assert.rejects(buildCatalog(trackedConfig, {
    ...multiSettings, inspect: async () => metadata,
  }), /ambiguous APKs/);
  releases = [older, newest];
  await assert.rejects(buildCatalog(trackedConfig, {
    ...settings, inspect: async () => ({ ...metadata, signerSha256: "b".repeat(64) }),
  }), /signer mismatch/);
  await assert.rejects(buildCatalog(trackedConfig, {
    ...settings, inspect: async () => ({ ...metadata, packageName: "org.example.other" }),
  }), /package mismatch/);
  await assert.rejects(buildCatalog({
    ...trackedConfig, repositories: [{ ...tracked, owner: "other" }],
  }, settings), /approved personal repository/);
  const previous = {
    ...catalog.plugins[0], versionCode: 2, apkUrl: asset.browser_download_url,
  };
  const withPrevious = { ...settings, previousCatalog: { schemaVersion: 1, plugins: [previous] } };
  const retained = await buildCatalog(trackedConfig, withPrevious);
  assert.deepEqual(retained.plugins[0], previous);
  await assert.rejects(buildCatalog(trackedConfig, {
    ...withPrevious,
    fetchImpl: async (url) => url.toString() === previous.apkUrl
      ? new Response(null, { status: 404 }) : settings.fetchImpl(url),
  }), /previously published Dev plugin.*unavailable/i);
  await assert.rejects(buildCatalog(trackedConfig, {
    ...withPrevious,
    fetchImpl: async (url) => url.toString() === previous.apkUrl
      ? new Response("changed bytes") : settings.fetchImpl(url),
  }), /previously published Dev plugin.*digest mismatch/i);
});

test("tracks releases on later API pages and fails closed on ambiguous dates", async () => {
  const { releaseTag, expectedApkSha256, ...base } = source;
  const trackedConfig = { ...config, repositories: [{ ...base, latestDev: true }] };
  const latestAsset = { ...asset, digest: `sha256:${digest}` };
  const latest = { ...release, published_at: "2026-01-02T00:00:00Z", assets: [latestAsset] };
  let lastPage = [latest];
  const settings = {
    target: "wearos-dev",
    fetchImpl: async (url) => url.hostname !== "api.github.com" ? new Response(apk)
      : new Response(JSON.stringify(url.searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, () => ({ draft: true })) : lastPage)),
    inspect: async () => metadata,
  };
  const catalog = await buildCatalog(trackedConfig, settings);
  assert.equal(catalog.plugins[0].apkSha256, digest);
  lastPage = [latest, { ...latest, tag_name: "dev-2" }];
  await assert.rejects(buildCatalog(trackedConfig, settings), /ambiguous publication dates/);
});

test("rejects Dev plugin rollbacks and changed APKs with unchanged version codes", async () => {
  const previousCatalog = await buildCatalog(config, options());
  const updatedBytes = Buffer.from("updated dev apk");
  const updatedDigest = createHash("sha256").update(updatedBytes).digest("hex");
  const updatedConfig = {
    ...config,
    repositories: [{ ...source, expectedApkSha256: updatedDigest }],
  };
  await assert.rejects(buildCatalog(updatedConfig, {
    ...options({ bytes: updatedBytes }),
    previousCatalog,
  }), /changes bytes without increasing versionCode/);
  await assert.rejects(buildCatalog(updatedConfig, {
    ...options({ bytes: updatedBytes, inspected: { ...metadata, versionCode: 0 } }),
    previousCatalog,
  }), /rollback/);
  const updated = await buildCatalog(updatedConfig, {
    ...options({ bytes: updatedBytes, inspected: { ...metadata, versionCode: 2 } }),
    previousCatalog,
  });
  assert.equal(updated.plugins[0].versionCode, 2);
  assert.equal(updated.plugins[0].apkSha256, updatedDigest);
  const unchanged = await buildCatalog(config, { ...options(), previousCatalog });
  assert.equal(unchanged.plugins[0].apkSha256, digest);
});

test("accepts plugin-prefixed Dev release tags", async () => {
  const releaseTag = "tak-gpt-dev-20261222-170514-eae24724-528db1";
  const approved = { ...source, releaseTag };
  const taggedAsset = {
    ...asset,
    browser_download_url: asset.browser_download_url.replace("/dev-1/", `/${releaseTag}/`),
  };
  const catalog = await buildCatalog(
    { ...config, repositories: [approved] },
    options({ response: { ...release, tag_name: releaseTag, assets: [taggedAsset] } }),
  );
  assert.equal(catalog.plugins[0].apkUrl, taggedAsset.browser_download_url);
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
  await assert.rejects(buildCatalog(config, options({ response: { ...release, assets: [{ ...asset, browser_download_url: asset.browser_download_url.replace("dev-1", "dev-other") }] } })), /selected release tag/);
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

test("rejects arbitrary upper host-version ceilings for Dev plugins", async () => {
  const calls = [];
  await assert.rejects(buildCatalog({
    ...config,
    repositories: [{ ...source, maxHostVersionCode: 591 }],
  }, options({ calls })), /must support all Dev host versions/);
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

test("publishes only the verified universal APK from an APK-only Dev host release", async () => {
  const fixture = devHostFixture();
  const approvals = JSON.parse(await readFile(new URL("../approved-dev-repositories.json", import.meta.url), "utf8"));
  assert.equal(approvals.repositories.find((entry) => entry.hostUpdate).name, "WearTAK-WearOS-Dev");
  assert.ok(approvals.repositories.filter((entry) => !entry.hostUpdate).every((entry) => entry.latestDev));
  assert.equal(new Set(approvals.repositories.map((entry) => entry.id)).size, approvals.repositories.length);
  assert.equal(new Set(approvals.repositories.map((entry) =>
    `${entry.owner.toLowerCase()}/${entry.repo.toLowerCase()}`)).size, approvals.repositories.length);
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
  assert.equal(catalog.plugins[0].name, "WearTAK-WearOS-Dev");
  assert.equal(catalog.plugins[0].hostUpdate, true);
  assert.equal(catalog.plugins[0].apkUrl,
    `https://github.com/aegorsuch/weartak-wearos/releases/download/WearTAK-Dev/${fixture.universalName}`);
  assert.equal(catalog.plugins[0].versionCode, 593);
  assert.equal(catalog.plugins[0].apkSha256,
    createHash("sha256").update(fixture.universalBytes).digest("hex"));
  assert.equal(catalog.plugins[0].apkUrl.includes("-x86_64.apk"), false);
  assert.equal(fixture.release.assets.length, 3);
});

test("selects successive Dev host versions without changing approval and rejects same-code replacement", async () => {
  const first = devHostFixture({ versionCode: 593 });
  const next = devHostFixture({ versionCode: 594 });
  assert.deepEqual(next.hostApproval, first.hostApproval);
  const config = { schemaVersion: 1, catalogTarget: "wearos-dev", repositories: [first.hostApproval] };
  const build = (fixture, previousCatalog) => buildCatalog(config, {
    target: "wearos-dev", fetchImpl: fixture.fetchImpl, inspect: fixture.inspect, previousCatalog,
  });
  const previous = await build(first);
  const updated = await build(next, previous);
  assert.equal(updated.plugins[0].versionCode, 594);
  await assert.rejects(build(first, updated), /rollback/);
  const replacement = devHostFixture({
    downloadOverrides: { [first.universalName]: Buffer.from("different signed build") },
  });
  replacement.release.assets[0].digest = `sha256:${createHash("sha256").update("different signed build").digest("hex")}`;
  await assert.rejects(build(replacement, previous), /changes bytes without increasing versionCode/);
});

test("rejects mixed signed payloads even when release labels and APK metadata match", async () => {
  const baseline = devHostFixture();
  for (const payload of [
    { commonSha256: "d".repeat(64), native: { "armeabi-v7a": { "libhost.so": "a".repeat(64) } } },
    { commonSha256: "c".repeat(64), native: { "armeabi-v7a": { "libhost.so": "e".repeat(64) } } },
    { commonSha256: "c".repeat(64), native: { "armeabi-v7a": { "other.so": "a".repeat(64) } } },
    null,
  ]) {
    const mixed = devHostFixture({ metadataOverrides: { [baseline.watchName]: { payload } } });
    await assert.rejects(buildCatalog({
      schemaVersion: 1, catalogTarget: "wearos-dev", repositories: [mixed.hostApproval],
    }, { target: "wearos-dev", fetchImpl: mixed.fetchImpl, inspect: mixed.inspect }),
    /mismatched signed DEX|mismatched native library/);
  }
});

test("APK payload inspection hashes common content and ABI libraries and rejects duplicate entries", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "catalog-payload-test-"));
  const python = process.platform === "win32" ? "python" : "python3";
  try {
    const create = [
      "import pathlib,sys,zipfile",
      "p=pathlib.Path(sys.argv[1])",
      "for n in ('base','dex','resource','native','duplicate'):",
      " with zipfile.ZipFile(p/(n+'.apk'),'w') as z:",
      "  z.writestr('AndroidManifest.xml',b'manifest')",
      "  z.writestr('classes.dex',b'changed' if n=='dex' else b'dex')",
      "  z.writestr('resources.arsc',b'changed' if n=='resource' else b'resources')",
      "  z.writestr('lib/armeabi-v7a/libhost.so',b'changed' if n=='native' else b'library')",
      "  if n=='duplicate': z.writestr('classes.dex',b'duplicate')",
    ].join("\n");
    const creation = spawnSync(python, ["-c", create, dir], { encoding: "utf8" });
    assert.equal(creation.status, 0, creation.stderr);
    const script = fileURLToPath(new URL("../inspect_apk_payload.py", import.meta.url));
    const run = (name) => spawnSync(python, [script, path.join(dir, `${name}.apk`)], { encoding: "utf8" });
    const base = JSON.parse(run("base").stdout);
    const dex = JSON.parse(run("dex").stdout);
    const resource = JSON.parse(run("resource").stdout);
    const native = JSON.parse(run("native").stdout);
    assert.notEqual(base.commonSha256, dex.commonSha256);
    assert.notEqual(base.commonSha256, resource.commonSha256);
    assert.equal(base.commonSha256, native.commonSha256);
    assert.notDeepEqual(base.native, native.native);
    const duplicate = run("duplicate");
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate entries/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("allows unrelated simulator assets without fetching or publishing them", async () => {
  const fixture = devHostFixture({
    extraAssets: ["WEARTAK-SIM-DEV-windows-x86_64.exe", "WEARTAK-SIM-DEV-source.zip",
      "WEARTAK-SIM-DEV-windows-x86_64.exe.update.json"].map((name, index) => ({
      id: index + 3,
      name,
      size: 2,
      browser_download_url: `https://github.com/aegorsuch/weartak-wearos/releases/download/WearTAK-Dev/${name}`,
    })),
  });
  const downloads = [];
  const catalog = await buildCatalog({
    schemaVersion: 1,
    catalogTarget: "wearos-dev",
    repositories: [fixture.hostApproval],
  }, {
    target: "wearos-dev",
    fetchImpl: (url, ...args) => {
      if (url.hostname !== "api.github.com") downloads.push(url.toString());
      return fixture.fetchImpl(url, ...args);
    },
    inspect: fixture.inspect,
  });
  assert.equal(catalog.plugins.length, 1);
  assert.equal(downloads.length, 3);
  assert.ok(downloads.every((url) => url.endsWith(".apk")));
  assert.ok(catalog.plugins[0].apkUrl.endsWith(fixture.universalName));
});

test("rejects host releases with provenance, extra APKs, bad digests, metadata, ABIs, or rollback", async () => {
  const catalogConfig = (hostApproval) => ({
    schemaVersion: 1,
    catalogTarget: "wearos-dev",
    repositories: [hostApproval],
  });
  const extraAsset = devHostFixture({
    extraAssets: [{
      id: 3,
      name: "provenance.json",
      size: 2,
      digest: `sha256:${"a".repeat(64)}`,
      browser_download_url: "https://github.com/aegorsuch/weartak-wearos/releases/download/WearTAK-Dev/provenance.json",
    }],
  });
  await assert.rejects(buildCatalog(catalogConfig(extraAsset.hostApproval), {
    target: "wearos-dev",
    fetchImpl: extraAsset.fetchImpl,
    inspect: extraAsset.inspect,
  }), /must not contain provenance.json/);

  const extraApk = devHostFixture({
    extraAssets: [{ id: 3, name: "unapproved.apk", size: 2 }],
  });
  await assert.rejects(buildCatalog(catalogConfig(extraApk.hostApproval), {
    target: "wearos-dev",
    fetchImpl: extraApk.fetchImpl,
    inspect: extraApk.inspect,
  }), /exactly three host APK assets/);

  const missingWatch = devHostFixture();
  missingWatch.release.assets = missingWatch.release.assets.filter((asset) =>
    asset.name !== missingWatch.watchName);
  await assert.rejects(buildCatalog(catalogConfig(missingWatch.hostApproval), {
    target: "wearos-dev",
    fetchImpl: missingWatch.fetchImpl,
    inspect: missingWatch.inspect,
  }), /exactly three host APK assets/);

  const duplicateRole = devHostFixture();
  duplicateRole.release.assets[2] = { ...duplicateRole.release.assets[1] };
  await assert.rejects(buildCatalog(catalogConfig(duplicateRole.hostApproval), {
    target: "wearos-dev", fetchImpl: duplicateRole.fetchImpl, inspect: duplicateRole.inspect,
  }), /roles or filenames are invalid or ambiguous/);

  for (const changes of [{ prerelease: false }, { tag_name: "other-tag" }, { draft: true }]) {
    const invalidChannel = devHostFixture();
    Object.assign(invalidChannel.release, changes);
    await assert.rejects(buildCatalog(catalogConfig(invalidChannel.hostApproval), {
      target: "wearos-dev", fetchImpl: invalidChannel.fetchImpl, inspect: invalidChannel.inspect,
    }), /pinned published Dev prerelease/);
  }

  const badWatchAbi = devHostFixture({ watchAbis: ["x86_64"] });
  await assert.rejects(buildCatalog(catalogConfig(badWatchAbi.hostApproval), {
    target: "wearos-dev",
    fetchImpl: badWatchAbi.fetchImpl,
    inspect: badWatchAbi.inspect,
  }), /Watch-armeabi-v7a APK package, version, signer or ABI check failed/);

  const badWatchDigest = devHostFixture();
  badWatchDigest.release.assets.find((entry) => entry.name === badWatchDigest.watchName).digest = `sha256:${"f".repeat(64)}`;
  await assert.rejects(buildCatalog(catalogConfig(badWatchDigest.hostApproval), {
    target: "wearos-dev",
    fetchImpl: badWatchDigest.fetchImpl,
    inspect: badWatchDigest.inspect,
  }), /Watch-armeabi-v7a APK digest mismatch/);

  const tamperedWatch = devHostFixture({
    downloadOverrides: {
      "WearTAK-Dev-5.9.0-vc593-g6c215fc96f03-Watch-armeabi-v7a.apk": Buffer.from("tampered"),
    },
  });
  await assert.rejects(buildCatalog(catalogConfig(tamperedWatch.hostApproval), {
    target: "wearos-dev",
    fetchImpl: tamperedWatch.fetchImpl,
    inspect: tamperedWatch.inspect,
  }), /Watch-armeabi-v7a APK digest mismatch/);

  for (const metadataOverride of [
    { packageName: "com.example.wrong" }, { versionCode: 592 },
    { versionName: "5.9.1" }, { signerSha256: "b".repeat(64) },
  ]) {
    const invalidWatch = devHostFixture({
      metadataOverrides: {
        "WearTAK-Dev-5.9.0-vc593-g6c215fc96f03-Watch-armeabi-v7a.apk": metadataOverride,
      },
    });
    await assert.rejects(buildCatalog(catalogConfig(invalidWatch.hostApproval), {
      target: "wearos-dev",
      fetchImpl: invalidWatch.fetchImpl,
      inspect: invalidWatch.inspect,
    }), /Watch-armeabi-v7a APK package, version, signer or ABI check failed/);
  }

  const mixedBuild = devHostFixture();
  mixedBuild.release.assets[1].name = mixedBuild.release.assets[1].name.replace("vc593", "vc594");
  await assert.rejects(buildCatalog(catalogConfig(mixedBuild.hostApproval), {
    target: "wearos-dev", fetchImpl: mixedBuild.fetchImpl, inspect: mixedBuild.inspect,
  }), /mixed builds/);

  const badDownloadedBytes = devHostFixture({
    downloadOverrides: {
      "WearTAK-Dev-5.9.0-vc593-g6c215fc96f03-universal.apk": Buffer.from("tampered"),
    },
  });
  await assert.rejects(buildCatalog(catalogConfig(badDownloadedBytes.hostApproval), {
    target: "wearos-dev",
    fetchImpl: badDownloadedBytes.fetchImpl,
    inspect: badDownloadedBytes.inspect,
  }), /universal APK digest mismatch/);

  const missingAbi = devHostFixture({ universalAbis: ["armeabi-v7a"] });
  await assert.rejects(buildCatalog(catalogConfig(missingAbi.hostApproval), {
    target: "wearos-dev",
    fetchImpl: missingAbi.fetchImpl,
    inspect: missingAbi.inspect,
  }), /package, version, signer or ABI check failed/);

  const badEmulatorAbi = devHostFixture({ emulatorAbis: ["armeabi-v7a"] });
  await assert.rejects(buildCatalog(catalogConfig(badEmulatorAbi.hostApproval), {
    target: "wearos-dev",
    fetchImpl: badEmulatorAbi.fetchImpl,
    inspect: badEmulatorAbi.inspect,
  }), /Emulator-x86_64 APK package, version, signer or ABI check failed/);

  const badMetadata = devHostFixture({
    metadataOverrides: {
      "WearTAK-Dev-5.9.0-vc593-g6c215fc96f03-universal.apk": {
        packageName: "com.example.wrong",
      },
    },
  });
  await assert.rejects(buildCatalog(catalogConfig(badMetadata.hostApproval), {
    target: "wearos-dev",
    fetchImpl: badMetadata.fetchImpl,
    inspect: badMetadata.inspect,
  }), /universal APK package, version, signer or ABI check failed/);

  for (const metadataOverride of [
    { versionName: "5.9.1" },
    { versionCode: 592 },
    { signerSha256: "b".repeat(64) },
  ]) {
    const invalidMetadata = devHostFixture({
      metadataOverrides: {
        "WearTAK-Dev-5.9.0-vc593-g6c215fc96f03-universal.apk": metadataOverride,
      },
    });
    await assert.rejects(buildCatalog(catalogConfig(invalidMetadata.hostApproval), {
      target: "wearos-dev",
      fetchImpl: invalidMetadata.fetchImpl,
      inspect: invalidMetadata.inspect,
    }), /universal APK package, version, signer or ABI check failed/);
  }

  const rollback = devHostFixture();
  await assert.rejects(buildCatalog(catalogConfig(rollback.hostApproval), {
    target: "wearos-dev",
    fetchImpl: rollback.fetchImpl,
    inspect: rollback.inspect,
    previousCatalog: {
      schemaVersion: 1,
      plugins: [{
        id: "weartak-dev",
        packageName: rollback.hostApproval.packageName,
        hostUpdate: true,
        versionCode: 594,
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
        versionCode: 593,
        apkSha256: createHash("sha256").update(unchanged.universalBytes).digest("hex"),
      }],
    },
  });
  assert.equal(unchangedCatalog.plugins[0].versionCode, 593);
});

test("requires Dev plugins to support every Dev host version", async () => {
  const fixture = devHostFixture({ versionCode: 593 });
  const buildWithPlugin = (pluginSource) => buildCatalog({
    ...config,
    repositories: [pluginSource, fixture.hostApproval],
  }, {
    target: "wearos-dev",
    fetchImpl: fixture.fetchImpl,
    inspect: fixture.inspect,
  });
  const tooNewMinimum = { ...source, minHostVersionCode: 590 };
  await assert.rejects(buildWithPlugin(tooNewMinimum),
    /must support all Dev host versions/);
  const catalog = await buildWithPlugin(source);
  assert.equal(catalog.plugins.length, 2);
  assert.equal(catalog.plugins.find((plugin) => plugin.hostUpdate).versionCode, 593);
  assert.equal(catalog.plugins.find((plugin) => plugin.id === source.id).maxHostVersionCode, null);
});
