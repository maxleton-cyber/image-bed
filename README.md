# image-bed

个人图床仓库。图片存在 `image/`，站点在 `docs/`，对外域名 `https://img.maxleton.top`。

## 架构

- **Cloudflare Worker**（[`worker.js`](worker.js)）绑定 `img.maxleton.top`
  - 图片路径（如 `/26/8/foo.jpg`）→ GitHub raw `image/...`
  - `/` 与站点资源 → GitHub raw `docs/...`
  - `/api/*` → 后台登录与上传
- **GitHub Pages** 从 `docs/` 发布，备用入口：`https://maxleton-cyber.github.io/image-bed/`
  - **不要**把 `img.maxleton.top` 设为 Pages 自定义域名（会抢 Worker 流量，弄坏图片直链）

## 图库

- 地址：`https://img.maxleton.top/`
- 后台上传：`https://img.maxleton.top/admin/`
  - 登录方式：**后台密码** 或 **谷歌验证器（TOTP）**，二选一
  - 上传时可自定义文件名

## Worker Secrets（必配）

在 Cloudflare Worker → Settings → Variables and Secrets 中添加：

| Secret | 说明 |
|--------|------|
| `SESSION_SECRET` | 随机长字符串，用于签发登录会话 |
| `GITHUB_TOKEN` | GitHub PAT，需对本仓库有 `contents:write` |
| `ADMIN_PASSWORD` | 后台密码（可选，与 TOTP 至少配一个） |
| `TOTP_SECRET` | Base32 密钥（可选，与密码至少配一个） |

生成 TOTP Base32 密钥示例（本机 Node）：

```bash
node -e "const a='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';const b=require('crypto').randomBytes(20);let bits='';for(const x of b)bits+=x.toString(2).padStart(8,'0');let o='';for(let i=0;i+5<=bits.length;i+=5)o+=a[parseInt(bits.slice(i,i+5),2)];console.log(o);"
```

把输出写入 Worker Secret `TOTP_SECRET`。

登录后台后，可在「绑定谷歌验证器」里获取 `otpauth://` 链接，用 Google Authenticator / 微软 Authenticator 添加。

部署时把仓库中的 [`worker.js`](worker.js) 全文更新到 Cloudflare Worker 并 Deploy。

## 本地刷新图库清单

```bash
node scripts/generate-manifest.mjs
```

推送到 `main` 且变更了 `image/**`（含后台上传提交）时，Actions 会自动重写并提交 `docs/images.json`。

## 删除图片后立刻 404（只清对应 URL）

删除 `image/` 下图片并推送到 `main` 后，工作流会调用 Worker 的 `/api/internal/purge`，在 **Workers Cache API** 里删除对应 URL（必要时再打 Zone Purge），**不会清全站**。

### 必配

1. 用 Python 生成一个随机串作为 `PURGE_SECRET`（Worker 与 GitHub Actions **同名同值**）：

```bat
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

2. **Cloudflare Worker → Secrets** 增加：`PURGE_SECRET`  
   可选（建议）：`CLOUDFLARE_ZONE_ID`、`CLOUDFLARE_API_TOKEN`（Zone → Cache Purge → Purge）
3. **GitHub 仓库 → Settings → Secrets and variables → Actions** 增加：`PURGE_SECRET`（同上）
4. 部署最新 [`worker.js`](worker.js)

### 重要：曾用「一年长缓存」留下的毒化链接

若响应头有 `CF-Cache-Status: HIT` 且 `Age` 很大，说明 **CDN 在 Worker 之前就返回了旧响应**，请求进不了 Worker，所以 purge 接口也会像「没效果」。

处理：

1. 部署**不再长缓存图片**的最新 `worker.js`（图片 `Cache-Control: no-store`，每次回源 GitHub）
2. **做一次** Cloudflare → Caching → **Purge Everything**（仅这一次，用来清掉历史上缓存一年的旧链接）
3. 无痕窗口再访问已删链接，应 404

之后删图会立刻 404（每次都进 Worker 查 GitHub），不必再依赖 Purge Everything。

## GitHub Pages

推送 `docs/**` 到 `main` 后，Actions 工作流 [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) 会部署站点。

首次需在仓库设置一次：

1. **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**（不要选自定义域名 `img.maxleton.top`）
2. 推送后到 **Actions** 查看 `Deploy GitHub Pages` 是否成功
3. 备用地址：`https://maxleton-cyber.github.io/image-bed/`

## Cloudflare Worker 设置

> 相对你最初「只代理图片」的脚本，仓库里的 [`worker.js`](worker.js) **已经大改**：除图片代理外，还会托管 `docs/` 站点，并提供 `/api` 登录与上传。

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → 你的 Worker（绑定 `img.maxleton.top` 的那个）
2. **Edit code**（或 Quick Edit）：清空后，把本仓库 [`worker.js`](worker.js) **全文粘贴进去** → **Deploy**
3. **Settings → Variables and Secrets → Add**，添加（Encrypt）：

| 名称 | 含义 |
|------|------|
| `SESSION_SECRET` | 随便一长串随机字符 |
| `GITHUB_TOKEN` | GitHub PAT，对本仓库有 `contents:write` |
| `ADMIN_PASSWORD` | 后台密码（与 TOTP 至少配一个） |
| `TOTP_SECRET` | Base32 TOTP 密钥（可选） |

4. 确认该 Worker 的 **Triggers / Custom Domains** 仍是 `img.maxleton.top`（DNS 走 Cloudflare 代理）
5. 验证：
   - `https://img.maxleton.top/` 图库
   - `https://img.maxleton.top/admin/` 需登录后上传
   - 旧图片直链仍可用

### 生成 GitHub Token

GitHub → **Settings → Developer settings → Personal access tokens**，新建 token（classic 可用 `repo`；fine-grained 则对本仓库勾选 Contents: Read and write），写入 Worker Secret `GITHUB_TOKEN`。
