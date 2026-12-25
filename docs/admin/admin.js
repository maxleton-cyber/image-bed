const SESSION_KEY = "image-bed-admin-session";
/** 临时免登录预览；上线前务必改回 false */
const SKIP_AUTH = false;

const loginPanel = document.getElementById("login-panel");
const uploadPanel = document.getElementById("upload-panel");
const methodsHint = document.getElementById("methods-hint");
const loginForm = document.getElementById("login-form");
const loginMsg = document.getElementById("login-msg");
const passwordField = document.getElementById("password-field");
const totpField = document.getElementById("totp-field");
const passwordInput = document.getElementById("password");
const totpInput = document.getElementById("totp");
const uploadForm = document.getElementById("upload-form");
const uploadMsg = document.getElementById("upload-msg");
const result = document.getElementById("result");
const resultPath = document.getElementById("result-path");
const resultUrl = document.getElementById("result-url");
const resultHtml = document.getElementById("result-html");
const resultMd = document.getElementById("result-md");
const totpUri = document.getElementById("totp-uri");

/** @type {"password" | "totp"} */
let method = "password";
/** @type {{ password: boolean, totp: boolean }} */
let methods = { password: false, totp: false };

function showMsg(el, text, ok = false) {
  el.hidden = !text;
  el.textContent = text || "";
  el.classList.toggle("is-error", Boolean(text) && !ok);
  el.classList.toggle("is-ok", Boolean(text) && ok);
}

function getSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.token || !data?.expiresAt || data.expiresAt <= Date.now()) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function setSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

function setAuthed(authed) {
  loginPanel.hidden = authed;
  uploadPanel.hidden = !authed;
}

function setMethod(next) {
  method = next === "totp" ? "totp" : "password";
  document.querySelectorAll(".tabs__btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-method") === method);
  });
  passwordField.hidden = method !== "password";
  totpField.hidden = method !== "totp";
}

async function api(path, options = {}) {
  const session = getSession();
  const headers = new Headers(options.headers || {});
  if (session?.token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${session.token}`);
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

async function loadMethods() {
  try {
    const data = await api("/api/auth/methods");
    methods = data.methods || { password: false, totp: false };
    const labels = [];
    if (methods.password) labels.push("后台密码");
    if (methods.totp) labels.push("谷歌验证器");
    methodsHint.textContent = labels.length
      ? `可用方式：${labels.join(" / ")}（二选一）`
      : "尚未配置登录方式。请在 Cloudflare Worker Secrets 中设置 ADMIN_PASSWORD 或 TOTP_SECRET。";

    document.getElementById("tab-password").disabled = !methods.password;
    document.getElementById("tab-totp").disabled = !methods.totp;

    if (methods.password) setMethod("password");
    else if (methods.totp) setMethod("totp");
  } catch (error) {
    methodsHint.textContent =
      error instanceof Error ? error.message : "无法检测登录方式（需通过 Worker 域名访问）";
  }
}

document.querySelectorAll(".tabs__btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    setMethod(btn.getAttribute("data-method"));
  });
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showMsg(loginMsg, "");
  try {
    const body =
      method === "totp"
        ? { method: "totp", code: totpInput.value.trim() }
        : { method: "password", password: passwordInput.value };
    const data = await api("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setSession({ token: data.token, expiresAt: data.expiresAt });
    passwordInput.value = "";
    totpInput.value = "";
    setAuthed(true);
    showMsg(uploadMsg, "登录成功，可以上传图片。", true);
  } catch (error) {
    showMsg(loginMsg, error instanceof Error ? error.message : "登录失败");
  }
});

document.getElementById("logout").addEventListener("click", () => {
  clearSession();
  setAuthed(false);
  result.hidden = true;
  showMsg(uploadMsg, "");
  showMsg(loginMsg, "已退出登录。", true);
});

uploadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showMsg(uploadMsg, "上传中…", true);
  result.hidden = true;

  const file = document.getElementById("file").files?.[0];
  if (!file) {
    showMsg(uploadMsg, "请选择图片文件");
    return;
  }

  const form = new FormData();
  form.set("file", file);
  const name = document.getElementById("name").value.trim();
  if (name) form.set("name", name);
  const listed = document.getElementById("listed").checked;
  form.set("listed", listed ? "1" : "0");

  try {
    const data = await api("/api/upload", { method: "POST", body: form });
    resultPath.textContent = data.path;
    resultUrl.textContent = data.url;
    resultHtml.textContent = data.html;
    resultMd.textContent = data.markdown;
    result.dataset.url = data.url;
    result.dataset.html = data.html;
    result.dataset.md = data.markdown;
    result.hidden = false;
    showMsg(
      uploadMsg,
      data.listed
        ? "上传成功。刷新图床首页即可看到（直链已可立即引用）。"
        : "上传成功。已隐藏，不会出现在图床网站，引用链接仍可用。",
      true,
    );
    uploadForm.reset();
    document.getElementById("listed").checked = true;
  } catch (error) {
    showMsg(uploadMsg, error instanceof Error ? error.message : "上传失败");
  }
});

result.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    const kind = button.getAttribute("data-copy");
    const text = result.dataset[kind];
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "已复制";
      window.setTimeout(() => {
        button.textContent = "复制";
      }, 1200);
    } catch {
      showMsg(uploadMsg, "复制失败，请手动选择文本");
    }
  });
});

document.getElementById("fetch-totp-uri").addEventListener("click", async () => {
  try {
    const data = await api("/api/auth/totp-uri");
    totpUri.hidden = false;
    totpUri.textContent = data.uri;
  } catch (error) {
    totpUri.hidden = false;
    totpUri.textContent = error instanceof Error ? error.message : "获取失败";
  }
});

if (SKIP_AUTH) {
  setAuthed(true);
  showMsg(uploadMsg, "当前为免登录预览模式。", true);
} else {
  setAuthed(Boolean(getSession()));
  await loadMethods();
}
