# SynopticWallpaper 统一气象数据打包管线

> **当前生产配置（必须保留，供后续维护者/AI 了解）**
>
> - 版本化 API 网关：`https://api.synoptic.pathos.page/v1`（旧版完整 feed，包含 RainViewer `radar` 层，增强开启时客户端使用）与 `/v2`（从 manifest 去掉 RainViewer、屏蔽其雷达资产，增强关闭时客户端使用）；Worker `synoptic-api` 通过 `FEED_BUCKET` 读取私有 R2，所有 feed 路由要求 `Authorization: Bearer <FEED_API_TOKEN>`（仅 `health`/`app/config` 公开）；Worker secret `FEED_API_TOKEN` 与应用 `local.properties` `feed.apiToken` 对应；部署见 `feed-pipeline/wrangler.toml`
> - 公开法律页面：`https://synoptic.page/privacy`、`https://synoptic.page/terms`（Cloudflare Worker `synoptic-legal`，源码 `legal-worker.js`，配置 `wrangler.legal.toml`，自定义域 `synoptic.page`；部署：`wrangler deploy -c wrangler.legal.toml`）
> - 生产 Feed API 根地址：`https://api.synoptic.pathos.page`（`/v1`、`/v2`）；`feed.pathos.page` 公共 R2 域名已关闭，不再作为客户端回退
> - Cloudflare Account ID：`<CLOUDFLARE_ACCOUNT_ID>`
> - R2 Bucket：`synopticwallaper-feed`（WNAM，私有；自定义域 `feed.pathos.page` 已移除，仅 Worker `FEED_BUCKET` 绑定访问）
> - R2 S3 Endpoint：`https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com`
> - R2 API Token 名称：`synopticwallaper-feed-upload`（Account API Token，权限仅 `对象读和写` + 绑定该 bucket）
> - 密钥只保存在 `Pathsis/SynopticWallpaper-feed` 的 GitHub Actions Secrets：`FEED_PUBLIC_BASE_URL`、`R2_ENDPOINT`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`；**不要把密钥写进仓库**
> - 当前生产模式：`R2_BUCKET` 存在 → 两个 workflow 不上传 `feed-data` 分支，直接上传 R2；manifest/资产用相对路径，客户端以 `https://api.synoptic.pathos.page/v1` 或 `/v2` 为根解析；`FeedConfig` 已去掉公共回退
> - 区域：`east-asia`、`north-america`、`europe`、`oceania`、`southeast-asia`、`mediterranean`、`central-asia`；图层：`gfs`、`fronts`、`ecmwfTemp`、`ecmwfModel`、`hrrr`、`radar`、`radarUs`、`radarEu`
> - 方向不变量：所有 3-panel 模型 PNG 与雷达 PNG 都是北在上（row 0 = 北）；HRRR/DWD 采样后需 `[::-1, :]` 翻转；大洋洲西槽位南界 `-55.776573`
> - 2026-12-24 已实测：未带 token 请求 API 返回 401；带 token 的 `/v1`、`/v2` manifest 与资产返回 200（V2 屏蔽 RainViewer 雷达）；App 1.12.109+ 仅走 API 网关
> - 授权服务（直接分发版使用）：同一 `synoptic-api` Worker 提供 `/auth/health`、`/auth/guest`、`/auth/activate`、`/auth/refresh` 与 `/afdian/health`、`/afdian/webhook`（源码 `auth-service.js`、`afdian-service.js`）；D1 数据库 `synoptic-auth` 绑定 `AUTH_DB`（表结构 `auth-schema.sql`，升级见 `auth-migrations/`）；激活码只存 SHA-256 哈希，邮箱只存 HMAC 哈希，一码一邮箱绑定设备并支持 24h 冷却自动换绑；签发 30 分钟 HS256 access JWT（`AUTH_JWT_SECRET`）与 180 天可轮换 refresh token。爱发电订单通过签名 Webhook 自动派生一单一码并私信发码，Cron `*/10 * * * *` 对账补发；未配置 `AFDIAN_USER_ID`/`AFDIAN_TOKEN` 时自动 no-op。激活码生成脚本 `auth-codes.py` 支持 `--email` 预绑定；旧共享 `FEED_API_TOKEN` 仍保留兼容 Play/旧测试包。



本目录包含一套面向 **GitHub Actions + CDN** 的统一气象数据探测与打包原型，输出与 Android 客户端 `WeatherField`、`EcmwfTemperature`、`WeatherRepository`、`TyphoonTrackRepository` 完全字节兼容的数据包与 `manifest.json`。

## 授权服务（直接分发版）

Worker `synoptic-api` 同时承载 `/auth/*`（源码 `auth-service.js`）与 `/afdian/*`（源码 `afdian-service.js`），`api-worker.js` 优先路由：

| 路由 | 说明 |
| :--- | :--- |
| `GET /auth/health` | 返回 `{ok:true, service:"synoptic-auth"}` |
| `POST /auth/trial` | `{deviceId, deviceName?}` → 每台设备一次的 3 天 Pro 试用（`activation_codes` 中 `id=trial_<设备哈希>`、`note=trial`，不能用激活码兑换）。**点击/首次请求即写入 `expires_at = now + 3 天` 并开始计时**；重复请求（含旧客户端可能传入的 `begin` 字段）不会延长，响应固定带 `trial:true, trialBegun:true` 以兼容 2.3.23–2.3.28；用完返回 403 `trial_used`；同一网络（IPv4 或 IPv6 /64）每天最多 20 台新设备，超过返回 429 `trial_limit`，只存每日变化的带密钥哈希，两天后删除 |
| `POST /auth/guest` | `{deviceId}` → 免登录免费 2D 用 guest JWT（`plan=free`，12h，不写 D1） |
| `POST /auth/activate` | `{code, email, deviceId, deviceName?, allowRebind?}` → 校验激活码哈希、预绑定邮箱哈希、有效期、一机一码自动换绑（24h 冷却），返回 `accessToken`、`refreshToken`、`accessExpiresAt`、`plan`、`licenseExpiresAt`；`allowRebind:false`（静默恢复，默认 `true` 兼容旧客户端）在设备已被淘汰/新设备撞上限时只返回 `403 device_revoked`，绝不反踢当前活跃设备。D1 找不到且配置了 `CREEM_PRODUCT_ID`/`CREEM_STORE_ID` 时按 Creem 许可证密钥处理：用密钥单独调 `api.creem.io/v1/client/licenses/{validate,activate,deactivate}`（不需要 Creem API key，产品需开启“允许应用在没有 API 密钥的情况下检查密钥”），核对商店和产品 ID；首次激活写入 `note='creem'` 的 `activation_codes` 行和 `creem_instance_id`，同设备只 validate，换设备先 deactivate 旧实例再 activate；Creem 429/5xx 返回 503 `license_unavailable`（客户端保留上次结果），邮箱对 Creem 密钥可为空 |
| `POST /auth/refresh` | `{refreshToken, deviceId}` → 轮换 refresh token 并返回新令牌；重放旧 token、设备不匹配、吊销/过期返回 401 |
| `GET /afdian/health` | 返回 `{ok:true, service:"synoptic-afdian", configured}`（不泄露密钥） |
| `POST /afdian/webhook` | 爱发电订单 Webhook：RSA-SHA256 验签（若签名缺失/不匹配则强制用 OpenAPI `query-order` 反查权威订单；控制台样例测试单仅返回 `ec:200` 不发码）→ 从订单自定义信息/留言提取买家邮箱 → 按订单号派生一单一码 → 预绑定 `email_hash` 写入 D1（14 天授权从首次激活起算）→ 调用爱发电 `send-msg` 自动私信把激活码 + 签名 APK 下载链接发给买家 |
| `GET/HEAD /download/direct?o=<order>&t=<token>` | 校验 `t = HMAC-SHA256(DOWNLOAD_SECRET‖AUTH_CODE_SECRET‖AUTH_JWT_SECRET, "download:v1:"+order)` 前 32 位十六进制；订单须存在于 `activation_codes` 且未吊销；从 R2 `DOWNLOAD_BUCKET`（`synoptic-downloads`，key `synopticwallpaper-direct.apk`）流式返回直接分发 APK。新版本发布覆盖同一 key 即可，买家旧链接继续有效 |
| `GET/HEAD /download/direct/latest.json` | App 内检查更新：要求有效 guest/Pro JWT，读取 R2 `synoptic-downloads/latest.json`（versionCode/versionName/sha256/size/notes/apkUrl/publishedAt），`no-store` |
| `GET/HEAD /download/direct/latest` | App 内下载当前 direct APK：要求有效 guest/Pro JWT，返回 `DOWNLOAD_BUCKET/synopticwallpaper-direct.apk`，App 侧校验大小与 SHA-256 后交系统安装器。与 `/download/direct`、`pro-assets/` 及其他文件一样支持断点续传（`partial-content.js`：单段 `Range`、`If-Range`，返回 206/416；下载途中文件被替换则整份重发）；manifest 始终整份返回 |
| Cron `*/10 * * * *` | `api-worker.js` 的 `scheduled` 调 `reconcileAfdianOrders`：用 `query-order` 对账漏推订单并重试失败的私信发送（未配置爱发电密钥时自动 no-op） |

- D1 绑定 `AUTH_DB` → 数据库 `synoptic-auth`，初始化：`wrangler d1 execute synoptic-auth --file=auth-schema.sql --remote`。旧数据库按顺序升级全部迁移：
  ```sh
  wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-afdian-orders.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-license-days.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-redeem-by.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20261229-trial-claims.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-creem.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-download-counts.sql --remote
  wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-download-hourly.sql --remote
  ```
  对应 `order_id`/`afdian_orders`、`license_days`、`redeem_by`、`trial_claims`、`creem_instance_id`、`download_counts`；`trial_claims` 缺失时 `POST /auth/trial` 会返回 503 `trial_limit_unavailable` 而不是绕过网络限流。
- `allowRebind` 语义：手动激活传 `allowRebind:true`（或省略），被淘汰的旧设备（同 `deviceId`）需等待 24h 冷却后才可手动重新绑定并吊销当前设备；客户端静默恢复（刷新失败后用保存的邮箱+激活码重激活）传 `allowRebind:false`，旧设备只得到 `403 device_revoked`，不会把新手机踢下线。
- 密钥（`wrangler secret put <NAME> -c wrangler.toml`）：
  - `AUTH_JWT_SECRET`：签发/校验 30 分钟 access JWT（旧 `FEED_API_TOKEN` 继续兼容 Play/旧包）
  - `AUTH_EMAIL_SECRET`：邮箱 HMAC 密钥（未设置时回退 `AUTH_JWT_SECRET`）。**切勿直接生成新随机值覆盖**：D1 里已有用户的 `email_hash` 可能仍由 `AUTH_JWT_SECRET` 派生，直接设置新值会导致老用户 `email_mismatch`；如需独立密钥，应在后台将当前的 `AUTH_JWT_SECRET` 同值复制到 `AUTH_EMAIL_SECRET` 固化后再考虑轮换方案。建议同时在 Cloudflare Security → WAF Rate Limiting 对 `/auth/*` 配置单 IP 10 秒 ≤ 10 次限流，防激活码/邮箱暴力尝试。
  - `AUTH_CODE_SECRET`：爱发电确定性发码 HMAC 密钥（未设置时回退 `AUTH_JWT_SECRET`；必须与 `AUTH_EMAIL_SECRET`/`AUTH_JWT_SECRET` 分开更稳）
  - `AFDIAN_USER_ID` / `AFDIAN_TOKEN`：爱发电开发者后台 `https://afdian.com/dashboard/dev` 的创作者 user_id 与 API Token（只参与 OpenAPI 签名，不写入日志）；2026-12-28 已配置，`/afdian/health` 为 `configured:true`，在创作者认证完成前 Webhook URL 保存会被平台拦截，但每 10 分钟 cron 会主动 `query-order` 自动发码
- 邮箱/激活码：D1 只保存邮箱 `HMAC-SHA256("synoptic-email:"+email)` 与激活码 `SHA-256`，明文邮箱只用于当次派生/发私信，不落库；`afdian_orders` 记录处理状态（`fulfilled` / `send_failed` / `needs_review`）。订单里找不到可用邮箱时照样发码：该码不预绑定邮箱，由首次激活时填写的邮箱绑定（`error=email_missing_bound_on_activation`）；`needs_review` 只剩同一订单激活码冲突，需人工处理。
- 付费素材按对象键保护：`pro-assets/` 下的内容无论从哪个地址（`/v1`、`/v2`、`/free`、`/pro`）请求，都只给 `plan=pro` 的 JWT。
- 爱发电商品配置：售卖商品（`product_type=1`，最低 ¥1）；开启“自定义信息收集”加必填“邮箱”字段，并提示买家下单时在留言/自定义信息填激活邮箱；**不要启用自动随机回复**。Webhook URL 配到 `https://api.synoptic.page/afdian/webhook`。
- 授权期限：爱发电订单**激活后长期有效（永久）**：发码时 `expires_at=NULL`、`license_days=NULL`，只写 `redeem_by = now + AFDIAN_REDEEM_DAYS（默认 14 天）`；未在发码起 14 天内首次激活的码返回 `invalid_code`，已激活的同一邮箱+码之后仍可换绑/重新激活。手动 `auth-codes.py --days N` 仍是发码起算的定期授权，`--license-days 14` 为可选的激活起算模式。
- 可选环境变量：`AFDIAN_REDEEM_DAYS`（默认 `14`，首次激活期限；`0` 表示不限期）、`AFDIAN_ALLOWED_SKU_IDS` / `AFDIAN_ALLOWED_PLAN_IDS`（逗号分隔，在 `wrangler.toml` 的 `[vars]` 中；订单的商品编号或型号编号对上任意一个即发码，其他商品的订单只记日志。新增商品或型号要先加进来再上架）、`AFDIAN_RECONCILE_PAGES`（默认 2）、`AFDIAN_RECONCILE_LIMIT`（默认 20）、`DOWNLOAD_BASE_URL`（默认 `https://api.synoptic.pathos.page`）、`DOWNLOAD_SECRET`（未设置时回退 `AUTH_CODE_SECRET`/`AUTH_JWT_SECRET`，设置了请保持稳定，否则旧下载链接失效）。
- Creem 英文购买：`[vars]` 的 `CREEM_PRODUCT_ID = "prod_6LaWZdE95a6QS5sqElfV9f"`、`CREEM_STORE_ID = "sto_7aZcqGIUJfHhjKZu3Cdhim"`（公开标识，不是密钥）；`CREEM_API_BASE` 可选，默认 `https://api.creem.io`。产品若改为测试模式测试，需同时换这两个值并把 `CREEM_API_BASE` 设为 `https://test-api.creem.io`。许可证密钥只以 SHA-256 作为 `code_hash` 保存，D1 不存明文密钥。
- 公开下载聚合计数与统计工具：`site-downloads.js` 只在每次初始 GET（不带 Range 或 `Range: bytes=0-`，不含 HEAD、续传分片）时向 D1 `download_counts(hour, platform, version, count)` 加 1，按 UTC 小时聚合，只存小时、平台（`android`、`mac`、`windows`、`linux`，即 `/download/` 后面那一段）、版本号与次数，不存 IP、UA、Cookie 或逐条请求记录；`wrangler.legal.toml` 为 `synoptic-legal` 绑定 `AUTH_DB`。`python3 stats.py`（也可 `~/.local/bin/synoptic-stats`）用 `wrangler d1 execute ... --remote --json` 输出下载/试用/购买发码/激活/设备绑定/活跃记录与汇总；`--recent N` 控制最近记录条数，`--json` 可机读，`--offline` 跳过官网版本查询。只显示聚合数字和 `device_hash` 派生的匿名短设备码（`D-XXXXXXXX`，同一设备在试用/购买/绑定时一致），不输出邮箱、激活码、完整设备哈希、IP 或个人记录。
- 只读统计 API（独立安卓统计应用 `SynopticStats/` 使用）：`stats-service.js` 挂在 `synoptic-api` 的 `GET/HEAD /admin/stats`，`api-worker.js` 在鉴权前先按网络走 `ADMIN_LIMIT`（20 次/分钟，`wrangler.toml`）。未配置 `STATS_API_TOKEN` 或长度 < 32 时返回 404；只接受 `Authorization: Bearer`（不支持 query 传 token），常量时间比对。参数 `recent`（1..200，默认 50）、`offset`、`download_hours`（1..168，默认 72）；响应与 `stats.py --json` 同构。设备的平台看它试用、激活时报的名字：`Mac`、`Windows`、`Linux` 各算各的，其余有名字的是安卓。SQL 不选 `email_hash`/`code_hash`/`out_trade_no`/`user_id`/`creem_instance_id`/`token_hash`，`note` 与 `code_id` 仅在 Worker 内存中映射后丢弃，`device_hash` 只派生匿名短码 `D-XXXXXXXX` 返回。token 生成后保存到 `~/.config/synoptic/stats-token`（0600），用 `wrangler secret put STATS_API_TOKEN -c wrangler.toml` 写入，再 `wrangler deploy -c wrangler.toml`。
- 直接分发 APK 托管与上传（新版本覆盖同一 key）：
  ```sh
  wrangler r2 bucket create synoptic-downloads   # 仅首次
  wrangler r2 object put synoptic-downloads/synopticwallpaper-direct.apk \
    --file=../SynopticWallpaper/app/build/outputs/apk/direct/release/app-direct-release.apk \
    --content-type=application/vnd.android.package-archive --remote
  ```
  该 bucket 独立于 `synopticwallaper-feed`，不受 3 天 R2 生命周期清理影响；`wrangler.toml` 绑定 `DOWNLOAD_BUCKET`。
- 发布新版本并同步 App 内更新清单（一次上传 APK + latest.json）：
  ```sh
  python3 publish-direct-apk.py --apk ../SynopticWallpaper/app/build/outputs/apk/direct/release/app-direct-release.apk \
    --version-code 303 --version-name 2.3.0 --notes "更新说明"
  ```
  Direct App 2.3.0+ 侧边栏「检查更新」→ 下载 → 校验 SHA-256 → 系统安装器；首次安装需允许“安装未知来源应用”。
- 手动/预绑定发码（SQL 到 stdout，明文 CSV 勿提交；含 `--email` 时需本机环境变量 `AUTH_EMAIL_SECRET` 或 `AUTH_JWT_SECRET`，并生成对应 `email_hash`）：
  ```sh
  python3 auth-codes.py --count 10 --days 365 --max-devices 1 --note "launch" --csv launch-codes.csv > launch-codes.sql
  AUTH_EMAIL_SECRET=... python3 auth-codes.py --email buyer@example.com --days 365 --note "afdian-order" --csv one.csv > one.sql
  wrangler d1 execute synoptic-auth --file=launch-codes.sql --remote
  ```
- 吊销/退款：`UPDATE activation_codes SET revoked_at = <ms> WHERE order_id = '<out_trade_no>'`（或 `WHERE id = '...'`）并 `UPDATE devices SET revoked_at = <ms> WHERE code_id = '...'`；已签发 access JWT 最多 30 分钟后失效，refresh 立刻失败。

## 两种发布模式（自动切换）

### 模式 A：零配置原型模式（默认开箱即用，无需任何 Secrets）
未配置 R2 Secrets 时，两个 GitHub Actions 工作流会自动将最新产物压缩成单提交（不会膨胀仓库历史），推送到 `feed-data` 分支，并自动清理过期周期文件。

工作流首次运行完成后，在 Android 应用 **设置 → 数据 → 自定义气象源地址** 中填入 `feed-data` 分支对应的 jsDelivr CDN 或 GitHub Raw 根地址即可立即联调。

### 模式 B：Cloudflare R2 商业化模式（配置 Secrets 后自动切换）
在仓库 **Settings → Secrets and variables → Actions** 中添加以下 5 个 Secrets 后，工作流会自动停止推送 `feed-data` 分支，改为直接上传到 R2（`radar/`、`typhoons/` 等版本化资产带 `immutable` 缓存头；`gfs/` 与 `ecmwf/` 保持 App/ReplayHistory 兼容路径并使用 1 小时可重新验证缓存；`manifest.json` 缓存 60 秒；API Worker 会加上 `private`、`Vary` 与 `nosniff`）：

- `FEED_PUBLIC_BASE_URL`：你的 CDN 公网根地址
- `R2_ENDPOINT`：Cloudflare R2 S3 API 地址
- `R2_BUCKET`：存储桶名称
- `R2_ACCESS_KEY_ID`：R2 API Token 的 Access Key ID
- `R2_SECRET_ACCESS_KEY`：R2 API Token 的 Secret Access Key

## 工作机制（无新数据不打包）

| 图层 | 上游源 | 更新节奏 | 探测与打包逻辑 |
| :--- | :--- | :--- | :--- |
| `gfs` | NOAA GFS 0.25° + GEFS PM2.5（AWS S3） | 每日 4 次（`00Z/06Z/12Z/18Z` 后 3.5–5h） | 按 7 个区域分片裁剪并写入 `gfs/<region>/<cycle>/`（记录 `pm25Available`，PM2.5 缺失可在同一周期补齐）；先 `HEAD` 探测 `.idx`，有新起报时打包 `f000..f012` 3-Panel RGB PNG；`gfs_latest.json` 保留为东亚旧客户端兼容 |
| `ecmwfTemp` | ECMWF Open Data 0.1° `2t` | 每日 4 次（滞后 6–8h） | 按区域裁剪并写入 `ecmwf/<region>/<run>/`，仅 Range 拉取 `2t` 打包为 `ECM1`（文件头写入该区域 bounds） |
| `radar` | RainViewer 多普勒雷达（按区域多槽位：东亚 z4 4×3 瓦片 2048×1536；东南亚 z5 高清槽位：西槽 4×4 瓦片 2048×2048、东槽 1×4 瓦片 512×2048；北美/欧洲/大洋洲 z5） | 约每 10 分钟 | 对比 `past[-1].time`，拼接新增帧；`layers.radar.regions[]` 含 `id/source/bounds/frames/nextExpectedAt` |
| `radarUs` | NOAA MRMS CONUS 组合反射率 | 约 4–6 分钟 | `radar/north-america-us/<ts>.png`，北在上 RGBA PNG |
| `radarEu` | DWD RADOLAN WN 中欧雷达 | 约 5 分钟 | `radar/europe-dwd/<ts>.png`，北在上 RGBA PNG（`pack_dwd_rv_frame_png` 末尾翻转） |
| `ecmwfModel` | ECMWF Open Data 0.1° 全要素（2t/msl/10u/10v/tprate） | 每日 4 次 | `ecmwf/<region>/<run>/step_XXX.field.png` 3-panel PNG |
| `hrrr` | NOAA HRRR 3 km CONUS 全要素 | 每小时 | `hrrr/<run>/f{000..002}.png`，采样南→北后翻转输出北在上 |
| `fronts` | NOAA GFS 0.5°，850 hPa 温湿风 + 6 小时降水 | 随 GFS 周期，仅 `east-asia`、5 月 1 日至 7 月 20 日 | 对比 GFS 周期；静止锋折线直接写在区域清单里，没有单独文件；出季后清空一次。识别方法与验证见 `stationary_fronts.py` |
| `cooling` | NOAA GFS 0.5°，2 m 气温 | 随 GFS 周期，所有区域 | 对比 GFS 周期；未来 24 小时同一时刻降温 8/10/12 °C 的等值线（更冷一侧在左）与最大降温点，直接写在区域清单里，没有单独文件；算法见 `cooling.py` |

## 客户端如何配合（UnifiedFeedClient）

- 每次同步先请求 `manifest.json`，带 `If-None-Match`；CDN 返回 304 就不用再下载清单。
- 每个图层把清单里的版本/帧名（如 GFS 的 `version#file`）与本地记录比对，未变化不下载数据文件；雷达帧按观测时间复用已缓存的帧，只下载新到的帧。
- 清单的 `nextExpectedAt` 会写入本地（`feed_gfs_next_ms` / `feed_ecmwf_next_ms` / `feed_radar_next_ms`），后台同步据此判断该图层是否该再检查，而不是等固定的冷却时间。
- 若 `manifest.json` 返回 404/403（未部署），或清单里没有某个图层，该图层自动回退到原有的直连抓取（或旧的 `gfs_latest.json` 自定义源）。


## 区域分片

根 `manifest.json` 仅索引 `regions/<region>/manifest.json`；各区域分片只包含本区域图层元数据与资产。当前支持 `east-asia`、`north-america`、`europe`、`oceania`、`southeast-asia`、`mediterranean`、`central-asia` 七个分片，可通过 `--regions east-asia,north-america,europe,oceania,southeast-asia,mediterranean,central-asia` 选择打包区域。南亚是客户端取景子区，复用 `east-asia` 分片。各分片数据范围：`east-asia` 45–160°E / 0–70°N；`north-america` 155°E–45°W / 5–80°N（展开为 -205..-45）；`europe` -45..65 / 28–80°N；`oceania` 92–190°E / -55–0°N；`southeast-asia` 78–150°E / -30–38°N（覆盖赤道以南的印度尼西亚等岛屿）；`mediterranean` -38..54 / 5–66°N（取景范围 12°W–42°E / 22–46°N）；`central-asia` 20–110°E / 12–74°N。

### Scheduler and retention (Cloudflare)

- **Worker cron dispatcher:** `synoptic-feed-cron` (code: `feed-pipeline/worker-cron.js`; cron-trigger
  only, `workers_dev = false` so it has no public URL). Cron trigger `*/5 * * * *` UTC:
  - every 5 min: `feed-radar.yml`
  - every 15 min (`minute % 15 == 0`): `feed-models.yml`; at `:00` one combined run includes
    `gfs,ecmwf,ecmwfmodel,hrrr`, at `:15/:30/:45` only fast `hrrr`
  Native GitHub `schedule` triggers were removed from both workflows to avoid duplicate dispatches.
  Each workflow uses its own concurrency group (`synoptic-feed-${{ github.workflow }}`); radar and
  model runs can overlap and merge layer updates via R2 conditional `If-Match`, while repeat runs
  of the same workflow serialize. The radar pack step has a 7-minute hard timeout (job 10 min) and
  `pack_feed.py` stops RainViewer tile stitching after a 240 s budget, keeping existing frames so
  a slow/rate-limited tile CDN cannot turn the run red; logs run unbuffered. The models pack step
  has a 10-minute hard timeout (job 15 min); fast layers (`gfs,fronts,hrrr`) run first and
  upload immediately per region/group, followed by radar, then ECMWF (cached probes, bounded
  retries max 2 attempts / 20 s per request) so an upstream 503 storm cannot discard already-packed
  layers or block radar for many minutes. `gfs/`/`ecmwf/` currently use stable replay-compatible
  paths with 1-hour revalidated caching (not 7-day immutable). Workers set `workers_dev = false`;
  the cron Worker retries only network/429/5xx errors with a 15 s timeout and throws on failure.
  The Worker secret binding `GITHUB_TOKEN` should be a fine-grained token limited to
  `Pathsis/SynopticWallpaper-feed` with Actions read/write (never commit the value).
- **R2 lifecycle rules:** per-prefix rules `expire-gfs-3d`, `expire-ecmwf-3d`, `expire-hrrr-3d`, `expire-radar-3d`, `expire-typhoons-3d` delete objects older than **3 days** only under those five asset prefixes; `pro-assets/3d/` Pro terrain assets and manifests are never expired.
  (and keeps `Default Multipart Abort Rule`). Current manifests/assets are refreshed much faster
  than 3 days, and the typhoon asset rotates to a new UTC-dated path daily, so this bounds storage
  while preserving cached-manifest grace periods.
- **Failure reporting:** `pack_feed.py` records layer exceptions; only when all attempted layers
  fail does `main()` exit non-zero and turn the workflow red. Partial failures still upload the
  successful layers, emit a GitHub `::warning` annotation and exit 0.
- **Worker hardening:** `api-worker.js` hashes both tokens with SHA-256 before a fixed-length
  compare, blocks `retention.json`, rejects encoded `/`/`\` and bad escapes, serves non-manifest
  `HEAD` with `bucket.head`, adds `nosniff`, and rejects `/v3/`, `405` and `..`. `legal-worker.js`
  adds CSP and `X-Frame-Options: DENY`; all Wrangler configs disable `workers_dev`.
- **Feed hardening:** `gfs` records `pm25Available` and repacks the same cycle once GEFS PM2.5
  returns; `ecmwfTemp`/`ecmwfModel` share the `2t` download cache; radar skip checks every recent
  frame; `fetch_ecmwf_with_fallback` keeps the largest `Retry-After`; `clip_west` splits contiguous
  segments; RainViewer thread sessions close; MRMS listing follows `IsTruncated` (bounded pages);
  Feed docs list current shard bounds and 10-minute models
  pack timeout.

## The whole Earth, for the new app

Since 2026-12-31 this server is that of Synoptic Planet: the clock starts only its two jobs, buyers get its packages (`/download/planet` and `/download/mac?o=…&t=…`; the former `/download/direct?o=…` gives the new
package too), and the pages of synoptic.page are written by `make-legal.py` from the texts of the app. The former app's jobs `feed-radar.yml` and `feed-models.yml` can still be started by hand, and `/v1`, `/v2` still
answer, with weather that is no longer renewed. To publish: `publish-direct-apk.py --product planet …`, and for Macs `wrangler r2 object put synoptic-downloads/planet/synoptic-planet.dmg --file=… --remote`.

`feed-planet.yml` packs the weather of the whole Earth in one piece, without regions: `planet/manifest.json`, `planet/1/<hour>-<e|g><run>.syn` (e: ECMWF, g: NOAA GFS), and the
airports' reports. Dispatched by `synoptic-feed-cron` five minutes past every quarter. The program `planet-pack` is built elsewhere and lies in the private store under
`tools/`; its checksum is pinned in the workflow. An R2 rule (`expire-planet-1-3d`) deletes `planet/1/` after three days; `planet/pro/` must never have one. The API serves these objects at `/planet/...` to any valid token; `planet/pro/...` to Pro tokens only; `tools/...` to nobody.

`feed-planet-radar.yml` (every ten minutes, `planet_radar.py`) puts one radar picture of the whole Earth together, 0.05 degrees a cell: `planet/1/radar-open-<time>.syn` from NOAA MRMS and DWD,
`planet/1/radar-all-<time>.syn` with RainViewer beneath them, both named in `planet/radar.json`. Apps from 1.0.44 on take the third, "sky": the first with the rain NOAA makes of the satellites (Enterprise Rain Rate, bucket `noaa-enterprise-rainrate-pds`, some 30 minutes old) where no radar looks; called `radar-open-<a second later>.syn`, for the gateway lets no other name through. RainViewer's one colour scale is turned back into strengths by `rainviewer_colors.csv` (its
published table); if more than 1 % of the pixels are of other colours its picture is left out. To take RainViewer out, drop the "all" picture.
`planet/manifest.json` also names the fine dust (`dust`, NOAA GEFS-Aerosols, a byte a quarter degree).

The same job writes `planet/typhoons.json` every half an hour (`planet_typhoons.py`): the storms under way from the public telegrams of the Japan Meteorological Agency (気象庁防災情報XML; trade allowed, its name given, forecasts unaltered), asked for once for all users; the apps never ask there themselves. A telegram has one place only, so the track is put together from those of the last days and the list of before. Until 2027-01-01 they came from the National Meteorological Center of China, whose site forbids use without its leave: nothing of it may come back.

The same job writes `planet/lines.json` once for every run of the GFS (`planet_lines.py`): lines of cooling for the whole Earth and, 1 May to 20 July, the stationary front of East Asia.

And once an hour the temperature over the USA every 3 km (`planet_hrrr.py`, NOAA HRRR): `planet/fine.json`, `planet/1/fine-<hour>-<run>.syn`.
