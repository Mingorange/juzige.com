# 选题雷达（Private Topic Radar）Worker 部署与运维手册

> **当前状态**：本 PR 仅包含源码、测试与配置模板，**未部署、未修改 DNS、未创建 Cloudflare KV、未触碰现有 `juzige-email` / `juzige-sync` Worker**。

## 架构概览

- **静态前端**：`radar/index.html`（部署在 `https://juzige.com/radar/`），纯单文件 HTML/CSS/Vanilla JS，零构建工具、零框架、零埋点（不挂 Umami），`<meta name="robots" content="noindex,nofollow">`，严格 CSP（`script-src` 使用 SHA-256 hash，无 `unsafe-inline`）。源码不包含任何榜单数据、访问码、哈希或 Token。
- **独立 Worker API**：`radar/worker/src/worker.mjs`，零依赖纯 ES Module，兼容 Cloudflare Workers runtime 与本地 Node 22 测试。
- **数据存储**：独立 Cloudflare KV Namespace（绑定名 `RADAR_KV`），存储每日快照、同步元信息、选题书签与登录限流计数。

---

## 采集规则、去重与热度分公式

### 1. 元数据采集与白名单
- 数据源：`https://aiznb.com/top-articles/data.json` 与 `https://aiznb.com/top-articles/keywords.json`。
- 请求头：诚实 UA `JuzigeRadarBot/1.0 (+https://juzige.com/radar/; daily metadata snapshot)`，并携带 `If-None-Match` 与 `If-Modified-Since`。
- 严格白名单字段：`channel`, `publishTime`, `title`, `originTitle`, `category`, `reads`, `likes`, `shares`, `author`, `statTime`, `url`。**绝不抓取文章正文**，所有未列字段直接丢弃；`url` 仅接受合法 `http://` 或 `https://`。
- **304 行为**：上游返回 `304 Not Modified` 时，不重写当天 `snapshot:YYYY-MM-DD`，仅更新 `meta:sync.lastCheckedAt` 与状态。
- **失败保底**：上游超时、非 200 或 JSON 校验失败时，保留 KV 中上一份有效快照不覆盖，并将错误信息记录到 `meta:sync.lastError`。

### 2. URL 去重规则（针对源数据重复 URL）
以规范化后的 `url` 为唯一键；当同一 `url` 出现多条记录时，按以下确定性优先级择优保留一条（见 `src/ingest.mjs` 的 `shouldReplaceDuplicate`）：
1. **`statTime` 更新者优先**（例如 `2026-11-19` 优于 `2026-11-06`）；
2. **白名单非空字段更完整者优先**；
3. **原始互动总和（`reads + likes + shares`）更高者优先**；
4. 若以上完全一致，后者覆盖前者。

### 3. 热度分公式（完全复刻源页面脚本）
单位与源页面一致：`reads` = 阅读(万)、`likes` = 点赞(万)、`shares` = 转发(万)。详见 `src/score.mjs`：

```js
MIN_TIMESTAMP = Date.parse("2010/01/01")

calcTimeDiff(publishTime, nowMs):
  diff = nowMs - (Date.parse(publishTime) || 0)
  pi   = 1 - (diff / (nowMs - MIN_TIMESTAMP)) ** 2
  return pi <= 0.1 ? 0.1 : pi * pi

defaultScore(a): // 公众号、博客等默认渠道
  res = Math.round((reads + likes * 3 + shares * 5) * 100) / 500
  return res < 0.1 ? 0.1 : res * calcTimeDiff(publishTime)

xScore(a):       // X 渠道
  read = reads > 10000 ? 10000 : reads
  res  = Math.round((Math.sqrt(read / 2) / 2 + likes + shares * 4) * 100) / 500
  return res < 0.1 ? 0.1 : res * calcTimeDiff(publishTime)
```

---

## Secrets 与环境变量清单

> 所有敏感值均通过 `wrangler secret put` 写入 Cloudflare，**禁止写入 `wrangler.toml` 或提交到 Git**。

| 名称 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `ACCESS_CODE_SALT` | Secret | 是 | 随机 16 字节（32 位 hex）盐值，由 `scripts/hash-code.mjs` 生成 |
| `ACCESS_CODE_HASH` | Secret | 是 | 64 位 hex 的 PBKDF2-SHA256 摘要（迭代次数 >= 100,000） |
| `TOKEN_SECRET` | Secret | 是 | 随机 32 字节（64 位 hex）HMAC-SHA256 签名密钥 |
| `PBKDF2_ITERATIONS` | Var | 建议 | 默认 `120000`（代码强制下限 `100000`） |
| `TOKEN_VERSION` | Var/Secret | 是 | Token 版本号，默认 `"1"`；递增即可立即全量吊销已签发 Token |
| `TOKEN_TTL_SECONDS` | Var | 否 | 短期 Token 有效期，默认 `604800`（7 天） |
| `WORKER_ORIGIN` | Var | 建议 | Worker 自身对外域名占位（默认 `https://juzige-radar.<account>.workers.dev`），部署时与前端 `meta` / CSP 同步替换 |
| `ALLOWED_ORIGIN` | Var | 是 | 严格 CORS 白名单，默认 `https://juzige.com`（代码禁止 `*`） |
| `RATE_LIMIT_MAX_ATTEMPTS` | Var | 否 | 登录失败限流阈值，默认 `5` 次 |
| `RATE_LIMIT_WINDOW_SECONDS` | Var | 否 | 登录限流窗口，默认 `900` 秒（15 分钟） |
| `RADAR_KV` | KV Binding | 是 | 独立 KV Namespace，切勿复用现有 Worker 的 KV |

---

## 部署步骤（待老板审批并手工授权后执行）

### 1. 创建独立 KV Namespace
```bash
cd radar/worker
wrangler kv namespace create RADAR_KV
wrangler kv namespace create RADAR_KV --preview
```

### 2. 复制并填写本地 `wrangler.toml`（勿提交真实 ID）
```bash
cp wrangler.toml.example wrangler.toml
# 将上一步返回的 id / preview_id 填入 wrangler.toml（保持 wrangler.toml 不入库）
```

### 3. 本地生成访问码哈希与签名密钥
```bash
node scripts/hash-code.mjs '<设定你的高强度访问码>' 120000
```
将输出依次写入 Cloudflare Secrets：
```bash
wrangler secret put ACCESS_CODE_SALT
wrangler secret put ACCESS_CODE_HASH
wrangler secret put TOKEN_SECRET
```

### 4. 部署 Worker 并替换前端 API 占位域名（默认不动 DNS）
```bash
wrangler deploy
```
1. 默认通过 `workers_dev = true` 部署，**不需要修改或新增任何 DNS 记录**。部署成功后，Wrangler 会输出实际的 `https://juzige-radar.<你的账号子域>.workers.dev` 地址。
2. **部署后必须替换两处占位域名**（否则前端检测到 `<account>` 占位会温和提示「尚未配置 API 地址」并阻止无效请求）：
   - 更新 `radar/index.html` 中的 `<meta name="radar-api-base" content="https://juzige-radar.<account>.workers.dev">` 为实际 `workers.dev` 域名；
   - 同步更新 `radar/index.html` 中 CSP 的 `connect-src 'self' https://juzige-radar.<account>.workers.dev` 为同一个精确域名（严禁使用通配符 `*` 或 `*.workers.dev`）；
   - 如同步改了 `<script>` 或 `<style>`，需重新计算对应 SHA-256 哈希；若只改 `<meta>` 标签，`<script>`/`<style>` 哈希不变。
3. **可选自定义子域（需单独批准）**：如果未来老板明确同意新增 DNS 记录（例如 `radar-api.juzige.com`），再将 `wrangler.toml` 改为 Custom Domain / Route，并把 `radar/index.html` 中的 `radar-api-base` 与 CSP `connect-src` 同步替换为 `https://radar-api.juzige.com`。

### 5. 首次触发同步
部署并替换前端域名后：
- Cron 默认每天 `0 23 * * *`（北京时间次日 07:00）自动执行一次 `scheduled`。
- 也可在 `https://juzige.com/radar/` 登录后点击右上角「刷新」手动触发首次快照同步。

---

## 换码、立即吊销与回退方案

### 更换访问码并立即踢出全部旧会话
1. 本地重新生成新的盐和哈希：
   ```bash
   node scripts/hash-code.mjs '<新访问码>' 120000
   ```
2. 更新 `ACCESS_CODE_SALT` 与 `ACCESS_CODE_HASH`：
   ```bash
   wrangler secret put ACCESS_CODE_SALT
   wrangler secret put ACCESS_CODE_HASH
   ```
3. **立即吊销所有已签发 Token**：将 `TOKEN_VERSION` 从 `"1"` 递增为 `"2"`（可通过 `wrangler.toml` `[vars]` 重新部署，或 `wrangler secret put TOKEN_VERSION`），所有携带旧 `ver: "1"` 的 Token 会在下一次请求立刻收到 `401 (revoked_version)`。
4. 如怀疑 `TOKEN_SECRET` 泄露，同时执行 `wrangler secret put TOKEN_SECRET` 轮换签名密钥。

### 紧急回退 / 下线
- **快速止血**：在 Cloudflare Dashboard 暂停或删除 `juzige-radar` 的 `workers.dev` 路由与 Cron Trigger（不影响 `juzige-email` / `juzige-sync` 与主站）。
- **版本回退**：执行 `wrangler rollback` 回退到上一个已验证的 Worker 版本；KV 中历史快照 `snapshot:YYYY-MM-DD` 不会因代码回退而丢失。
- **前端下线**：在 Git 仓库回退本 PR（移除 `radar/` 目录）即可，零侵入主站其余页面。

---

## 本地测试与预览

### 运行单元测试（Node 22+，零依赖）
```bash
node --test radar/worker/test/worker.test.mjs
```

### 启动本地模拟预览（不触碰 Cloudflare，使用内存 Mock KV 与临时随机访问码）
```bash
node radar/worker/scripts/local-preview.mjs --port 8788
```
终端会打印 `PREVIEW_URL` 与一次性 `PREVIEW_CODE`，打开浏览器访问即可完整体验门禁、榜单、异动、选题库与原创起稿卡。
