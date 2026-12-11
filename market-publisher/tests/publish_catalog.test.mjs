import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  fetchPreviousCatalog,
  fetchPreviousForBuild,
  buildCatalog,
  MAX_APK_BYTES,
  parseSignerSha256,
  signCatalog,
  writeCatalogs,
} from "../publish_catalog.mjs";

function source(overrides = {}) {
  return {
    owner: "aegorsuch",
    repo: "weartak-plugin-example",
    id: "example",
    name: "Example",
    description: "Example WearTAK plugin.",
    publisher: "aegorsuch",
    publisherType: "community",
    hostUpdate: false,
    packageName: "org.example.plugin",
    expectedSignerSha256: "a".repeat(64),
    minHostVersionCode: 5840000,
    maxHostVersionCode: null,
    assetPattern: "^WearTAK-Plugin-Example-.*\\.apk$",
    ...overrides,
  };
}

function fetchForRelease(assets, { releaseOverrides = {}, assetBytes = new Map() } = {}) {
  return async (url) => {
    if (url.toString().startsWith("https://api.github.com/")) {
      return new Response(JSON.stringify({
        draft: false,
        prerelease: false,
        assets,
        ...releaseOverrides,
      }), { status: 200 });
    }
    const bytes = assetBytes.get(new URL(url).pathname.split("/").pop());
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(bytes, { status: 200 });
  };
}

test("builds entries only from stable APK assets and uses verified metadata", async () => {
  const assets = [
    {
      name: "WearTAK-Plugin-Example-1.apk",
      size: 3,
      browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/WearTAK-Plugin-Example-1.apk",
    },
    {
      name: "provenance.json",
      size: 3,
      browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/provenance.json",
    },
  ];
  const apk = Buffer.from([1, 2, 3]);
  const catalog = await buildCatalog(
    { schemaVersion: 1, repositories: [source()] },
    {
      fetchImpl: fetchForRelease(assets, {
        assetBytes: new Map([[assets[0].name, apk]]),
      }),
      inspect: async () => ({
        packageName: "org.example.plugin",
        versionName: "1.2.0",
        versionCode: 12,
        signerSha256: "a".repeat(64),
      }),
    },
  );

  assert.equal(catalog.plugins.length, 1);
  const { publisherReleaseFingerprint, ...plugin } = catalog.plugins[0];
  assert.match(publisherReleaseFingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(plugin, {
    id: "example",
    name: "Example",
    description: "Example WearTAK plugin.",
    publisher: "aegorsuch",
    publisherType: "community",
    packageName: "org.example.plugin",
    versionName: "1.2.0",
    versionCode: 12,
    minHostVersionCode: 5840000,
    maxHostVersionCode: null,
    apkUrl: assets[0].browser_download_url,
    apkSha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    signerSha256: "a".repeat(64),
    sourceUrl: "https://github.com/aegorsuch/weartak-plugin-example",
    hostUpdate: false,
  });
});

test("rejects releases signed by a certificate outside the approved profile", async () => {
  const asset = {
    name: "WearTAK-Plugin-Example-1.apk",
    size: 3,
    browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/WearTAK-Plugin-Example-1.apk",
  };
  await assert.rejects(
    buildCatalog(
      { schemaVersion: 1, repositories: [source()] },
      {
        fetchImpl: fetchForRelease([asset], {
          assetBytes: new Map([[asset.name, Buffer.from("apk")]]),
        }),
        inspect: async () => ({
          packageName: "org.example.plugin",
          versionName: "1.2.0",
          versionCode: 12,
          signerSha256: "b".repeat(64),
        }),
      },
    ),
    /APK signer mismatch/,
  );
});

test("publishes the approved stable WearTAK host and rejects mismatched APKs", async () => {
  const config = JSON.parse(await readFile(
    new URL("../approved-repositories.json", import.meta.url), "utf8",
  ));
  const host = config.repositories.find((entry) => entry.hostUpdate);
  const name = "WearTAK-5.9.0-p1111.apk";
  const devName = "WearTAK-Dev-5.9.0-p1111.apk";
  const asset = {
    name,
    size: 3,
    browser_download_url: `https://github.com/aegorsuch/weartak-wearos/releases/download/TAK.gov-Forge-CI-CD-Pipeline-Release/${name}`,
  };
  const devAsset = { ...asset, name: devName, browser_download_url: asset.browser_download_url.replace(name, devName) };
  const metadata = {
    packageName: "com.weartak.wearos",
    versionName: "5.9.0-p1111+1f181d22",
    versionCode: 5901111,
    signerSha256: "1579b600cd84e619e76a91c2db6b031938c999bc2aad926b9a51ec2b166d348d",
  };
  const input = { schemaVersion: 1, repositories: [host] };
  const options = {
    fetchImpl: fetchForRelease([asset, devAsset], { assetBytes: new Map([[name, Buffer.from("apk")]]) }),
    inspect: async (_bytes, selected) => {
      assert.equal(selected.name, name);
      return metadata;
    },
  };
  const [entry] = (await buildCatalog(input, options)).plugins;
  assert.equal(entry.packageName, metadata.packageName);
  assert.equal(entry.signerSha256, metadata.signerSha256);
  assert.equal(entry.versionCode, metadata.versionCode);
  assert.equal(entry.apkUrl, asset.browser_download_url);
  assert.equal(entry.apkSha256, "dd37c2d7274f7ea982cb83390c36918fee9ce8889073c44b68cdc00bdb8c3e04");

  let inspections = 0;
  const legacyCatalog = { plugins: [{ ...entry, packageName: "com.aitech.weartak_civ" }] };
  const [refreshed] = (await buildCatalog(input, {
    ...options,
    previousCatalog: legacyCatalog,
    inspect: async () => { inspections += 1; return metadata; },
  })).plugins;
  assert.equal(inspections, 1);
  assert.equal(refreshed.packageName, "com.weartak.wearos");

  for (const [field, value, error] of [
    ["packageName", "com.aitech.weartak_civ", /package mismatch/],
    ["packageName", "com.weartak.wearos.dev", /package mismatch/],
    ["packageName", "com.example.wrong", /package mismatch/],
    ["signerSha256", "a".repeat(64), /signer mismatch/],
  ]) {
    await assert.rejects(buildCatalog(input, {
      ...options, inspect: async () => ({ ...metadata, [field]: value }),
    }), error);
  }
  await assert.rejects(buildCatalog({ ...input, repositories: [{ ...host, expectedSignerSha256: undefined }] },
    options), /require an approved signer/);
  await assert.rejects(buildCatalog({ ...input, repositories: [{ ...host, packageName: "com.aitech.weartak_civ" }] },
    options), /Only the official/);
  await assert.rejects(buildCatalog({ ...input, repositories: [{ ...host, owner: "other" }] },
    options), /Only the official/);
  for (const packageName of ["com.weartak.wearos", "com.aitech.weartak_civ", "com.weartak.wearos.dev"]) {
    await assert.rejects(buildCatalog({ schemaVersion: 1, repositories: [source({ packageName })] },
      { fetchImpl: async () => assert.fail("Reserved package must not reach network.") }), /host package/);
  }
});

test("rejects Dev-only, prerelease, draft and oversized WearTAK host releases", async () => {
  const config = JSON.parse(await readFile(
    new URL("../approved-repositories.json", import.meta.url), "utf8",
  ));
  const input = { schemaVersion: 1, repositories: [config.repositories.find((entry) => entry.hostUpdate)] };
  const devAsset = {
    name: "WearTAK-Dev-5.9.0-p1111.apk",
    size: 3,
    browser_download_url: "https://github.com/aegorsuch/weartak-wearos/releases/download/v1/WearTAK-Dev-5.9.0-p1111.apk",
  };
  const noInspect = async () => assert.fail("Ineligible APK must not be inspected.");
  await assert.rejects(buildCatalog(input, { fetchImpl: fetchForRelease([devAsset]), inspect: noInspect }),
    /no matching APK/);
  for (const releaseOverrides of [{ prerelease: true }, { draft: true }]) {
    await assert.rejects(buildCatalog(input, {
      fetchImpl: fetchForRelease([devAsset], { releaseOverrides }), inspect: noInspect,
    }), /no eligible stable release/);
  }
  await assert.rejects(buildCatalog(input, {
    fetchImpl: fetchForRelease([{ ...devAsset, name: "WearTAK-5.9.0-p1111.apk", size: MAX_APK_BYTES + 1 }]),
    inspect: noInspect,
  }), /no eligible APK within the size limit/);
});

test("publishes Nearby Drop with a p1012-only host range", async () => {
  const config = JSON.parse(await readFile(
    new URL("../approved-repositories.json", import.meta.url),
    "utf8",
  ));
  const nearby = config.repositories.find((entry) => entry.id === "nearby-drop");
  assert.ok(nearby);
  assert.equal(config.pendingRepositories.includes("aegorsuch/weartak-plugin-nearby-drop"), false);

  const name = "WearTAK-Plugin-Nearby-Drop-5.9.0-p38.apk";
  const asset = {
    name,
    size: 3,
    browser_download_url: `https://github.com/aegorsuch/weartak-plugin-nearby-drop/releases/download/TAK.gov-Forge-CI-CD-Pipeline-Release/${name}`,
  };
  const options = {
    fetchImpl: fetchForRelease([asset], { assetBytes: new Map([[name, Buffer.from("apk")]]) }),
    inspect: async () => ({
      packageName: "com.weartak.plugin.nearbydrop",
      versionName: "5.9.0-p38+1821e52e",
      versionCode: 5900038,
      signerSha256: "1579b600cd84e619e76a91c2db6b031938c999bc2aad926b9a51ec2b166d348d",
    }),
  };
  const input = { schemaVersion: 1, repositories: [nearby] };
  const [entry] = (await buildCatalog(input, options)).plugins;
  assert.equal(entry.packageName, "com.weartak.plugin.nearbydrop");
  assert.equal(entry.versionCode, 5900038);
  assert.equal(entry.minHostVersionCode, 5901012);
  assert.equal(entry.maxHostVersionCode, 5901012);

  for (const [field, value, error] of [
    ["packageName", "com.example.wrong", /package mismatch/],
    ["signerSha256", "a".repeat(64), /signer mismatch/],
  ]) {
    await assert.rejects(buildCatalog(input, {
      ...options,
      inspect: async () => ({ ...await options.inspect(), [field]: value }),
    }), error);
  }
});

test("publishes production OmniBlast only for the tested p1229 host", async () => {
  const config = JSON.parse(await readFile(
    new URL("../approved-repositories.json", import.meta.url), "utf8",
  ));
  const matches = config.repositories.filter((entry) => entry.id === "omniblast");
  assert.equal(matches.length, 1);
  assert.equal(config.pendingRepositories.includes("aegorsuch/weartak-plugin-omniblast"), false);
  const name = "WearTAK-Plugin-OmniBlast-5.9.0-p7.apk";
  const asset = {
    name,
    size: 3,
    browser_download_url: `https://github.com/aegorsuch/weartak-plugin-omniblast/releases/download/TAK.gov-Forge-CI-CD-Pipeline-Release/${name}`,
  };
  const metadata = {
    packageName: "com.weartak.plugin.omniblast",
    versionName: "5.9.0-p7+de6b9a0e",
    versionCode: 5900007,
    signerSha256: "1579b600cd84e619e76a91c2db6b031938c999bc2aad926b9a51ec2b166d348d",
  };
  const input = { schemaVersion: 1, repositories: matches };
  const options = {
    fetchImpl: fetchForRelease([asset], { assetBytes: new Map([[name, Buffer.from("apk")]]) }),
    inspect: async () => metadata,
  };
  const [entry] = (await buildCatalog(input, options)).plugins;
  assert.equal(entry.packageName, metadata.packageName);
  assert.equal(entry.signerSha256, metadata.signerSha256);
  assert.equal(entry.versionCode, 5900007);
  assert.equal(entry.apkUrl, asset.browser_download_url);
  assert.equal(entry.minHostVersionCode, 5901229);
  assert.equal(entry.maxHostVersionCode, 5901229);
  for (const [field, value, error] of [
    ["packageName", "com.weartak.plugin.omniblast.dev", /package mismatch/],
    ["signerSha256", "a".repeat(64), /signer mismatch/],
  ]) {
    await assert.rejects(buildCatalog(input, {
      ...options, inspect: async () => ({ ...metadata, [field]: value }),
    }), error);
  }
  const devName = "WearTAK-Plugin-OmniBlast-Dev-5.9.0-p7.apk";
  await assert.rejects(buildCatalog(input, {
    fetchImpl: fetchForRelease([{ ...asset, name: devName }]),
  }), /no matching APK/);
});

test("reuses unchanged approved release metadata without downloading APK again", async () => {
  const assets = [{
    id: 17,
    name: "WearTAK-Plugin-Example-1.apk",
    size: 3,
    updated_at: "2026-01-01T00:00:00Z",
    browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/WearTAK-Plugin-Example-1.apk",
  }];
  const apk = Buffer.from([1, 2, 3]);
  const fetchImpl = fetchForRelease(assets, {
    assetBytes: new Map([[assets[0].name, apk]]),
  });
  const firstCatalog = await buildCatalog(
    { schemaVersion: 1, repositories: [source()] },
    {
      fetchImpl,
      inspect: async () => ({
        packageName: "org.example.plugin",
        versionName: "1.2.0",
        versionCode: 12,
        signerSha256: "a".repeat(64),
      }),
    },
  );
  const secondCatalog = await buildCatalog(
    { schemaVersion: 1, repositories: [source()] },
    {
      fetchImpl,
      previousCatalog: firstCatalog,
      inspect: async () => assert.fail("Unchanged release must reuse signed catalog metadata."),
    },
  );
  assert.deepEqual(secondCatalog, firstCatalog);
  for (const [field, value] of [
    ["sourceUrl", "https://github.com/other/repo"],
    ["apkSha256", "invalid"],
    ["signerSha256", "b".repeat(64)],
  ]) {
    let inspections = 0;
    const refreshed = await buildCatalog(
      { schemaVersion: 1, repositories: [source()] },
      {
        fetchImpl,
        previousCatalog: { ...firstCatalog, plugins: [{ ...firstCatalog.plugins[0], [field]: value }] },
        inspect: async () => {
          inspections += 1;
          return {
            packageName: "org.example.plugin", versionName: "1.2.0", versionCode: 12,
            signerSha256: "a".repeat(64),
          };
        },
      },
    );
    assert.equal(inspections, 1);
    assert.deepEqual(refreshed, firstCatalog);
  }
});

test("skips prereleases and fails when an approved repository has no stable release", async () => {
  const prereleaseCatalog = await buildCatalog(
    { schemaVersion: 1, repositories: [source()] },
    {
      fetchImpl: fetchForRelease([], { releaseOverrides: { prerelease: true } }),
      inspect: async () => assert.fail("Prerelease must not be inspected."),
    },
  );
  assert.deepEqual(prereleaseCatalog.plugins, []);

  await assert.rejects(
    buildCatalog(
      { schemaVersion: 1, repositories: [source()] },
      { fetchImpl: async () => new Response(null, { status: 404 }) },
    ),
    /has no stable release/,
  );
});

test("does not fetch repositories listed only as pending", async () => {
  const catalog = await buildCatalog({
    schemaVersion: 1,
    repositories: [],
    pendingRepositories: ["example-owner/weartak-plugin-not-listed"],
  }, {
    fetchImpl: async () => assert.fail("Pending repository must not be queried."),
  });
  assert.deepEqual(catalog.plugins, []);
});

test("skips APKs larger than the client download limit", async () => {
  assert.equal(MAX_APK_BYTES, 250 * 1024 * 1024);
  const asset = {
    name: "WearTAK-Plugin-Example-1.apk",
    size: MAX_APK_BYTES + 1,
    browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/app.apk",
  };
  const catalog = await buildCatalog(
    { schemaVersion: 1, repositories: [source()] },
    {
      fetchImpl: fetchForRelease([asset]),
      inspect: async () => assert.fail("Oversized APK must not be downloaded."),
    },
  );
  assert.deepEqual(catalog.plugins, []);
});

test("rejects insecure release redirects and duplicate packages", async () => {
  const redirectAssets = [{
    name: "WearTAK-Plugin-Example-1.apk",
    size: 1,
    browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/app.apk",
  }];
  const redirectFetch = async (url) => {
    if (url.toString().startsWith("https://api.github.com/")) {
      return new Response(JSON.stringify({
        draft: false,
        prerelease: false,
        assets: redirectAssets,
      }), { status: 200 });
    }
    return new Response(null, {
      status: 302,
      headers: { location: "http://malicious.example/app.apk" },
    });
  };
  await assert.rejects(
    buildCatalog(
      { schemaVersion: 1, repositories: [source()] },
      { fetchImpl: redirectFetch },
    ),
    /HTTPS URL/,
  );

  const duplicate = source({ owner: "another-owner", repo: "another-plugin", id: "another" });
  await assert.rejects(
    buildCatalog(
      {
        schemaVersion: 1,
        repositories: [
          source({ expectedSignerSha256: "b".repeat(64) }),
          { ...duplicate, packageName: "org.example.plugin", expectedSignerSha256: "b".repeat(64) },
        ],
      },
      {
        fetchImpl: async (url) => {
          const parsed = new URL(url);
          if (parsed.hostname === "api.github.com") {
            const repo = parsed.pathname.split("/")[3];
            const asset = {
              name: "WearTAK-Plugin-Example-1.apk",
              size: 3,
              browser_download_url: `https://github.com/${parsed.pathname.split("/")[2]}/${repo}/releases/download/v1/app.apk`,
            };
            return new Response(JSON.stringify({
              draft: false,
              prerelease: false,
              assets: [asset],
            }), { status: 200 });
          }
          return new Response(Buffer.from("apk"), { status: 200 });
        },
        inspect: async () => ({
          packageName: "org.example.plugin",
          versionName: "1.0",
          versionCode: 1,
          signerSha256: "b".repeat(64),
        }),
      },
    ),
    /duplicate APK package names/,
  );
});

test("sends the GitHub token only to GitHub during release redirects", async () => {
  const oldToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "test-token";
  const requests = [];
  const asset = {
    name: "WearTAK-Plugin-Example-1.apk",
    size: 3,
    browser_download_url: "https://github.com/aegorsuch/weartak-plugin-example/releases/download/v1/app.apk",
  };
  try {
    await buildCatalog({ schemaVersion: 1, repositories: [source()] }, {
      fetchImpl: async (url, options) => {
        requests.push([url.hostname, options.headers.Authorization]);
        if (url.hostname === "api.github.com") {
          return new Response(JSON.stringify({ draft: false, prerelease: false, assets: [asset] }));
        }
        if (url.hostname === "github.com") {
          return new Response(null, {
            status: 302, headers: { location: "https://objects.githubusercontent.com/app.apk" },
          });
        }
        return new Response(Buffer.from("apk"));
      },
      inspect: async () => ({
        packageName: "org.example.plugin", versionName: "1", versionCode: 1,
        signerSha256: "a".repeat(64),
      }),
    });
    assert.deepEqual(requests, [
      ["api.github.com", "Bearer test-token"],
      ["github.com", "Bearer test-token"],
      ["objects.githubusercontent.com", undefined],
    ]);
  } finally {
    if (oldToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = oldToken;
  }
});

test("extracts a single signer digest and rejects ambiguous signer sets", () => {
  assert.equal(
    parseSignerSha256("Signer #1 certificate SHA-256 digest: AA:".concat("AB:".repeat(30), "AC")),
    "aa".concat("ab".repeat(30), "ac"),
  );
  assert.throws(
    () => parseSignerSha256("Signer #1 certificate SHA-256 digest: " + "aa".repeat(32) +
      "\nSigner #2 certificate SHA-256 digest: " + "bb".repeat(32)),
    /exactly one/,
  );
});

test("signs exact catalog bytes with the configured Ed25519 key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyBase64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const catalog = { schemaVersion: 1, plugins: [] };
  const envelope = JSON.parse(signCatalog(catalog, privateKeyPem, publicKeyBase64));
  const payload = Buffer.from(envelope.payload, "base64");

  assert.deepEqual(JSON.parse(payload.toString("utf8")), catalog);
  assert.equal(
    verify(null, payload, publicKey, Buffer.from(envelope.signature, "base64")),
    true,
  );
  assert.throws(
    () => signCatalog(catalog, privateKeyPem, "invalid"),
    /does not match/,
  );
});

test("accepts only a valid previously signed catalog", async () => {
  const keys = generateKeyPairSync("ed25519");
  const publicKeyBase64 = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const privateKeyPem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const envelope = signCatalog({ schemaVersion: 1, plugins: [] }, privateKeyPem, publicKeyBase64);
  const catalog = await fetchPreviousCatalog(
    async () => new Response(envelope, { status: 200 }),
    publicKeyBase64,
  );
  assert.deepEqual(catalog, { schemaVersion: 1, plugins: [] });

  await assert.rejects(
    fetchPreviousCatalog(
      async () => new Response(envelope.replace(/.$/, "x"), { status: 200 }),
      publicKeyBase64,
    ),
    /signature is invalid|envelope is invalid/,
  );

  const requested = [];
  const stable = await fetchPreviousCatalog(async (url) => {
    requested.push(url.toString());
    return new Response(envelope, { status: 200 });
  }, publicKeyBase64, "stable");
  assert.deepEqual(stable, { schemaVersion: 1, plugins: [] });
  assert.deepEqual(requested, ["https://aegorsuch.github.io/weartak-wearos/stable/catalog.json"]);
  await assert.rejects(fetchPreviousCatalog(
    async () => new Response(envelope.replace(/.$/, "x"), { status: 200 }),
    publicKeyBase64, "stable",
  ), /signature is invalid|envelope is invalid/);
  assert.equal(await fetchPreviousCatalog(
    async () => new Response(null, { status: 404 }), publicKeyBase64, "stable",
  ), null);

  const fallbackRequests = [];
  const previous = await fetchPreviousForBuild(async (url) => {
    fallbackRequests.push(url.toString());
    return url.pathname.endsWith("/stable/catalog.json")
      ? new Response(null, { status: 404 }) : new Response(envelope, { status: 200 });
  }, publicKeyBase64);
  assert.deepEqual(previous, { schemaVersion: 1, plugins: [] });
  assert.deepEqual(fallbackRequests, [
    "https://aegorsuch.github.io/weartak-wearos/stable/catalog.json",
    "https://aegorsuch.github.io/weartak-wearos/catalog.json",
  ]);
  await assert.rejects(fetchPreviousForBuild(async () =>
    new Response(envelope.replace(/.$/, "x"), { status: 200 }), publicKeyBase64),
  /signature is invalid|envelope is invalid/);
});

test("writes independently signed root and stable catalogs with identical plugin inventory", async () => {
  const keys = generateKeyPairSync("ed25519");
  const publicKeyBase64 = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const privateKeyPem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const catalog = {
    schemaVersion: 1,
    plugins: [
      { id: "host", packageName: "com.weartak.wearos", hostUpdate: true },
      { id: "plugin", packageName: "org.example.plugin", hostUpdate: false },
    ],
  };
  const output = await mkdtemp(path.join(os.tmpdir(), "market-catalog-test-"));
  try {
    await writeCatalogs(catalog, output, privateKeyPem, publicKeyBase64);
    const readSigned = async (...parts) => {
      const envelope = JSON.parse(await readFile(path.join(output, ...parts), "utf8"));
      const payload = Buffer.from(envelope.payload, "base64");
      assert.equal(verify(null, payload, keys.publicKey, Buffer.from(envelope.signature, "base64")), true);
      return JSON.parse(payload.toString("utf8"));
    };
    const root = await readSigned("catalog.json");
    const stable = await readSigned("stable", "catalog.json");
    assert.deepEqual(root.plugins, [catalog.plugins[1]]);
    assert.deepEqual(stable, catalog);
    assert.deepEqual(stable.plugins.filter((plugin) => !plugin.hostUpdate), root.plugins);

    await assert.rejects(writeCatalogs(
      { ...catalog, plugins: [catalog.plugins[1]] }, output, privateKeyPem, publicKeyBase64,
    ), /requires exactly one approved/);
    await assert.rejects(writeCatalogs({
      ...catalog, plugins: [{ ...catalog.plugins[0], packageName: "com.aitech.weartak_civ" }],
    }, output, privateKeyPem, publicKeyBase64), /requires exactly one approved/);
    await assert.rejects(writeCatalogs(catalog, output, privateKeyPem, "invalid"), /does not match/);
    assert.deepEqual(await readSigned("catalog.json"), root);
    assert.deepEqual(await readSigned("stable", "catalog.json"), stable);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
