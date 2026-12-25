const CDN_ORIGIN = "https://img.maxleton.top";
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|avif)$/i;

const deck = document.getElementById("deck");
const voidEl = document.getElementById("void");
const count = document.getElementById("count");
const search = document.getElementById("search");
const viewer = document.getElementById("viewer");
const viewerImg = document.getElementById("viewer-img");
const viewerPath = document.getElementById("viewer-path");
const codeUrl = document.getElementById("code-url");
const codeHtml = document.getElementById("code-html");
const codeMd = document.getElementById("code-md");
const toast = document.getElementById("toast");

/** @type {{ path: string, name: string, url: string }[]} */
let images = [];
/** @type {{ path: string, name: string, url: string } | null} */
let active = null;

function pathToCdnUrl(repoPath) {
  const relative = repoPath.replace(/^image\//, "");
  return `${CDN_ORIGIN}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

function hashTilt(seed) {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const tilt = ((h % 321) / 100) - 1.6;
  const shiftX = ((h >> 3) % 13) - 6;
  const shiftY = ((h >> 7) % 11) - 5;
  return { tilt, shiftX, shiftY };
}

function shortLabel(name) {
  if (name.length <= 28) return name;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name.slice(0, 25)}…`;
  const ext = name.slice(dot);
  return `${name.slice(0, Math.max(8, 25 - ext.length))}…${ext}`;
}

function showToast(message) {
  toast.hidden = false;
  toast.textContent = message;
  window.clearTimeout(showToast._timer);
  showToast._timer = window.setTimeout(() => {
    toast.hidden = true;
  }, 1600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

function refsFor(item) {
  return {
    url: item.url,
    html: `<img src="${item.url}" alt="${item.name}" />`,
    md: `![${item.name}](${item.url})`,
  };
}

function openViewer(item) {
  active = item;
  const refs = refsFor(item);
  viewerImg.src = item.url;
  viewerImg.alt = item.name;
  viewerPath.textContent = item.path;
  codeUrl.textContent = refs.url;
  codeHtml.textContent = refs.html;
  codeMd.textContent = refs.md;
  if (typeof viewer.showModal === "function") {
    viewer.showModal();
  } else {
    viewer.setAttribute("open", "");
  }
}

function closeViewer() {
  if (typeof viewer.close === "function") {
    viewer.close();
  } else {
    viewer.removeAttribute("open");
  }
  active = null;
}

function render(list) {
  deck.replaceChildren();
  voidEl.hidden = list.length > 0;
  count.textContent = list.length ? `${list.length} 张幻灯片` : "0 张幻灯片";

  const frag = document.createDocumentFragment();
  list.forEach((item, index) => {
    const { tilt, shiftX, shiftY } = hashTilt(item.path);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "slide";
    button.dataset.label = shortLabel(item.name);
    button.style.setProperty("--tilt", `${tilt}deg`);
    button.style.setProperty("--shift-x", `${shiftX}px`);
    button.style.setProperty("--shift-y", `${shiftY}px`);
    button.style.setProperty("--delay", `${Math.min(index, 24) * 28}ms`);
    button.setAttribute("aria-label", `查看 ${item.name}`);

    const img = document.createElement("img");
    img.src = item.url;
    img.alt = item.name;
    img.loading = "lazy";
    img.decoding = "async";

    button.appendChild(img);
    button.addEventListener("click", () => openViewer(item));
    frag.appendChild(button);
  });

  deck.appendChild(frag);
}

function applyFilter() {
  const q = search.value.trim().toLowerCase();
  if (!q) {
    render(images);
    return;
  }
  render(
    images.filter(
      (item) => item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q),
    ),
  );
}

async function loadManifest() {
  const res = await fetch(`/images.json?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`无法加载 images.json (${res.status})`);
  }
  const data = await res.json();
  const list = Array.isArray(data) ? data : data.images;
  if (!Array.isArray(list)) {
    throw new Error("images.json 格式无效");
  }

  images = list
    .map((entry) => {
      if (typeof entry === "string") {
        const path = entry.replace(/^\.?\/?/, "");
        return {
          path,
          name: path.split("/").pop(),
          url: pathToCdnUrl(path),
        };
      }
      const path = String(entry.path || "").replace(/^\.?\/?/, "");
      return {
        path,
        name: entry.name || path.split("/").pop(),
        url: entry.url || pathToCdnUrl(path),
      };
    })
    .filter((item) => item.path && IMAGE_EXT.test(item.path))
    .sort((a, b) => b.path.localeCompare(a.path));
}

document.getElementById("viewer-close").addEventListener("click", closeViewer);

viewer.addEventListener("click", (event) => {
  if (event.target === viewer) closeViewer();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && viewer.open) closeViewer();
});

search.addEventListener("input", applyFilter);

viewer.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", async () => {
    if (!active) return;
    const kind = button.getAttribute("data-copy");
    const text = refsFor(active)[kind];
    const ok = await copyText(text);
    if (ok) {
      button.classList.add("is-copied");
      button.textContent = "已复制";
      showToast("已复制到剪贴板");
      window.setTimeout(() => {
        button.classList.remove("is-copied");
        button.textContent = "复制";
      }, 1200);
    } else {
      showToast("复制失败，请手动选择文本");
    }
  });
});

try {
  await loadManifest();
  applyFilter();
} catch (error) {
  count.textContent = "加载失败";
  voidEl.hidden = false;
  voidEl.textContent = error instanceof Error ? error.message : "图库加载失败";
  console.error(error);
}
