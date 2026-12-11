import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PUBLIC_DIR = join(import.meta.dir, "../apps/landing/public");
const SITEMAP_PATH = join(PUBLIC_DIR, "sitemap.xml");
const KEY_FILE_RE = /^([a-f0-9]{32})\.txt$/i;

function resolveKey(): string {
  const fromEnv = process.env.INDEXNOW_KEY?.trim();
  if (fromEnv) return fromEnv;
  const match = readdirSync(PUBLIC_DIR).find((name) => KEY_FILE_RE.test(name));
  if (!match) {
    throw new Error("No IndexNow key found in INDEXNOW_KEY or apps/landing/public/<key>.txt");
  }
  return readFileSync(join(PUBLIC_DIR, match), "utf8").trim();
}

function readSitemapUrls(): string[] {
  const xml = readFileSync(SITEMAP_PATH, "utf8");
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!.trim());
}

const key = resolveKey();
const urlList = readSitemapUrls();
if (urlList.length === 0) {
  console.log("No URLs in sitemap.xml; skipping IndexNow.");
  process.exit(0);
}

const origin = new URL(urlList[0]!).origin;
const host = new URL(origin).host;
const body = {
  host,
  key,
  keyLocation: `${origin}/${key}.txt`,
  urlList,
};

if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify(body, null, 2));
  process.exit(0);
}

const res = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(body),
});

if (!res.ok) {
  const text = await res.text().catch(() => "");
  console.warn(`IndexNow returned HTTP ${res.status}: ${text}`);
  process.exit(0);
}

console.log(`IndexNow accepted ${urlList.length} URLs for ${host} (HTTP ${res.status}).`);
