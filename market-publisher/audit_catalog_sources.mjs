import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const OWNER = "aegorsuch";
const DEV_TAG = /^(?=.{1,100}$)(?:[A-Za-z0-9][A-Za-z0-9._-]{0,30}-)?dev-[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/i;
const MAX_PAGES = 10;

async function getJson(fetchImpl, path, allowNotFound = false) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "WearTAK-Market-Audit" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetchImpl(`https://api.github.com${path}`, { headers, redirect: "error" });
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub inventory request failed (HTTP ${response.status}): ${path}`);
  return response.json();
}

async function listPages(fetchImpl, path) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await getJson(fetchImpl, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`Invalid GitHub inventory response: ${path}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error(`GitHub inventory exceeds page limit: ${path}`);
}

function apkAssets(release) {
  if (!release) return [];
  if (!Array.isArray(release.assets)) throw new Error("Release inventory is missing its asset list.");
  return release.assets.filter((asset) =>
    typeof asset?.name === "string" && /\.apk$/i.test(asset.name));
}

function status(source, release, channel) {
  const assets = apkAssets(release);
  if (!assets.length) return "no APK";
  const selected = source
    ? assets.filter((asset) => new RegExp(source.assetPattern, "i").test(asset.name)) : assets;
  if (!selected.length) {
    return "approved; no matching APK";
  }
  if (channel === "release" && (DEV_TAG.test(release.tag_name || "") ||
      selected.every((asset) => /(?:^|[-.])dev(?:[-.]|$)/i.test(asset.name)))) {
    return source ? "approved; Dev-labeled APK" : "Dev-labeled APK; review";
  }
  return source ? "approved" : "unapproved APK; review";
}

export async function auditCatalogSources(devConfig, releaseConfig, fetchImpl = globalThis.fetch) {
  const repositories = await listPages(fetchImpl, `/users/${OWNER}/repos?type=owner`);
  const names = repositories
    .filter((repo) => repo && repo.owner?.login?.toLowerCase() === OWNER &&
      !repo.private && !repo.archived && /^weartak-plugin-[a-z0-9._-]+$/i.test(repo.name) &&
      !["weartak-plugin-sdk", "weartak-plugin-template"].includes(repo.name.toLowerCase()))
    .map((repo) => repo.name.toLowerCase());
  if (new Set(names).size !== names.length) throw new Error("Duplicate repositories in GitHub inventory.");
  names.push("weartak-wearos");

  const approved = (config, name) => config.repositories.find((source) =>
    source.owner.toLowerCase() === OWNER && source.repo.toLowerCase() === name);
  const results = [];
  for (const name of names.sort()) {
    const path = `/repos/${OWNER}/${name}/releases`;
    let dev;
    if (name === "weartak-wearos") {
      dev = await getJson(fetchImpl, `${path}/tags/WearTAK-Dev`, true);
      if (dev && (dev.draft || !dev.prerelease || dev.tag_name !== "WearTAK-Dev")) {
        throw new Error("Invalid WearTAK Dev release.");
      }
    } else {
      const releases = await listPages(fetchImpl, path);
      const candidates = releases.filter((release) => release && !release.draft && release.prerelease &&
        typeof release.tag_name === "string" && DEV_TAG.test(release.tag_name));
      if (candidates.some((release) => !Number.isFinite(Date.parse(release.published_at)))) {
        throw new Error(`Invalid Dev release date for ${name}.`);
      }
      candidates.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
      if (candidates.length > 1 && Date.parse(candidates[0].published_at) === Date.parse(candidates[1].published_at)) {
        throw new Error(`Ambiguous Dev release dates for ${name}.`);
      }
      [dev] = candidates;
    }
    const stable = await getJson(fetchImpl, `${path}/latest`, true);
    if (stable && (stable.draft || stable.prerelease)) {
      throw new Error(`Invalid stable release for ${name}.`);
    }
    results.push({
      repo: name,
      dev: status(approved(devConfig, name), dev, "dev"),
      release: status(approved(releaseConfig, name), stable, "release"),
    });
  }
  return results;
}

async function main() {
  const dev = JSON.parse(await readFile(new URL("./approved-dev-repositories.json", import.meta.url), "utf8"));
  const release = JSON.parse(await readFile(new URL("./approved-repositories.json", import.meta.url), "utf8"));
  const results = await auditCatalogSources(dev, release);
  console.log("Inventory only: APKs and release channels require independent review; this report grants no approval.");
  console.log("| Repository | Dev | Release |");
  console.log("| --- | --- | --- |");
  for (const row of results) console.log(`| ${row.repo} | ${row.dev} | ${row.release} |`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
