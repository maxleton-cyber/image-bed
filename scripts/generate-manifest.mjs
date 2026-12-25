import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CDN_ORIGIN = "https://img.maxleton.top";
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|svg|bmp|avif)$/i;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imageRoot = path.join(root, "image");
const outFile = path.join(root, "docs", "images.json");

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    // 后台「不显示在图床」的图片存放于此，不进入网站清单
    if (entry.isDirectory() && entry.name === "_private") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else if (IMAGE_EXT.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

const files = (await walk(imageRoot)).sort((a, b) => b.localeCompare(a));
const images = files.map((full) => {
  const repoPath = path.relative(root, full).split(path.sep).join("/");
  const relative = repoPath.replace(/^image\//, "");
  const name = path.basename(full);
  return {
    path: repoPath,
    name,
    listed: true,
    url: `${CDN_ORIGIN}/${relative.split("/").map(encodeURIComponent).join("/")}`,
  };
});

const payload = {
  generatedAt: new Date().toISOString(),
  images,
};

await writeFile(outFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
console.log(`Wrote ${images.length} images -> ${path.relative(root, outFile)}`);
