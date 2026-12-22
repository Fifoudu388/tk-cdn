// Cache mémoire des images de couverture TikTok, partagé entre les routes de
// couverture et la sauvegarde d'état Dropbox. Les octets d'une image TikTok
// sont identiques pour un même web_uri : les visites suivantes n'attendent
// plus le CDN TikTok.
import { resolveImageUrls } from "./tiktok.js";

const COVER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const coverCache = new Map(); // webUri -> { bytes, type }
const coverInflight = new Map(); // webUri -> Promise
let coverCacheBytes = 0;

function rememberCover(webUri, entry) {
  const previous = coverCache.get(webUri);
  if (previous) coverCacheBytes -= previous.bytes.length;
  coverCache.delete(webUri);
  coverCache.set(webUri, entry);
  coverCacheBytes += entry.bytes.length;
  while (coverCacheBytes > COVER_CACHE_MAX_BYTES && coverCache.size > 1) {
    const [oldKey, oldEntry] = coverCache.entries().next().value;
    coverCache.delete(oldKey);
    coverCacheBytes -= oldEntry.bytes.length;
  }
}

export function clearCoverCache() {
  coverCache.clear();
  coverCacheBytes = 0;
}

export async function fetchCoverImage(webUri, { useCache = true } = {}) {
  const cached = useCache ? coverCache.get(webUri) : null;
  if (cached) {
    coverCache.delete(webUri);
    coverCache.set(webUri, cached);
    return cached;
  }
  if (useCache && coverInflight.has(webUri)) return coverInflight.get(webUri);
  const pending = (async () => {
    const urls = await resolveImageUrls([webUri]);
    const cdnUrl = urls.get(webUri);
    if (!cdnUrl) throw new Error("URL TikTok absente.");
    const upstream = await fetch(cdnUrl, { signal: AbortSignal.timeout(30_000) }).catch((err) => {
      throw new Error(`TikTok injoignable (${err.message}).`);
    });
    if (!upstream.ok) {
      throw new Error(`TikTok a répondu HTTP ${upstream.status} pour la couverture.`);
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) {
      throw new Error("Réponse TikTok invalide pour la couverture.");
    }
    const entry = { bytes, type: upstream.headers.get("content-type") || "image/png" };
    if (useCache) rememberCover(webUri, entry);
    return entry;
  })().finally(() => {
    if (useCache) coverInflight.delete(webUri);
  });
  if (useCache) coverInflight.set(webUri, pending);
  return pending;
}
