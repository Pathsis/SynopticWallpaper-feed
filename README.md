# SynopticWallpaper Feed

Public pipeline repository for the **SynopticWallpaper / SynopticWallpaper** Android live wallpaper.
GitHub Actions pack upstream weather data into an app-ready CDN feed: a `manifest.json` plus
versioned assets (radar/typhoons cached as immutable; GFS/ECMWF assets revalidated hourly because
their replay-compatible paths may be rewritten when shard bounds change).

## Public legal pages

- Privacy Policy: https://synoptic.pathos.page/privacy
- Terms of Use: https://synoptic.pathos.page/terms
- Landing page: https://synoptic.pathos.page/

Served by Cloudflare Worker `synoptic-legal` (source `feed-pipeline/legal-worker.js`, config
`feed-pipeline/wrangler.legal.toml`) on the custom domain `synoptic.pathos.page` in zone
`pathos.page`. Deploy with `cd feed-pipeline && wrangler deploy -c wrangler.legal.toml`.
The pages are minimal bilingual (English + 中文) static HTML with no scripts or external assets,
and should be kept aligned with the app's in-app Privacy Policy / Terms / Disclaimer pages.
Also supports `/privacy.html` and `/terms.html` aliases.

## Production deployment (Cloudflare R2 — private via authenticated API)

The public app feed endpoint is the versioned API gateway **`https://api.synoptic.pathos.page/v1`**
(legacy combined feed including the RainViewer `radar` layer) and **`https://api.synoptic.pathos.page/v2`**
(same feed with RainViewer stripped from manifests and its radar assets blocked). Worker
`synoptic-api` reads the private R2 bucket `synopticwallaper-feed` through its `FEED_BUCKET`
binding; **`feed.pathos.page` is no longer a public bucket domain** and the Android app has no
public-feed fallback.

The gateway requires `Authorization: Bearer <FEED_API_TOKEN>` (or `X-API-Key`) on every feed route;
only `/v1|v2/health` and `/v1|v2/app/config` are public. Stage 2a uses one shared testing token
stored as the Cloudflare Worker secret `FEED_API_TOKEN` and the Android build-time
`local.properties` `feed.apiToken` (`BuildConfig.DEFAULT_FEED_API_TOKEN`); replace it with Play
entitlement device tokens when billing ships. Rotate the token by updating both sides and
redeploying the Worker.

The Android app's legacy `https://pathsis.github.io/SynopticWallaper-feed` and jsDelivr `@feed-data`
URLs are only retained as migration strings for already-installed prototypes.

| Item | Value |
| :--- | :--- |
| Cloudflare account ID | `<CLOUDFLARE_ACCOUNT_ID>` |
| R2 bucket | `synopticwallaper-feed` (WNAM), private (custom domain removed) |
| API gateway | `https://api.synoptic.pathos.page` (Worker `synoptic-api`, bindings `FEED_BUCKET` + `AUTH_DB`; `/auth/*` direct-distribution activation, `/afdian/*` automated order fulfillment, cron `*/10 * * * *` reconciliation) |
| Worker config/source | `feed-pipeline/wrangler.toml`, `feed-pipeline/api-worker.js` |
| Worker secrets | `FEED_API_TOKEN` (legacy/shared auth), `AUTH_JWT_SECRET` (direct activation JWT), `AUTH_EMAIL_SECRET` (email HMAC), `AUTH_CODE_SECRET` (Afdian code derivation), `AFDIAN_USER_ID`, `AFDIAN_TOKEN` (Afdian OpenAPI; optional until certification), see cron Worker docs below |
| S3 API endpoint | `https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com` |
| S3 bucket path | `s3://synopticwallaper-feed/` |
| R2 API token | Account API token `synopticwallaper-feed-upload`, Object Read & Write, scoped to `synopticwallaper-feed` only |
| Cache policy | radar/typhoon versioned assets `public, max-age=604800, immutable`; `gfs/` and `ecmwf/` assets `public, max-age=3600, must-revalidate` (same paths, safe to rewrite on bounds changes); manifests `public, max-age=60` (API Worker adds auth-aware `private`, `Vary`, `nosniff`) |

R2 credentials are stored **only** as GitHub Actions repository secrets in
`Pathsis/SynopticWallpaper-feed` — never commit secret keys to this repo:

- `FEED_PUBLIC_BASE_URL` = `https://feed.pathos.page` (historical state URL; R2 mode reads
  manifests directly from the bucket through the S3 API and does not need public access)
- `R2_ENDPOINT` = `https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com`
- `R2_BUCKET` = `synopticwallaper-feed`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`

When `R2_BUCKET` is present, both workflows skip loading/publishing the `feed-data` branch and
upload changed files to R2 with the right `Content-Type` and `Cache-Control`. `gfs/` and `ecmwf/`
paths keep the stable app/ReplayHistory layout and use a 1-hour revalidated cache (not 7-day
immutable), so a bounds-change repack replaces them safely. Existing manifests are read back
directly from R2 (`get_object`), so unchanged layers are not repacked. Manifests use relative asset
paths, which the app resolves against the API base URL. The API Worker also enforces
`workers_dev = false` (custom domain only) and blocks internal objects such as `retention.json`.

Deploy the API Worker and token from `feed-pipeline/`:

```sh
wrangler secret put FEED_API_TOKEN -c wrangler.toml   # paste the shared testing token
wrangler deploy -c wrangler.toml
```

Close the public bucket domain (must only be done after clients have the authenticated build):

```sh
wrangler r2 bucket domain remove synopticwallaper-feed --domain feed.pathos.page --force
```

### Publishing / refreshing manually

Workflows:

- `.github/workflows/feed-models.yml` — `gfs,ecmwf,ecmwfmodel,hrrr,typhoons` (full run at `:00`,
  fast `hrrr,typhoons` at `:15/:30/:45`); all seven regions; dispatched by Worker
  `synoptic-feed-cron` (no native GitHub schedule).
- `.github/workflows/feed-radar.yml` — `radar,radarus,radareu`; all seven regions; dispatched every
  5 min by Worker `synoptic-feed-cron` (no native GitHub schedule).

Dispatch with the GitHub REST API (token available from `git credential fill`) or from the
Actions tab. Use `force=true` to repack even when the upstream version is unchanged:

```sh
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/Pathsis/SynopticWallpaper-feed/actions/workflows/feed-models.yml/dispatches \
  -d '{"ref":"main","inputs":{"layers":"gfs,ecmwf,ecmwfmodel,hrrr,typhoons","regions":"east-asia,north-america,europe,oceania,southeast-asia,mediterranean,central-asia","force":false}}'
```

Each workflow uses its own GitHub concurrency group (`synoptic-feed-${{ github.workflow }}`,
`cancel-in-progress: false`), so runs of the same workflow serialize while radar and model runs may
overlap; R2 manifest writes merge concurrent layer updates with conditional `If-Match` retries.
After a run, verify live output through the authenticated API (token from `local.properties` `feed.apiToken`):

```sh
curl -sS -H "Authorization: Bearer $FEED_API_TOKEN" https://api.synoptic.pathos.page/v1/manifest.json
curl -sS -H "Authorization: Bearer $FEED_API_TOKEN" https://api.synoptic.pathos.page/v1/regions/north-america/manifest.json
```

## What is published

| Layer | Upstream | Cadence | Published as |
| :--- | :--- | :--- | :--- |
| `gfs` | NOAA GFS 0.25° + GEFS-Aerosols PM2.5 (AWS Open Data) | 4 cycles/day (00/06/12/18Z) | `gfs/<region>/<cycle>/f{000..012}.png` (3-panel RGB PNG); legacy `gfs_latest.json` mirrors East Asia |
| `ecmwfTemp` | ECMWF Open Data 0.1° 2 m temperature | 4 runs/day | `ecmwf/<region>/<run>/step_XXX.bin.gz` (ECM1 binary, gzip) — legacy fallback |
| `ecmwfModel` | ECMWF Open Data 0.1° full surface (2t, msl, 10u, 10v, tprate) | 4 runs/day | `ecmwf/<region>/<run>/step_XXX.field.png` (3-panel RGB PNG) |
| `hrrr` | NOAA HRRR 3 km CONUS surface field | hourly (`f000..f002`) | `hrrr/<run>/f{000..002}.png` (3-panel RGB PNG, north-first) |
| `radar` (V1 only; stripped from V2) | RainViewer Doppler radar, regional slots (East Asia z4 4×3 = 2048×1536; Southeast Asia z5 4×4 (2048×2048) + z5 1×4 (512×2048) high-res slots; NA/Europe/Oceania z5) | ~10 min | `radar/<slot>/<unix-time>.png`; regional slots in `layers.radar.regions[]` |
| `radarUs` | NOAA MRMS CONUS composite reflectivity | ~4–6 min | `radar/north-america-us/<unix-time>.png` (RGBA PNG, north-first) |
| `radarEu` | DWD RADOLAN WN central-Europe composite | ~5 min | `radar/europe-dwd/<unix-time>.png` (RGBA PNG, north-first) |
| `fronts` | NOAA GFS 0.5°, 850 hPa heat, moisture and wind, 6 h rain | with each GFS cycle, `east-asia` only, 1 May to 20 July | stationary fronts as lines inside the region manifest itself, no files; found by `feed-pipeline/stationary_fronts.py`, the workflow adds the layer whenever `gfs` is asked for |
| `cooling` | NOAA GFS 0.5°, 2 m temperature | with each GFS cycle, all regions | lines of 8, 10 and 12 degrees of fall within the next 24 h (colder side to the left) and the greatest falls, inside the region manifest itself, no files; `feed-pipeline/cooling.py`, the workflow adds the layer whenever `gfs` is asked for |
| `typhoons` | CMA typhoon service (`typhoon.nmc.cn`) | 30 min when active, 3 h otherwise | `typhoons/<YYYYMMDD>/<hash>.json` (republished once per UTC day even when unchanged so the 3-day R2 lifecycle rule never expires the active manifest target) |

Nothing is re-uploaded when the upstream cycle has not changed: each run compares with the
existing manifest loaded from R2 and skips layers whose version is unchanged.
The typhoon layer also includes the UTC date in its asset path, so an unchanged payload is
re-uploaded once per day at a fresh immutable URL instead of aging out of R2.

### Image orientation / geometry invariants

- V1 includes the legacy server-stitched RainViewer `radar` layer; V2 strips it and keeps `radarUs` (NOAA MRMS) and `radarEu` (DWD). All 3-panel model PNGs (`gfs`, `ecmwfModel`, `hrrr`) and radar PNGs are **north-first** (row 0 is
  the northern edge), matching `WeatherField.decode` and `Radar` drawing in the app.
- HRRR and DWD source grids are sampled south-to-north first, then flipped before PNG encoding.
  Regression: do not remove the `[::-1, :]` row flips in `pack_feed.py`.
- Oceania west radar slot covers `latMin = -55.776573` (6 z5 tile rows). The app's
  `RegionCatalog` must match.

## Region-sharded manifests (schemaVersion 2)

The root `manifest.json` is a small index of region shards:

```json
{
  "schemaVersion": 2,
  "defaultRegion": "east-asia",
  "regions": {
    "east-asia": { "bounds": {}, "manifest": "regions/east-asia/manifest.json" },
    "north-america": { "bounds": {}, "manifest": "regions/north-america/manifest.json" },
    "europe": { "bounds": {}, "manifest": "regions/europe/manifest.json" },
    "oceania": { "bounds": {}, "manifest": "regions/oceania/manifest.json" },
    "southeast-asia": { "bounds": {}, "manifest": "regions/southeast-asia/manifest.json" },
    "mediterranean": { "bounds": {}, "manifest": "regions/mediterranean/manifest.json" },
    "central-asia": { "bounds": {}, "manifest": "regions/central-asia/manifest.json" }
  },
  "layers": { "...": "legacy East Asia mirror for old clients" }
}
```

Each region shard carries only that region's layers and assets. The Android client picks the shard
from the current city coordinates, downloads only that shard, and clears the previous region's
cached layers when moving to another data shard. South Asia reuses the East Asia shard. Shard data
bounds are: `east-asia` 45–160°E / 0–70°N; `north-america` 155°E–45°W / 5–80°N (unwrapped
-205..-45); `europe` -45..65 / 28–80°N; `oceania` 92–190°E / -55–0°N; `southeast-asia`
78–150°E / -30–38°N (covers Indonesia south of the equator); `mediterranean` -38..54 / 5–66°N
(framing 12°W–42°E / 22–46°N); `central-asia` 20–110°E / 12–74°N.

## Android client consumption notes

- Versioned API roots: `https://api.synoptic.pathos.page/v1/` (legacy feed with RainViewer radar layer; app default when enhancement ON) and `/v2/` (same feed without RainViewer radar layer/assets; app uses it when enhancement OFF).
- Root manifest URL: `https://api.synoptic.pathos.page/v1/manifest.json` (or `/v2/...`; requires `Authorization: Bearer <FEED_API_TOKEN>`).
- Client sends `If-None-Match`; 304 means no layer work. Only changed versions/frames download.
- `nextExpectedAt` hints drive cadence; stale radar (>45 min) falls back to direct RainViewer.
- Any missing layer or manifest 404 falls back to the app's direct source path.
- Client radar cache metadata (`rv_observed_v4_meta.json`) records the selected slot ID/source/bounds
  so frames are never stretched into guessed bounds. Cache files: `rv_observed_v4_frame_*.png/.time`.

## Legacy publishing mode

Without R2 secrets the workflows still squash output into a single commit force-pushed to the
`feed-data` branch. This is only a zero-config prototype fallback now that R2 is active.

The packer code lives in [`feed-pipeline/`](feed-pipeline/README.md).

### Scheduler and retention (Cloudflare)

- **Worker cron dispatcher:** `synoptic-feed-cron` (code: `feed-pipeline/worker-cron.js`; cron-trigger
  only, `workers_dev = false` so it has no public URL). Cron trigger `*/5 * * * *` UTC:
  - every 5 min: `feed-radar.yml`
  - every 15 min (`minute % 15 == 0`): `feed-models.yml`; at `:00` one combined run includes
    `gfs,ecmwf,ecmwfmodel,hrrr,typhoons`, at `:15/:30/:45` only fast `hrrr,typhoons`
  Native GitHub `schedule` triggers were removed from both workflows to avoid duplicate dispatches.
  Each workflow has its own concurrency group (`synoptic-feed-${{ github.workflow }}`), so radar and
  model runs can overlap safely via R2 conditional manifest merges while repeat runs of the same
  workflow serialize. The radar pack step has a 7-minute hard timeout (job 10 min) and
  `pack_feed.py` stops RainViewer tile stitching after a 240 s budget, keeping existing frames so
  a slow/rate-limited tile CDN cannot turn the run red; logs run unbuffered. The models pack step
  has a 10-minute hard timeout (job 15 min); fast `gfs,fronts,hrrr,typhoons` run first and upload
  immediately per region/group, then radar, then ECMWF (cached probes, bounded retries max 2
  attempts / 20 s per request) so an upstream 503 storm cannot discard already-packed layers or
  block radar for many minutes. The Worker secret binding `GITHUB_TOKEN` should be a fine-grained
  token limited to `Pathsis/SynopticWallpaper-feed` with Actions read/write (never commit the
  value). The cron Worker retries only network errors/429/5xx with a 15 s timeout and raises
  failures for monitoring. All Workers set `workers_dev = false`; only custom domains (or the
  cron trigger) are exposed.
- **R2 lifecycle rules:** per-prefix rules `expire-gfs-3d`, `expire-ecmwf-3d`, `expire-hrrr-3d`, `expire-radar-3d`, `expire-typhoons-3d` delete objects older than **3 days** only under those five asset prefixes; `pro-assets/3d/` Pro terrain assets and manifests are never expired.
  (and keeps `Default Multipart Abort Rule`). Current manifests/assets are refreshed much faster
  than 3 days, and the typhoon asset gets a new UTC-dated path every day, so this bounds storage
  without letting an unchanged manifest target expire.
- **Failure reporting:** `pack_feed.py` records layer exceptions; if all attempted layers fail the
  process exits non-zero and the workflow turns red, while partial failures still upload the
  successful layers, emit a GitHub `::warning` annotation and exit 0.
- **Audit hardening (2026-12-24):** authenticated Worker responses use `Cache-Control: private`
  with `Vary: Authorization, X-API-Key` and `X-Content-Type-Options: nosniff`; token check hashes
  both sides with SHA-256 before a fixed-length comparison; non-manifest `HEAD` uses `bucket.head`;
  `retention.json` is blocked; encoded path separators and invalid escapes are rejected. The cron
  Worker catches dispatch network errors with `AbortSignal.timeout` and raises aggregate failures;
  workflow dispatch inputs pass through env vars and validation; root manifest merges only changed
  layers; GFS/ECMWF paths stay replay-compatible and use 1-hour revalidated caching instead of
  7-day immutable; GFS records `pm25Available` so a failed GEFS PM2.5 fetch can be repaired without
  waiting for the next cycle; radar skip requires every window frame, not only the latest; partial
  HRRR frame sets are rejected; missing NMC `typhoonList` keeps the existing layer; all feed HTTP
  downloads enforce a total wall-clock deadline (slow trickle bodies cannot hold a step until its
  hard timeout); feed tests install `libeccodes0` and Node 22. Feed hardening: `pack_typhoons_layer`
  caches one NMC fetch per process, RainViewer thread sessions are closed, and `clip_west` keeps
  only contiguous line segments.

### MRMS frame window

`mrms_list_recent` aligns its four-frame window to 10-minute UTC buckets, so runs inside the same
bucket select the same timestamps. Consecutive radar runs reuse the overlapping 3 cached frames
from `existing_regions` and only download/upload the genuinely new frame.

## Publisher safety (2026-12)

- R2 mode reads the existing root/region manifests directly from S3/R2 (`get_object`), bypassing the CDN cache; only changed shards/assets are uploaded and root `manifest.json` is rewritten only when the region index/legacy East Asia mirror changes, preserving ETags/304. Concurrent radar/model workflows use separate GitHub concurrency groups and merge layer updates with R2 conditional `If-Match` retries.
- A transient state read failure aborts instead of synthesising an empty manifest; 404/NoSuchKey is treated as first initialization.
- GFS/ECMWF/GEFS fields are downloaded and decoded once per run and cropped for every requested region; GFS/ECMWF partial runs keep the previous complete layer.
- MRMS/DWD equirectangular radar rows are resampled to Mercator-y before colorizing (fixes ~120 km US / ~33 km DWD north shift); HRRR grid-relative winds are rotated to earth coordinates (asset version suffix `v3`); MRMS lists previous UTC day to avoid the 00:00–00:35 gap; ECMWF/RainViewer/typhoon partial failures keep the existing layer rather than degrading manifests.

