# TAKwerx Market catalog publisher

This repository owns publisher code and a reusable workflow; it does not
change the active WearTAK mirror or deploy production content by itself. The
published root URL remains
`https://aegorsuch.github.io/weartak-wearos/catalog.json`, preserving the URL
and signing identity already trusted by watch builds. The publisher builds
both root and `https://aegorsuch.github.io/weartak-wearos/stable/catalog.json`
in one Pages artifact, using the same signing identity.

The publisher reads only reviewed entries in
[`market-publisher/approved-repositories.json`](../market-publisher/approved-repositories.json).
It queries stable GitHub releases, enforces APK package and signer policy,
checks HTTPS redirects and download limits, computes SHA-256 digests, and
signs the catalog with Ed25519. It reuses unchanged entries only from the
previous catalog after verifying that catalog's signature.

OmniBlast's production approval is limited to WearTAK host version code
`5901229`: service discovery and binding were verified on that host with
OmniBlast `5.9.0-p7+de6b9a0e` (version code `5900007`, APK SHA-256
`f553be35d5732edc17e60dbdbc45801445d687f5fbe10f7ac39ca7193978de9b`).
Bluetooth-dependent feature behavior has not been verified. Expand the bounds
only after testing additional host versions.

## Host package transition

The approved stable host is `com.weartak.wearos`, signed by the production
certificate in the approval file. Dev APKs and prereleases are not eligible.
The former `com.aitech.weartak_civ` package is a separate Android app: it
cannot be updated in place or have its data automatically migrated by this
catalog. Previous entries for that package are not reused under the new
approval.

The root catalog contains only approved plugins. The stable catalog contains
the same plugin entries and the approved native stable host. Thus existing
legacy and Dev clients can continue parsing the root feed, but legacy host
self-updates are no longer provided. At WearOS revision
[`1f181d22`](https://github.com/aegorsuch/weartak-wearos/blob/1f181d2229bde4709dad64f7dedfa46575cd2ba5/app/src/main/java/com/aitech/weartak_civ/market/MarketCatalog.kt),
the renamed stable client accepts its own host entry and filters a legacy v1
host entry, but legacy and Dev clients reject a v1 catalog containing the
stable renamed host entry. Adding both host entries to one feed is not a safe
migration strategy.

Before deploying, stop or update every older root-only Pages publisher: a Pages
deployment replaces the entire artifact and can erase the stable path. Verify
both signatures, plugin inventories, and client parsing after deployment
before configuring stable clients to use the stable URL. Caller pins require
a separately reviewed update after a canonical publisher commit exists.

The dual-feed job targets the `github-pages-dual-feed` environment. Before
updating the caller, create that environment and restrict deployments to
`main`. Keep the old `github-pages` environment present, with selected-branch
rules that do not permit `main`, to block old root-only jobs. Verify both
policies and resolve any in-flight old publisher before activation. GitHub
can automatically create a missing environment without protection rules, so
do not delete either environment or rely on automatic creation.

## Reusable workflow

The workflow at
`.github/workflows/publish-market-catalog.yml` is `workflow_call`-only. It
checks out publisher source at the caller-provided immutable `publisher_ref`,
runs tests, builds the signed catalog, and uses the caller workflow's GitHub
context and token permissions for Pages deployment. GitHub documents that
the `github` context in a called workflow is associated with its caller; Pages
therefore remains associated with the caller repository. This revision accepts
only `catalog_target: wearos` and the WearOS caller; Tracker callers must
remain pinned to a Tracker-capable revision.

The caller must grant `contents: read`, `pages: write`, and `id-token: write`
to the reusable-workflow job and pass its existing public key as
`market_catalog_public_key`. On trusted runs, pass the existing signing secret
explicitly as `catalog_signing_key`; tests can run without this secret. Keep
the private key in the existing mirror repository. Do not create a
same-named `catalog_signing_key` secret in the `github-pages-dual-feed` environment,
since environment secrets take precedence over a passed secret. The called
workflow refuses publication for pull requests and `pull_request_target`;
publication also requires the caller ref to be `main`.

After this repository has a reviewed commit SHA, replace `SHA` below with
that exact 40-character commit in both places. Keep a test-only call for pull
requests with no secret, and use the secret-bearing call only for trusted
events:

```yaml
jobs:
  test-publisher:
    if: github.event_name == 'pull_request'
    permissions:
      contents: read
    uses: aegorsuch/weartak-takwerx-market/.github/workflows/publish-market-catalog.yml@SHA
    with:
      publisher_ref: SHA
      market_catalog_public_key: ${{ vars.MARKET_CATALOG_PUBLIC_KEY }}

  publish:
    if: github.event_name != 'pull_request' && github.event_name != 'pull_request_target' && github.ref == 'refs/heads/main'
    permissions:
      contents: read
      pages: write
      id-token: write
    uses: aegorsuch/weartak-takwerx-market/.github/workflows/publish-market-catalog.yml@SHA
    with:
      publisher_ref: SHA
      market_catalog_public_key: ${{ vars.MARKET_CATALOG_PUBLIC_KEY }}
    secrets:
      catalog_signing_key: ${{ secrets.MARKET_CATALOG_SIGNING_KEY }}
```

Keep the existing mirror's schedule and other trusted triggers. Preserve its
GitHub Pages configuration and legacy `github-pages` environment. Do not pass the
signing secret on pull-request runs. Pinning the workflow and checkout to the
same reviewed SHA means later publisher changes cannot silently acquire the
secret; every pin update should be reviewed as privileged code.

## Signed format and limits

The output is the existing JSON envelope: Base64 payload and Base64 Ed25519
signature. Payload schema stays version 1. HTTPS is required for catalog and
APK URLs; redirects cannot downgrade to HTTP. APKs are capped at 250 MiB to
match client limits. See the WearTAK market documentation in
[`weartak-wearos`](https://github.com/aegorsuch/weartak-wearos) for client
verification and installation behavior.
