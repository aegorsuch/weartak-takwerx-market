# TAKwerx Market catalog publisher

This repository owns publisher code and reusable workflows; it does not
change the active WearTAK mirror by itself. WearOS publishes two signed feeds
to its existing Pages site: root `catalog.json` remains the plugin feed
already trusted by watches, while `stable/catalog.json` includes the approved
WearTAK host update.

The publisher reads only reviewed entries in
[`market-publisher/approved-repositories.json`](../market-publisher/approved-repositories.json).
It queries published GitHub releases, enforces APK package and signer policy,
checks HTTPS redirects and download limits, computes SHA-256 digests, and
signs the catalog with Ed25519. It reuses unchanged entries only from the
previous catalog after verifying that catalog's signature.

For failed approved-release API requests, diagnostics identify the repository
and HTTP status. Validated rate-limit numbers, numeric retry delay (at most
one day), and GitHub request ID are included when available; response bodies
and other headers are not logged. Missing or malformed values are omitted.
Failures still stop publication without retries.

## Host display metadata

The approved WearOS host entry uses display name `WearTAK-WearOS`. Its
identity remains `id: weartak`, `packageName: com.weartak.wearos`,
`publisherType: official`, and `hostUpdate: true`, sourced from
`aegorsuch/weartak-wearos`. The publisher attribution remains `WearTAK`.
Clients may hide redundant host-row attribution after validating the host
identity; the signed catalog retains that attribution.

The stable feed at `/stable/catalog.json` contains the official
`com.weartak.wearos` host package. The root feed excludes the host and retains
the plugin catalog already trusted by watches. Both feeds are published
together by the reusable `wearos` target.

Tracker is approved only in
[`approved-tracker-repositories.json`](../market-publisher/approved-tracker-repositories.json),
not the WearOS approval file. Its identity is `id: weartak-tracker`,
`packageName: com.tak.weartak_tracker`, `publisherType: official`, and
`hostUpdate: true`, sourced from `aegorsuch/weartak-tracker`. Its display name
is `WearTAK-Tracker` and publisher attribution is `WearTAK`. Tracker APKs must
match the independently verified certificate SHA-256:

```text
430f146736b3dafc44157ff0b62836d16202244da17209176cb335ef0e63f2ec
```

Plugin names and publisher attribution in the WearOS approval file are
unchanged. No WearOS plugins are implicitly approved for Tracker; adding
compatible plugins requires review of Tracker's separate approval file.

## Isolated catalog targets

`MARKET_CATALOG_TARGET` selects `wearos` (default) or `tracker`. The reusable
workflow exposes the same selection as `catalog_target`. Each target selects
its own approval file and previous signed catalog URL:

| Target | Deployment caller | Catalog URL |
| --- | --- | --- |
| `wearos` | `aegorsuch/weartak-wearos` | `https://aegorsuch.github.io/weartak-wearos/catalog.json` (plugins); `https://aegorsuch.github.io/weartak-wearos/stable/catalog.json` (host + plugins) |
| `tracker` | `aegorsuch/weartak-tracker` | `https://aegorsuch.github.io/weartak-tracker/catalog.json` (planned; not activated) |

WearOS root and stable feeds are written in one artifact; cache reuse prefers
the signature-verified stable feed and falls back to root only when stable is
missing. Invalid signatures fail closed. Tracker uses its own caller-owned
Pages site. The workflow rejects a caller/target mismatch before checking out
publisher code or using the signing key. Never deploy different targets to
the same Pages site: a Pages deployment replaces that site's artifact. Local
output defaults are separate as well:
`market-publisher/site` for WearOS and `market-publisher/tracker-site` for
Tracker. Keep overrides via `MARKET_OUTPUT_DIR` separate.

Tracker's approval file declares `catalogTarget: tracker`; configuration and
selected target must match. Host policy binds each target to its exact
official repository and package. Known host packages cannot be submitted as
community plugins. The publisher rejects foreign host approvals instead of
relying on client-side filtering. Cache reuse fetches and signature-verifies
only the selected target's previous catalog. Signed envelope and payload
schema remain unchanged for these v1 targets.

## Dev catalog

`MARKET_CATALOG_TARGET=wearos-dev` requires an explicit reviewed
`MARKET_APPROVED_REPOSITORIES` file with `schemaVersion: 1` and
`catalogTarget: wearos-dev`. Approved personal repositories use `latestDev`
to select the most recently published Dev-tagged GitHub prerelease, excluding
drafts and stable releases. From matching APKs in that release, the publisher
selects the highest verified versionCode and rejects ambiguous same-code bytes.
It verifies the GitHub asset digest against the
downloaded bytes, plus the approved repository, package and signer. This policy
replaces manual per-release artifact hash approval; GitHub release metadata is
not independent build provenance. Legacy explicitly pinned releases remain
supported. Community display names must end with ` Dev`. APK version names
are preserved exactly.
For each previously published Dev plugin, changed APK bytes require a strictly
higher versionCode. If the latest release violates that rule, the publisher
logs a warning and retains the previously signed entry only after re-downloading
it and checking its digest and approved identity. An unavailable or altered
previous APK stops publication.

The canonical Dev feed is
`https://aegorsuch.github.io/weartak-takwerx-market/catalog.json`. Its signed
schemaVersion 1 catalog contains approved plugins and one Dev host self-update
entry named `WearTAK-WearOS-Dev`. The universal APK for
`com.weartak.wearos.dev` is verified. That APK must contain both
`armeabi-v7a` and `x86_64` (and no other ABI), use the pinned Dev signer
`a3ed63aa088d53fcd0b5e3f2dabeda4cf06775bbaa0b5d29e4d4a286a16d4830`, fit the
client's 250 MiB limit, and have a versionCode newer than the installed Dev
host. The publisher selects the latest assets from the approved Dev release
without pinning a specific version, source commit, or APK digest.

The WearTAK Dev release must contain exactly three host APK assets and no
`provenance.json`. Unrelated simulator EXE, source ZIP and update JSON assets
may remain on the release; the publisher does not download or publish them.
The catalog selects only the universal APK; the
x86_64-only and armeabi-v7a-only APKs remain emulator- and watch-specific.
The publisher requires matching version and commit labels in all three names,
hashes each downloaded APK against its GitHub release digest, verifies the
approved package, signer, version and ABI sets, and rejects extra or missing
APK assets. It compares common payloads and native library hashes across the
three APKs. Python 3 is required for ZIP inspection. Only the universal APK
enters the Ed25519-signed catalog. The mutable
[`WearTAK-Dev` release](https://github.com/aegorsuch/weartak-wearos/releases/tag/WearTAK-Dev),
filename labels, release digests and APK signatures do not constitute a
cryptographic source or build attestation.

The initial host approval pins the verified installed versionCode as its
minimum floor; later builds compare against the previous signed Dev catalog.
Dev plugin approvals must set `maxHostVersionCode` to `null`; upper version
ceilings are not supported.

The Dev client trusts its dedicated Ed25519 catalog key, not the Release key.
Keep `DEV_MARKET_CATALOG_SIGNING_KEY` and
`DEV_MARKET_CATALOG_PUBLIC_KEY` separate from Release credentials. The
`github-pages-dev` environment permits deployment only from `main`; the workflow
checks hourly and also supports manual dispatch without a required reviewer.

Dev plugin approvals support every Dev host version, with minimum `1` and no
maximum:

| Plugin | Minimum | Maximum |
| --- | ---: | ---: |
| Iridium GO | 1 | None |
| Jumpmaster | 1 | None |
| LACE | 1 | None |
| MOPP | 1 | None |
| OmniBlast | 1 | None |
| Sextant | 1 | None |
| TAK CAD | 1 | None |
| TAK-GPT | 1 | None |
| UAS Tool | 1 | None |

Seven previously reviewed plugins connected to emulator WearTAK Dev host code 592 in a
startup/discovery/binding test. This does not verify complete plugin
functionality, hardware behavior, Iridium GO, or every future Dev host. Removing host
version bounds makes all Dev plugins eligible on every Dev host, but does not
guarantee runtime compatibility. Keep Dev and Release approval tracks separate.

An earlier Dev source and catalog review found these release details, which
do not establish the behavior of newer releases. A tag
resolving to a source commit does not prove that the published APK was built
from that commit:

| Plugin | Dev tag -> source commit | APK code | compileSdk / minSdk | SDK/API evidence |
| --- | --- | ---: | --- | --- |
| Jumpmaster | `dev-5.9.0-2c6b0ec` -> `2c6b0ecae702631bd6fad7560287877d168ef364` | 2 | 34 / 30 | Local debug/release SDK AAR |
| LACE | `dev-5.9.0-3a8df98` -> `3a8df98c84c5f4de3e5df65e893839da79e284ab` | 590 | 35 / 30 | Dev uses release SDK AAR |
| MOPP | `dev-5.9.0-7c5d0df` -> `7c5d0dfc7bbd5c11c04ae5b10fbb96f5b971824f` | 591 | 35 / 30 | Dev uses release SDK AAR |
| OmniBlast | `dev-5.9.0-code4-6b28d2d` -> `6b28d2d044fca954fbd182052d52654d6f7793ac` | 4 | 34 / 30 | Updated dark-menu logo; runtime and hardware behavior unverified |
| Sextant | `dev-5.9.0-ec8f82ef` -> `ec8f82ef79d26c2d0dfd4847ac2d62be81eae384` | 590 | 35 / 30 | Dev uses release SDK AAR |
| TAK-CAD | `dev-tak-cad-5.9.0-5b7dba9` -> `5b7dba917aaa816e103c774eb0f78cce4c92d659` | 590 | 34 / 30 | External SDK AAR; version not pinned in inspected Gradle file |
| UAS Tool | `dev-5.9.0-c51f414` -> `c51f4140e6f2c503497a754bf5212d0e90ea119b` | 590 | 34 / 30 | Local SDK AAR and AIDL map-overlay interfaces |

All inspected manifests declare `com.weartak.plugin.action.PLUGIN_SERVICE`.
The SDK AAR identity/version is not established by the Gradle declarations
alone. `compileSdk`, `minSdk`, service declarations, and APK version codes do
not prove host Binder/API compatibility. The old host asset names contain
`ed4855a1aa11`, but that is not independently established CI source
provenance. There is no evidence that a newer host is a version-only change.
Do not infer runtime compatibility from static metadata. Dev plugin approvals
use minimum `1` and no upper ceiling; keep full functionality and hardware
compatibility claims limited to verified evidence.

Before claiming runtime compatibility with a higher Dev host, verify host and
plugin APK hashes, signers, catalog configuration, and source/artifact identity.
Test the same-signer host on both a watch and an emulator: install each selected
plugin, verify discovery and binding, exercise start/stop and each plugin's
host API/capability flows, and record results. UAS Tool was temporarily enabled
for the authorized emulator test; its original preferences were restored and
verified. No watch settings were changed.

The malformed legacy `weartak-dev-v1` release marker is not valid ownership
metadata and refers to an arm64 asset that is absent. Do not infer ownership,
accept that asset, or mutate release assets based on that marker alone. The
590 host APKs were removed only after independent verification and approval of
the 593 replacements. Keep the Release URL/key unchanged.

Provide a dedicated Ed25519 signing key and matching public key using
`MARKET_CATALOG_SIGNING_KEY` and `MARKET_CATALOG_PUBLIC_KEY`. Local output
defaults to `market-publisher/wearos-dev-site/catalog.json`. This target is
not enabled in the reusable Release deployment workflow. The dedicated Dev
workflow owns its deployment. The Dev host must use the exact
HTTPS URL and matching Dev public key, independently of Release.

Before deploying, coordinate the host configuration and Dev release owners,
verify all three APK digests, signer and compatibility.
GitHub Pages replaces the entire Dev site artifact on each deployment. Release
and Dev use separate Pages sites and signing keys. Do not change Release trust
or publish until the replacement is verified and approved.

### Dedicated deployment

The Dev endpoint is
`https://aegorsuch.github.io/weartak-takwerx-market/catalog.json`. Pages is
enabled for this repository. The dedicated
`publish-dev-market-catalog.yml` workflow tests the publisher on relevant
pushes and pull requests. Publication runs on the hourly schedule or manual
dispatch from this repository's `main` branch after successful tests. The
`github-pages-dev` environment allows only `main`. The workflow builds and verifies one
signed Dev `catalog.json` artifact. It uses pinned action revisions, scoped
Pages/OIDC permissions, and serialized runs. Missing or empty plugin
approvals fail rather than publishing an empty feed.

The scheduled and manually dispatched workflow also inventories the owner's
public WearTAK plugin repositories and WearOS host in a separate job. Its
summary flags unapproved APKs, missing APKs, asset-pattern mismatches, and
Dev-labeled stable APKs. Run `node market-publisher/audit_catalog_sources.mjs`
locally for the same report. This is a metadata inventory, not APK verification
or automatic approval: review package, signer, digest, channel, and compatibility
before adding a source. Repositories without qualifying APKs remain unapproved.
The Release workflow caller must pin a reviewed immutable Market commit before
Release approval changes take effect.

Somewear is pending Release approval because its latest stable GitHub release
contains a Dev-labeled APK. The currently deployed catalog still lists that
APK until a reviewed catalog update is deployed. Do not treat the
production-signed APK as a Dev-channel APK: its package and signer do not match
the Dev profile.

A separate Dev Ed25519 key was generated in process memory and sent directly
to the protected environment secret `DEV_MARKET_CATALOG_SIGNING_KEY`; no
private key file or log was created. Its X.509 SPKI Base64 public key is in
repository variable `DEV_MARKET_CATALOG_PUBLIC_KEY`. Do not reuse the APK
signing certificate or production catalog key. Restrict who can change the
workflow, approval file, key settings and deployment environment. No private
backup was exported: losing the Actions secret requires a new key and a Dev
host trust update. Never silently rotate it. Verify the signed feed and APK
pins before configuring the host.

The first reviewed Dev source is Jumpmaster's `dev-0.1.0-21a600f` release,
package `com.weartak.plugin.jumpmaster.dev`, pinned to the independently
verified APK hash in the Dev approval file. The release includes GPL text,
runtime notices, and exact public Jumpmaster and SDK source revisions with
rebuild instructions. Its emulator discovery, initialization and binding test
used host APK SHA-256
`7826dab386b0fc4c5b63ff0abc5d32af6c0f9c3087025d567a3e2485b11a43a7`,
identified as Dev host version code `590`. A later emulator test reported
startup discovery and binding for all seven signed Dev catalog plugins on
host code `592`; it did not test complete functionality or hardware. This
prototype is not for operational use. Aircraft profiles and wind
providers are not implemented; production-signed coexistence and inline
subtitle rendering remain unverified and are disclosed in the catalog.
Other pending repositories are not fetched or published.

The Dev build must use the canonical Dev URL and matching Dev public key,
separate from Release. Verify those values in the actual installed Dev APK;
do not infer runtime configuration from source defaults. The current host
Gradle inputs are environment variables `WEARTAK_MARKET_CATALOG_URL` and
`WEARTAK_MARKET_CATALOG_PUBLIC_KEY`, or Gradle properties
`weartakMarketCatalogUrl` and `weartakMarketCatalogPublicKey`; environment
variables take precedence. Scope these inputs to the Dev build, because the
host reads them in its default configuration rather than a Dev-only block.
Rebuild and verify the actual installed Dev APK; do not change Release URL or
trust. Catalog host-version minimums are explicit review decisions, not APK
version codes or Android minSdk values. WearOS plugin approvals permit every
same-track host version (minimum `1`, no maximum).
OmniBlast release
`5.9.0-p7+de6b9a0e` (package `com.weartak.plugin.omniblast`, version code
`5900007`, APK SHA-256
`f553be35d5732edc17e60dbdbc45801445d687f5fbe10f7ac39ca7193978de9b`) was
discovered and bound by production WearTAK `5.9.0-p1229+870ee7f6` (version
code `5901229`); Android reported the Binder connection as received and
bound, and WearTAK logged a settings push for OmniBlast. Its approval retains
minimum host code `1` and has no upper ceiling; higher Release hosts are not
runtime-verified by this test. Catalog signer pinning and Android's
existing-package signer checks remain separate from host binding and
compatibility checks.

Previously inspected Dev host APKs reported versionCode `590`, equal to the
then-installed host version, and could not update that installation. A future
Dev self-update must have a verified versionCode greater than the installed
host. Public host APKs at versionCode `593` have startup/discovery/binding
evidence on an emulator. This does not establish full runtime or hardware
compatibility. Public APK verification does not install an APK; installation
still requires user confirmation.

## Shared schema v2 (local generation only)

An explicit `MARKET_CATALOG_TARGET=shared` builds one v2 catalog from a
reviewed configuration supplied in `MARKET_APPROVED_REPOSITORIES`. The file
must declare `schemaVersion: 2` and `catalogTarget: shared`; no approval file
is selected by default. Each reviewed entry
retains the existing source, package, signer and release-asset policy fields,
but replaces v1 host-version fields with `targets`. Each target has exactly
`productId`, `editionIds`, `minHostVersionCode` and `maxHostVersionCode`.
Products are `weartak-wearos` or `weartak-tracker`, with at most one target per
product. Editions are nonempty, unique selections of `civ` and `mil`; bounds
are positive safe integer minimums and either null or an integer maximum at
least as large as the minimum. WearOS plugin targets must use minimum `1` and
no maximum; Tracker targets retain separate reviewed bounds. Host updates must
target only their own product and retain the existing host identity and signer
rules.

Use the existing signing key and matching public key through
`MARKET_CATALOG_SIGNING_KEY` and `MARKET_CATALOG_PUBLIC_KEY`. Local output
defaults to `market-publisher/shared-site/catalog.json` and may be overridden
with `MARKET_OUTPUT_DIR`. Shared generation does not fetch or reuse a previous
catalog because no shared endpoint has been authorized. Existing v1 targets,
URLs, workflows, secrets and caller pins are unchanged.

Before any shared deployment, review the shared approval list and each
product/edition/version range, confirm all intended clients support v2 and
trust the same existing catalog signing identity, and authorize an endpoint,
hosting/caller permissions and deployment. Verify that endpoint and signature
before switching clients. If existing client trust keys differ, resolve that
separately without silently rotating keys. Until rollout is authorized, retain
both existing v1 outputs; do not activate the reusable deployment workflow
for shared output.

### Per-host v2 drafts

`approved-wearos-v2.json` and `approved-tracker-v2.json` are isolated v2
inputs for the existing shared-mode publisher, not deployment configuration.
They retain each v1 source and host range. Aster carries both reviewed product
targets and their respective v1 ranges; other WearOS entries carry only the
current WearOS CIV target, while the Tracker host carries CIV and MIL. These
legacy mappings preserve currently configured client eligibility, not proof of
runtime compatibility or approval for additional products or editions.

Generate each locally using `MARKET_CATALOG_TARGET=shared` and an explicit
`MARKET_APPROVED_REPOSITORIES` pointing at the desired draft. Supply that
host's existing signing key and corresponding public key, and a distinct
`MARKET_OUTPUT_DIR`; never write over a v1 output. Shared mode does not reuse
the existing signed v1 catalog. The publisher tests check that draft sources
and host ranges remain aligned with the v1 approval files.

Deployment, URLs, and client changes remain unauthorized. Before rollout,
review each target and range, verify installed clients and actual runtime
compatibility, preserve both feeds in each Pages artifact, and test rollback.
The existing v1 publisher rejects a v2 previous catalog, so save a verified
v1 artifact for restoration before replacing any existing endpoint.

### Tracker activation (not performed)

The canonical signed p65 release resolves the historical APK-size blocker
described below. Tracker generation deliberately fails if no eligible verified
host APK can be included; it must not deploy an empty catalog in place of its
host update.

After review and explicit release authorization, publish a publisher revision
and configure a caller in the Tracker mirror on trusted `main`, pinned to that
revision. Set `catalog_target: tracker` in the reusable-workflow call, retain
the explicit public-key input and signing-secret mapping shown below, and
configure Tracker's own Pages environment. Provision its intended catalog
signing identity explicitly; the APK signer pin above is not a catalog public
key. Do not copy, rotate, or change the WearOS catalog secret or public key.

After the isolated endpoint is deployed and its signature verified, update
Tracker's canonical build configuration to that URL and its matching catalog
public key. Existing Tracker builds configured for the WearOS URL will not
switch automatically. Do not add Tracker to the WearOS approval file or
change WearOS's URL/key. These publication, key provisioning, Pages, and client-build configuration
steps require separate deployment authorization.

## Tracker APK-size investigation

The canonical signed
[`WearTAK-Tracker-5.8.4-p65.apk`](https://github.com/aegorsuch/weartak-tracker/releases/tag/takgov-pipeline)
resolves the size blocker: 143,355,363 bytes (136.71 MiB), version code
`5860065`, version name `5.8.4-p65+750ebead`. TAK.gov
[pipeline 65](https://git.tak.gov/core/weartak-core/weartak-tracker/-/pipelines/1872308)
built source `750ebead9db232c86c539ef3ea730e46cb77c990`. Independent
verification of its job artifact confirmed the sole pinned APK signer above,
package `com.tak.weartak_tracker`, and exactly `arm64-v8a` and `armeabi-v7a`
native libraries. The GitHub mirror reports the same size and SHA-256:

```text
80611e2b9aa91eeb2bee4d9b81020f9d560da0443ba6797484c6b5f7e126aba4
```

Both publisher and client retain the 262,144,000-byte cap. The following
p61 findings are historical, not the current release's eligibility.

The previously verified Release-channel release
[`WearTAK-Tracker-5.8.4-p61.apk`](https://github.com/aegorsuch/weartak-tracker/releases/tag/takgov-pipeline)
is 282,357,132 bytes (269.28 MiB). It exceeds the publisher and Tracker client
limit of 262,144,000 bytes (250 MiB) by 20,213,132 bytes (19.28 MiB).
Both limits remain unchanged. The client checks both declared content length
and streamed byte count; raising only the publisher cap would still produce
an undownloadable update.

The APK SHA-256 matches GitHub asset metadata and the canonical release
receipt:

```text
aa2e1933dff3b0c6ca27767b8fce1f8b3afee47495356f2566677d784d4b9b6c
```

`apksigner verify --verbose --print-certs` verified one v2 signer matching
Tracker's pinned certificate. `apkanalyzer` verified package
`com.tak.weartak_tracker`, version code `5860061`, and version name
`5.8.4-p61+7a871d8f`. The signer also matches the
[canonical source's CI check at the release commit](https://github.com/aegorsuch/weartak-tracker/blob/7a871d8f7c387017b6f436b32ccd715b7f08b55c/.gitlab-ci.yml).

ZIP inspection shows native libraries are stored uncompressed for four ABIs:

| APK directory | Stored bytes |
| --- | ---: |
| `lib/arm64-v8a` | 80,777,856 |
| `lib/x86_64` | 73,167,880 |
| `lib/x86` | 65,789,396 |
| `lib/armeabi-v7a` | 56,303,992 |

`libdittoffi.so` dominates each ABI. The two x86 directories alone occupy
138,957,276 bytes. A reviewed canonical ABI-specific or ARM-only release
could fit without raising download limits, if it preserves supported watch
architectures. Rebuild and sign canonically, then reverify final size,
package, signer, and digest; never edit the signed APK to remove libraries.
No Tracker build settings or client limits were changed here.

## Reusable workflow

The workflow at
`.github/workflows/publish-market-catalog.yml` is `workflow_call`-only. It
checks out publisher source at the caller-provided immutable `publisher_ref`,
runs tests, builds the signed catalog, and uses the caller workflow's GitHub
context and token permissions for Pages deployment. GitHub documents that
the `github` context in a called workflow is associated with its caller; Pages
therefore remains associated with the caller repository.

The caller must grant `contents: read`, `pages: write`, and `id-token: write`
to the reusable-workflow job and pass its existing public key as
`market_catalog_public_key`. On trusted runs, pass the existing signing secret
explicitly as `catalog_signing_key`; tests can run without this secret. Keep
the private key in the existing mirror repository. Do not create a
same-named `catalog_signing_key` secret in the `github-pages` environment,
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
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          repository: aegorsuch/weartak-takwerx-market
          ref: SHA
          path: publisher
          persist-credentials: false
      - run: node --test publisher/market-publisher/tests/publish_catalog.test.mjs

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
GitHub Pages configuration and `github-pages` environment. Do not pass the
signing secret on pull-request runs. Pinning the workflow and checkout to the
same reviewed SHA means later publisher changes cannot silently acquire the
secret; every pin update should be reviewed as privileged code.

Run pull-request tests directly from the pinned checkout rather than calling
the publishing workflow with read-only permissions. GitHub validates nested
job permissions even when the nested publishing job would be skipped; a
test-only reusable call would therefore require unnecessary Pages/OIDC grants.

## Signed format and limits

The output is the existing JSON envelope: Base64 payload and Base64 Ed25519
signature. Existing targets emit schema 1; opt-in shared generation emits
schema 2. HTTPS is required for catalog and
APK URLs; redirects cannot downgrade to HTTP. APKs are capped at 250 MiB to
match client limits. See the WearTAK market documentation in
[`weartak-wearos`](https://github.com/aegorsuch/weartak-wearos) for client
verification and installation behavior.
