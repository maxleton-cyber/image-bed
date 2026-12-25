/**
 * Cloudflare Worker for img.maxleton.top
 *
 * Routing:
 * - /api/*                         → auth + upload (requires env secrets)
 * - image paths (*.jpg/png/...)    → GitHub raw /image/...
 * - everything else                → GitHub raw /docs/...
 *
 * Required Worker secrets:
 * - ADMIN_PASSWORD   (optional if TOTP_SECRET set)
 * - TOTP_SECRET      (optional if ADMIN_PASSWORD set; base32)
 * - GITHUB_TOKEN     (repo contents:write)
 * - SESSION_SECRET   (random string for signing session tokens)
 * - PURGE_SECRET     (Actions 调 /api/internal/purge 用)
 * - CLOUDFLARE_ZONE_ID / CLOUDFLARE_API_TOKEN (可选，purge 时顺带打 Zone API)
 */
const REPO = "maxleton-cyber/image-bed";
const BRANCH = "main";
const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}`;
const CDN_ORIGIN = "https://img.maxleton.top";
// 拉取 GitHub 时带上版本号，避开旧的「按 GitHub URL 缓存」毒化条目（那种缓存 purge 你的域名清不掉）
const ORIGIN_FETCH_VER = "3";

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|avif|ico)$/i;
const UPLOAD_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|avif)$/i;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
/** 临时免登录预览；上线前务必改回 false */
const SKIP_AUTH = false;

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function contentTypeFor(pathname) {
  const lower = pathname.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return "text/html; charset=utf-8";
  return CONTENT_TYPES[lower.slice(dot)] || "application/octet-stream";
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders,
    },
  });
}

function withCorsAndCache(response, options) {
  const opts = options || {};
  const headers = new Headers(response.headers);
  // GitHub raw 会带上极严的 CSP（default-src 'none'），原样转发会导致页面无法加载 CSS/图片/脚本
  const strip = [
    "content-security-policy",
    "content-security-policy-report-only",
    "x-frame-options",
    "x-xss-protection",
    "clear-site-data",
  ];
  for (const name of strip) headers.delete(name);
  headers.set("Access-Control-Allow-Origin", "*");
  if (opts.cacheControl) headers.set("Cache-Control", opts.cacheControl);
  if (opts.contentType) headers.set("Content-Type", opts.contentType);
  if (opts.cdnCacheControl) {
    headers.set("CDN-Cache-Control", opts.cdnCacheControl);
    headers.set("Cloudflare-CDN-Cache-Control", opts.cdnCacheControl);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const aa = enc.encode(String(a));
  const bb = enc.encode(String(b));
  if (aa.length !== bb.length) {
    let diff = aa.length ^ bb.length;
    const len = Math.max(aa.length, bb.length);
    for (let i = 0; i < len; i += 1) {
      diff |= (aa[i] || 0) ^ (bb[i] || 0);
    }
    return false;
  }
  let out = 0;
  for (let i = 0; i < aa.length; i += 1) out |= aa[i] ^ bb[i];
  return out === 0;
}

function base64UrlEncode(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeBase32(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = String(secret).toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = "";
  for (const ch of cleaned) {
    const val = alphabet.indexOf(ch);
    if (val < 0) throw new Error("Invalid TOTP secret");
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return new Uint8Array(bytes);
}

async function hmacSha1(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

async function hmacSha256(keyText, dataText) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(dataText));
  return base64UrlEncode(sig);
}

async function verifyTotp(secret, code) {
  const trimmed = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(trimmed)) return false;
  const key = decodeBase32(secret);
  const now = Math.floor(Date.now() / 1000);
  for (const skew of [-1, 0, 1]) {
    const counter = Math.floor(now / 30) + skew;
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setUint32(0, Math.floor(counter / 0x100000000));
    view.setUint32(4, counter >>> 0);
    const hash = await hmacSha1(key, new Uint8Array(buf));
    const offset = hash[hash.length - 1] & 0x0f;
    const bin =
      ((hash[offset] & 0x7f) << 24) |
      ((hash[offset + 1] & 0xff) << 16) |
      ((hash[offset + 2] & 0xff) << 8) |
      (hash[offset + 3] & 0xff);
    const otp = String(bin % 1_000_000).padStart(6, "0");
    if (timingSafeEqual(otp, trimmed)) return true;
  }
  return false;
}

async function issueSession(env) {
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET missing");
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ exp })));
  const sig = await hmacSha256(env.SESSION_SECRET, payload);
  return { token: `${payload}.${sig}`, expiresAt: exp };
}

async function verifySession(env, token) {
  if (!token || !env.SESSION_SECRET) return false;
  const parts = String(token).split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expect = await hmacSha256(env.SESSION_SECRET, payload);
  if (!timingSafeEqual(sig, expect)) return false;
  try {
    const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
    return typeof data.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}

function authMethods(env) {
  return {
    password: Boolean(env.ADMIN_PASSWORD),
    totp: Boolean(env.TOTP_SECRET),
  };
}

function sanitizeFilename(name, fallbackExt) {
  let raw = String(name || "").trim();
  raw = raw.replace(/\\/g, "/").split("/").pop() || "";
  raw = raw.replace(/[^\w.\-()\u4e00-\u9fff]+/g, "_");
  if (!raw) return null;
  if (!UPLOAD_EXT.test(raw)) {
    const ext = fallbackExt && UPLOAD_EXT.test(fallbackExt) ? fallbackExt.toLowerCase() : "";
    if (!ext) return null;
    raw = `${raw}${ext}`;
  }
  if (!UPLOAD_EXT.test(raw)) return null;
  if (raw.length > 120) return null;
  return raw;
}

function uploadPathFor(filename, listed) {
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const m = String(now.getMonth() + 1);
  // 不进图库的图片放在 image/_private/，清单生成会跳过该目录
  if (listed) return `image/${yy}/${m}/${filename}`;
  return `image/_private/${yy}/${m}/${filename}`;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function githubPutFile(env, repoPath, bytes, message) {
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN missing");
  const api = `https://api.github.com/repos/${REPO}/contents/${repoPath
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "img-maxleton-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  let sha;
  const existing = await fetch(`${api}?ref=${BRANCH}`, { headers });
  if (existing.status === 200) {
    const body = await existing.json();
    sha = body.sha;
  } else if (existing.status !== 404) {
    const text = await existing.text();
    throw new Error(`GitHub lookup failed: ${existing.status} ${text}`);
  }

  const res = await fetch(api, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message,
      content: bytesToBase64(bytes),
      branch: BRANCH,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub upload failed: ${res.status} ${text}`);
  }
  return res.json();
}

async function purgeCdnUrls(env, urls) {
  const cache = caches.default;
  const results = [];
  const files = [];

  for (const raw of urls) {
    let abs;
    try {
      abs = new URL(String(raw), CDN_ORIGIN).href;
    } catch {
      results.push({ url: String(raw), ok: false, error: "invalid url" });
      continue;
    }
    if (!abs.startsWith(`${CDN_ORIGIN}/`) && abs !== CDN_ORIGIN) {
      results.push({ url: abs, ok: false, error: "origin not allowed" });
      continue;
    }

    const key = new Request(abs, { method: "GET" });
    const removed = await cache.delete(key);
    // 兼容部分边缘用带 query 的 key
    await cache.delete(new Request(abs));
    files.push(abs);
    results.push({ url: abs, cacheApiDeleted: removed });
  }

  let zonePurge = null;
  if (files.length && env.CLOUDFLARE_ZONE_ID && env.CLOUDFLARE_API_TOKEN) {
    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${env.CLOUDFLARE_ZONE_ID}/purge_cache`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ files }),
      },
    );
    zonePurge = await resp.json().catch(() => ({ success: false, status: resp.status }));
  }

  return { results, zonePurge };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  if (path === "/api/auth/methods" && request.method === "GET") {
    return json({ methods: authMethods(env) });
  }

  if (path === "/api/auth/login" && request.method === "POST") {
    const methods = authMethods(env);
    if (!methods.password && !methods.totp) {
      return json({ error: "未配置登录方式，请在 Worker Secrets 中设置 ADMIN_PASSWORD 或 TOTP_SECRET" }, 503);
    }
    if (!env.SESSION_SECRET) {
      return json({ error: "未配置 SESSION_SECRET" }, 503);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "无效的 JSON" }, 400);
    }

    const method = body.method === "totp" ? "totp" : "password";
    let ok = false;
    try {
      if (method === "password") {
        if (!methods.password) return json({ error: "未启用密码登录" }, 400);
        ok = timingSafeEqual(env.ADMIN_PASSWORD, String(body.password || ""));
      } else {
        if (!methods.totp) return json({ error: "未启用谷歌验证器登录" }, 400);
        ok = await verifyTotp(env.TOTP_SECRET, body.code);
      }
    } catch {
      ok = false;
    }

    if (!ok) return json({ error: "认证失败" }, 401);
    const session = await issueSession(env);
    return json({ ok: true, ...session });
  }

  if (path === "/api/auth/totp-uri" && request.method === "GET") {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!SKIP_AUTH && !(await verifySession(env, token))) return json({ error: "未登录" }, 401);
    if (!env.TOTP_SECRET) return json({ error: "未配置 TOTP_SECRET" }, 404);
    const label = encodeURIComponent("MaxLeton:img.maxleton.top");
    const issuer = encodeURIComponent("MaxLeton Image Gallery");
    const secret = encodeURIComponent(String(env.TOTP_SECRET).replace(/\s+/g, ""));
    const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    return json({ uri });
  }

  if (path === "/api/upload" && request.method === "POST") {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!SKIP_AUTH && !(await verifySession(env, token))) {
      return json({ error: "未登录或会话已过期" }, 401);
    }
    if (!env.GITHUB_TOKEN) return json({ error: "未配置 GITHUB_TOKEN" }, 503);

    let form;
    try {
      form = await request.formData();
    } catch {
      return json({ error: "请使用 multipart/form-data 上传" }, 400);
    }

    const file = form.get("file");
    if (!(file instanceof File)) return json({ error: "缺少文件 file" }, 400);
    if (file.size <= 0) return json({ error: "空文件" }, 400);
    if (file.size > MAX_UPLOAD_BYTES) return json({ error: "文件超过 8MB 限制" }, 400);

    const original = file.name || "upload.bin";
    const originalExt = original.includes(".") ? `.${original.split(".").pop()}` : "";
    const custom = form.get("name");
    const filename = sanitizeFilename(
      custom && String(custom).trim() ? String(custom) : original,
      originalExt,
    );
    if (!filename) {
      return json({ error: "文件名不合法，请使用字母数字、点、下划线，并带图片扩展名" }, 400);
    }

    const listedRaw = String(form.get("listed") ?? "1").toLowerCase();
    const listed = !(listedRaw === "0" || listedRaw === "false" || listedRaw === "off");

    const bytes = new Uint8Array(await file.arrayBuffer());
    const repoPath = uploadPathFor(filename, listed);
    const relative = repoPath.replace(/^image\//, "");
    const urlPath = `${CDN_ORIGIN}/${relative.split("/").map(encodeURIComponent).join("/")}`;

    try {
      const visibility = listed ? "listed" : "unlisted";
      await githubPutFile(env, repoPath, bytes, `Upload ${filename} (${visibility}) via admin`);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "上传失败" }, 502);
    }

    return json({
      ok: true,
      path: repoPath,
      name: filename,
      listed,
      url: urlPath,
      html: `<img src="${urlPath}" alt="${filename}" />`,
      markdown: `![${filename}](${urlPath})`,
    });
  }

  if (path === "/api/internal/purge" && request.method === "POST") {
    if (!env.PURGE_SECRET) return json({ error: "未配置 PURGE_SECRET" }, 503);
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!timingSafeEqual(token, env.PURGE_SECRET)) {
      return json({ error: "unauthorized" }, 401);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "无效的 JSON" }, 400);
    }
    const urls = Array.isArray(body.urls) ? body.urls : [];
    if (!urls.length) return json({ error: "urls 不能为空" }, 400);
    if (urls.length > 100) return json({ error: "单次最多 100 个 URL" }, 400);

    const out = await purgeCdnUrls(env, urls);
    return json({ ok: true, ...out });
  }

  return json({ error: "Not found" }, 404);
}

/**
 * 图片缓存必须挂在「访问 URL」(img.maxleton.top/...) 上，
 * 不能用 cf.cacheTtl 去缓存 GitHub raw 子请求——否则 purge 你的域名清不掉，删库后仍 200。
 */
async function serveImage(request, url, pathname, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}${pathname}`, { method: "GET" });

  if (request.method === "GET" || request.method === "HEAD") {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const githubUrl = `${RAW_BASE}/image${pathname}?v=${ORIGIN_FETCH_VER}`;
  const upstream = await fetch(githubUrl, {
    // 禁止按 GitHub URL 做边缘长缓存
    cf: { cacheTtl: 0, cacheEverything: true },
  });

  if (!upstream.ok) {
    return withCorsAndCache(upstream, {
      cacheControl: "no-store",
    });
  }

  // 长缓存只进 Workers Cache API；CDN 层 no-store，避免 purge 域名 URL 清不掉双缓存
  const response = withCorsAndCache(upstream, {
    cacheControl: "public, max-age=31536000",
    cdnCacheControl: "no-store",
  });

  if (request.method === "GET") {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let pathname = url.pathname;

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (IMAGE_EXT.test(pathname)) {
      return serveImage(request, url, pathname, ctx);
    }

    // GitHub raw 没有目录索引：/admin/ → /admin/index.html
    if (pathname === "/" || pathname === "") {
      pathname = "/index.html";
    } else if (pathname.endsWith("/")) {
      pathname = `${pathname}index.html`;
    } else if (!pathname.split("/").pop().includes(".")) {
      pathname = `${pathname}/index.html`;
    }

    const githubUrl = `${RAW_BASE}/docs${pathname}?v=${ORIGIN_FETCH_VER}`;
    const upstream = await fetch(githubUrl, {
      cf: { cacheTtl: 60, cacheEverything: true },
    });

    if (!upstream.ok) {
      return withCorsAndCache(upstream, {
        cacheControl: "public, max-age=60",
        contentType: contentTypeFor(pathname),
      });
    }

    return withCorsAndCache(upstream, {
      cacheControl: pathname.endsWith(".html") ? "public, max-age=60" : "public, max-age=3600",
      contentType: contentTypeFor(pathname),
    });
  },
};
