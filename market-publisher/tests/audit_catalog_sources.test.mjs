import assert from "node:assert/strict";
import test from "node:test";
import { auditCatalogSources } from "../audit_catalog_sources.mjs";

const repo = (name, extra = {}) => ({ name, owner: { login: "aegorsuch" }, private: false, archived: false, ...extra });
const apk = (name) => ({ name });
const release = (tag, prerelease, assets, published_at = "2026-01-01T00:00:00Z") =>
  ({ tag_name: tag, prerelease, draft: false, assets, published_at });

test("reports separate channels and missing or Dev-labeled APKs without approving sources", async () => {
  const repos = [repo("weartak-plugin-one"), repo("weartak-plugin-two"), repo("weartak-plugin-sdk"),
    repo("weartak-plugin-private", { private: true }), repo("other")];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const path = new URL(url).pathname;
    if (path === "/users/aegorsuch/repos") return Response.json(repos);
    if (path.endsWith("/weartak-plugin-one/releases/latest")) {
      return Response.json(release("v1", false, [apk("plugin-dev-p1.apk")]));
    }
    if (path.endsWith("/weartak-plugin-two/releases/latest") ||
        path.includes("/weartak-wearos/releases/")) return new Response(null, { status: 404 });
    if (path.endsWith("/weartak-plugin-one/releases")) {
      return Response.json([
        release("dev-2", true, [apk("plugin.apk")], "2026-01-02T00:00:00Z"),
        release("dev-1", true, [], "2026-01-01T00:00:00Z"),
      ]);
    }
    if (path.endsWith("/weartak-plugin-two/releases")) return Response.json([]);
    assert.fail(`Unexpected request: ${url}`);
  };
  const dev = { repositories: [{ owner: "aegorsuch", repo: "weartak-plugin-one", assetPattern: "\\.apk$" }] };
  const stable = { repositories: [] };
  assert.deepEqual(await auditCatalogSources(dev, stable, fetchImpl), [
    { repo: "weartak-plugin-one", dev: "approved", release: "Dev-labeled APK; review" },
    { repo: "weartak-plugin-two", dev: "no APK", release: "no APK" },
    { repo: "weartak-wearos", dev: "no APK", release: "no APK" },
  ]);
  assert.equal(calls.some((url) => url.includes("plugin-sdk")), false);
});

test("fails on API errors and ambiguous Dev releases", async () => {
  await assert.rejects(auditCatalogSources({ repositories: [] }, { repositories: [] },
    async () => new Response(null, { status: 403 })), /HTTP 403/);
  await assert.rejects(auditCatalogSources({ repositories: [] }, { repositories: [] }, async (url) => {
    if (new URL(url).pathname === "/users/aegorsuch/repos") return Response.json([repo("weartak-plugin-one")]);
    return Response.json([release("dev-1", true, []), release("dev-2", true, [])]);
  }), /Ambiguous Dev release dates/);
});

test("reports mismatched asset patterns and incomplete release metadata", async () => {
  const configs = [{ repositories: [{ owner: "aegorsuch", repo: "weartak-wearos", assetPattern: "^expected\\.apk$" }] },
    { repositories: [] }];
  const responses = async (url) => {
    if (new URL(url).pathname === "/users/aegorsuch/repos") return Response.json([]);
    if (url.endsWith("/tags/WearTAK-Dev")) {
      return Response.json(release("WearTAK-Dev", true, [apk("other.apk")]));
    }
    return new Response(null, { status: 404 });
  };
  assert.equal((await auditCatalogSources(...configs, responses))[0].dev, "approved; no matching APK");
  await assert.rejects(auditCatalogSources(...configs, async (url) => {
    if (new URL(url).pathname === "/users/aegorsuch/repos") return Response.json([]);
    if (url.endsWith("/tags/WearTAK-Dev")) return Response.json({ tag_name: "WearTAK-Dev", prerelease: true });
    return new Response(null, { status: 404 });
  }), /missing its asset list/);
});
