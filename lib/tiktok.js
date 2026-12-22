// Envoi des PNG vers l'API interne TikTok Business (matériel image)
// et récupération des URLs CDN signées depuis la bibliothèque de matériaux.
// Nécessite TIKTOK_ORG_ID et TIKTOK_COOKIE dans .env.
import { config } from "./config.js";

const API_BASE = "https://business.tiktok.com/api/v3/bm/material";
const PAGE_SIZE = 50;
// Pagination normale (listes, status, médias) : 20 pages = 1000 images.
const MAX_PAGES = 20;
// Recherche ciblée (restauration d'archive, lecture) : va plus loin dans la
// bibliothèque pour retrouver les images d'un ancien contenu.
const MAX_LOOKUP_PAGES = 250;
const API_TIMEOUT_MS = 30_000;
// Pauses croissantes entre les essais (2 s, 5 s, 15 s, 30 s) : 5 essais au total.
export const UPLOAD_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeError(message, props = {}) {
  const error = new Error(message);
  Object.assign(error, props);
  return error;
}

function isTemporaryStatus(status) {
  return status >= 500 || status === 429;
}

function isTemporaryCode(code) {
  return code === 10009;
}

function isTemporaryDetail(detail) {
  return /system error|please wait|try again|temporar|timeout|too many requests|rate limit/i.test(
    String(detail || "")
  );
}

function retryReason(error) {
  if (Number.isFinite(error?.code) && error.code !== 0) return `erreur TikTok ${error.code}`;
  if (error?.kind === "timeout") return "timeout";
  if (error?.kind === "network") return "erreur réseau";
  if (Number.isFinite(error?.httpStatus)) return `erreur HTTP ${error.httpStatus}`;
  return "erreur temporaire";
}

// Relance une opération TikTok qui échoue pour une raison temporaire
// (code 10009, HTTP 5xx/429, timeout, erreur réseau).
export async function withTikTokRetry(run, { onRetry, delays = UPLOAD_RETRY_DELAYS_MS } = {}) {
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return await run(attempt);
    } catch (error) {
      if (!error?.temporary || attempt > delays.length) {
        error.attempts = attempt;
        throw error;
      }
      const delayMs = delays[attempt - 1];
      const nextAttempt = attempt + 1;
      const maxAttempts = delays.length + 1;
      try {
        await onRetry?.({
          attempt: nextAttempt,
          maxAttempts,
          delayMs,
          error,
          reason: retryReason(error),
          label: `Nouvelle tentative (${retryReason(error)})`,
        });
      } catch (err) {
        console.warn("onRetry :", err.message);
      }
      await sleep(delayMs);
    }
  }
}

// Cache web_uri -> URL signée (valable jusqu'à son expiration).
const urlCache = new Map();
const MAX_URL_CACHE = 5000;

// Retire les URLs expirées et plafonne le cache pour qu'il ne grossisse pas
// sans fin pendant la vie du serveur.
function pruneUrlCache(now = Date.now()) {
  for (const [uri, entry] of urlCache) {
    if (!entry || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) {
      urlCache.delete(uri);
    }
  }
  while (urlCache.size > MAX_URL_CACHE) {
    urlCache.delete(urlCache.keys().next().value);
  }
}

function orgParam() {
  return encodeURIComponent(config.tiktok.orgId);
}

function apiHeaders() {
  const orgId = orgParam();
  return {
    accept: "application/json, text/plain, */*",
    "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: "https://business.tiktok.com",
    referer: `https://business.tiktok.com/manage/material/image?org_id=${orgId}`,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    "x-csrftoken": config.tiktok.csrfToken,
    cookie: config.tiktok.cookie,
  };
}

function isSessionError(status, code, detail) {
  if (status === 401 || status === 403 || code === 11001) return true;
  return /not logged in|login required|session expired|cookie|csrf|invalid session/i.test(
    String(detail || "")
  );
}

function sessionError(label, detail) {
  const clean = String(detail || "").replace(/[.\s]+$/, "");
  return new Error(
    `Session TikTok expirée ou cookie invalide (${label}) : ${clean}. Copiez un nouveau cookie dans TIKTOK_COOKIE, puis redémarrez le serveur.`
  );
}

// Appel POST vers l'API TikTok ; renvoie le champ data de la réponse ou lève une erreur lisible.
async function postApi(pathAndQuery, { form, json }, errorLabel) {
  const headers = apiHeaders();
  const init = { method: "POST", headers };
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(json);
  } else {
    init.body = form;
  }

  let response;
  try {
    response = await fetch(`${API_BASE}${pathAndQuery}`, {
      ...init,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw makeError(
      timedOut
        ? `${errorLabel} : TikTok n'a pas répondu à temps (timeout).`
        : `${errorLabel} : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }

  let text;
  try {
    text = await response.text();
  } catch (err) {
    throw makeError(
      `${errorLabel} : réponse interrompue (${err?.message || "erreur réseau"}).`,
      { temporary: true, kind: "network" }
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    if (response.status === 401 || response.status === 403) {
      throw sessionError(errorLabel, `HTTP ${response.status}`);
    }
    if (isTemporaryStatus(response.status)) {
      throw makeError(`${errorLabel} : réponse illisible (HTTP ${response.status}).`, {
        temporary: true,
        httpStatus: response.status,
      });
    }
    throw new Error(`${errorLabel} : réponse illisible (HTTP ${response.status}).`);
  }

  if (!response.ok || data?.code !== 0) {
    const detail = data?.msg || data?.message || text.slice(0, 200);
    if (isSessionError(response.status, data?.code, detail)) {
      throw sessionError(errorLabel, detail || `HTTP ${response.status}`);
    }
    const code = data?.code;
    const temporary =
      isTemporaryStatus(response.status) ||
      isTemporaryCode(code) ||
      isTemporaryDetail(detail);
    throw makeError(
      `${errorLabel} (HTTP ${response.status}, code ${code ?? "?"}) : ${detail}`,
      {
        temporary,
        code: Number.isFinite(code) ? code : null,
        httpStatus: Number.isFinite(response.status) ? response.status : null,
      }
    );
  }
  return data.data || {};
}

async function uploadImageFile(pngBuffer, name) {
  const form = new FormData();
  form.append("Filedata", new Blob([pngBuffer], { type: "image/png" }), `${name}.png`);

  const uploaded = await postApi(
    `/image/upload/?org_id=${orgParam()}`,
    { form },
    "TikTok a refusé l'image"
  );
  const webUri = uploaded.image_info?.web_uri;
  if (!webUri) throw new Error("TikTok n'a pas renvoyé d'identifiant d'image");
  return webUri;
}

async function createImageEntry(webUri, name) {
  await postApi(
    `/image/create/?org_id=${orgParam()}`,
    {
      json: {
        web_uri: webUri,
        original_web_uri: webUri,
        name,
        show_error: false,
      },
    },
    "Enregistrement de l'image refusé"
  );
}

// Envoie un PNG, l'ajoute à la bibliothèque de contenus et renvoie son web_uri.
// Les erreurs temporaires sont relancées avec une pause croissante.
export async function uploadPng(pngBuffer, name, { onRetry } = {}) {
  const webUri = await withTikTokRetry(() => uploadImageFile(pngBuffer, name), { onRetry });

  try {
    await withTikTokRetry(() => createImageEntry(webUri, name), { onRetry });
  } catch (err) {
    // Une erreur temporaire peut cacher un enregistrement réussi (timeout) :
    // on vérifie la bibliothèque avant de déclarer l'échec.
    if (err?.temporary) {
      try {
        const images = await listLibrary();
        if (images.some((image) => image.name === name)) {
          invalidateLibraryCache();
          return webUri;
        }
      } catch {
        // Bibliothèque indisponible : on garde l'erreur d'origine.
      }
    }
    throw err;
  }
  invalidateLibraryCache();
  return webUri;
}

function todayIso() {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function listMaterials(page) {
  return postApi(
    `/list/?org_id=${orgParam()}&call_platform=library`,
    {
      json: {
        m_type: 2,
        metrics: [],
        is_lifetime: 0,
        st: "2020-01-01",
        et: todayIso(),
        order_field: "create_time",
        order_type: 1,
        keyword_type: 6,
        page,
        page_size: PAGE_SIZE,
        keyword: "",
        country: [],
        image_mode: [],
        placement_id: [],
        cost_lower: "",
        cost_upper: "",
        permission_type: [],
      },
    },
    "Liste des images TikTok indisponible"
  );
}

// Extrait le web_uri depuis une URL signée : https://hote/<web_uri>~tplv-...?x-expires=...
// Le web_uri réel contient souvent un « / » et un « . » (ex. tos-cn-i-0813/abc.def).
// Une URL sans « ~tplv » est aussi acceptée : son chemin est le web_uri.
function extractWebUri(imageUrl) {
  let raw = null;
  if (typeof imageUrl === "string") raw = imageUrl.trim();
  else if (Array.isArray(imageUrl)) {
    for (const item of imageUrl) {
      const value = extractWebUri(item);
      if (value) return value;
    }
    return null;
  } else if (imageUrl && typeof imageUrl === "object") {
    for (const key of ["url", "uri", "url_list", "image_url"]) {
      const value = extractWebUri(imageUrl[key]);
      if (value) return value;
    }
    return null;
  }
  if (!raw) return null;
  let pathname;
  try {
    const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
    pathname = url.pathname;
  } catch {
    pathname = raw.split(/[?#]/)[0];
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // chemin déjà lisible
  }
  pathname = pathname.replace(/^\/+/, "");
  if (!pathname) return null;
  const tilde = pathname.indexOf("~");
  if (tilde === 0) return null;
  const uri = tilde > 0 ? pathname.slice(0, tilde) : pathname;
  return /^[A-Za-z0-9._/-]{1,512}$/.test(uri) ? uri : null;
}

function expiresAt(imageUrl) {
  try {
    const value = Number(new URL(imageUrl).searchParams.get("x-expires"));
    if (Number.isFinite(value) && value > 0) return value * 1000 - 60_000;
  } catch {
    // URL illisible : on garde une durée de secours
  }
  return Date.now() + 30 * 60_000;
}

// URL signée d'image à partir d'une entrée de la bibliothèque TikTok.
export function webUriFromImageUrl(imageUrl) {
  return extractWebUri(imageUrl);
}

function firstUrlValue(value) {
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstUrlValue(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const key of ["url", "uri", "url_list", "image_url"]) {
      const found = firstUrlValue(value[key]);
      if (found) return found;
    }
  }
  return null;
}

function imageFromInfo(info) {
  const base = info?.base_info;
  if (!base?.file_id) return null;
  let imageUrl = null;
  for (const key of ["image_url", "image_urls", "image_uri", "url", "url_list"]) {
    imageUrl = firstUrlValue(base[key]);
    if (imageUrl) break;
  }
  let webUri = null;
  for (const key of ["web_uri", "original_web_uri", "image_uri"]) {
    const value = base[key];
    if (typeof value === "string" && value.trim()) {
      const normalized = extractWebUri(value.trim().startsWith("/") ? `https://x${value.trim()}` : `https://x/${value.trim()}`);
      if (normalized) {
        webUri = normalized;
        break;
      }
    }
  }
  if (!webUri) webUri = extractWebUri(imageUrl);
  return {
    fileId: String(base.file_id),
    name: base.material_name || "Sans nom",
    createdAt: base.create_time || null,
    imageUrl,
    webUri: webUri || null,
    width: base.resolution?.width || null,
    height: base.resolution?.height || null,
  };
}

function cacheImageUrl(image) {
  if (!image?.webUri || !image?.imageUrl) return;
  urlCache.set(image.webUri, {
    url: image.imageUrl,
    expiresAt: expiresAt(image.imageUrl),
  });
}

async function fetchMissingUrls(missing, { maxPages = MAX_LOOKUP_PAGES, startPage = 1 } = {}) {
  for (let page = startPage; page <= maxPages && missing.size > 0; page++) {
    const { material_infos: infos = [] } = await listMaterials(page);
    for (const info of infos) {
      const imageUrl = info?.base_info?.image_url;
      const uri = extractWebUri(imageUrl);
      if (!uri || !missing.has(uri)) continue;
      urlCache.set(uri, { url: imageUrl, expiresAt: expiresAt(imageUrl) });
      missing.delete(uri);
    }
    if (infos.length < PAGE_SIZE) break;
  }
}

// Nombre de pages TikTok demandées en parallèle. La pagination reste dans
// l'ordre (une page incomplète termine la lecture) mais 20 pages ne coûtent
// plus 20 allers-retours successifs quand TikTok est loin du serveur.
const LIBRARY_PAGE_CONCURRENCY = 4;

// Liste les images de la bibliothèque de matériaux (20 pages maximum par
// défaut ; maxPages permet une lecture plus profonde si besoin).
export async function listLibrary({ maxPages = MAX_PAGES } = {}) {
  const images = [];
  const limit = Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : MAX_PAGES;
  let page = 1;
  let finished = false;
  while (page <= limit && !finished) {
    const wave = [];
    for (let offset = 0; offset < LIBRARY_PAGE_CONCURRENCY && page + offset <= limit; offset++) {
      wave.push(page + offset);
    }
    const pages = await Promise.all(
      wave.map(async (pageNumber) => {
        const { material_infos: infos = [] } = await listMaterials(pageNumber);
        return infos;
      })
    );
    for (const infos of pages) {
      for (const info of infos) {
        const image = imageFromInfo(info);
        if (image) images.push(image);
      }
      if (infos.length < PAGE_SIZE) {
        finished = true;
        break;
      }
    }
    page += wave.length;
  }
  return images;
}

// Recherche ciblée dans la bibliothèque TikTok : parcourt les pages au-delà de
// la pagination normale (seed fourni = premières pages déjà chargées) et ne
// garde que les images qui correspondent aux noms, file_id ou web_uri demandés.
// Sert à retrouver les segments d'une archive restaurée sans charger toute la
// bibliothèque en mémoire. Les URLs signées trouvées sont mises en cache.
export async function lookupLibraryImages({
  names = [],
  fileIds = [],
  webUris = [],
  seed = null,
  maxPages = MAX_LOOKUP_PAGES,
} = {}) {
  const wantNames = new Set(names.filter(Boolean).map(String));
  const wantFileIds = new Set(fileIds.filter(Boolean).map(String));
  const wantWebUris = new Set(webUris.filter(Boolean).map(String));
  const byName = new Map();
  const byFileId = new Map();
  const byWebUri = new Map();
  const images = [];
  const seen = new Set();
  const wantedTotal = wantNames.size + wantFileIds.size + wantWebUris.size;
  let foundTotal = 0;

  const consider = (image) => {
    if (!image) return;
    const name = image.name || "";
    const fileId = image.fileId ? String(image.fileId) : "";
    const webUri = image.webUri ? String(image.webUri) : "";
    let matched = false;
    if (name && wantNames.has(name) && !byName.has(name)) {
      byName.set(name, image);
      matched = true;
      foundTotal++;
    }
    if (fileId && wantFileIds.has(fileId) && !byFileId.has(fileId)) {
      byFileId.set(fileId, image);
      matched = true;
      foundTotal++;
    }
    if (webUri && wantWebUris.has(webUri) && !byWebUri.has(webUri)) {
      byWebUri.set(webUri, image);
      matched = true;
      foundTotal++;
    }
    if (!matched) return;
    cacheImageUrl(image);
    const key = fileId || webUri || name;
    if (key && !seen.has(key)) {
      seen.add(key);
      images.push(image);
    }
  };

  if (wantedTotal === 0) {
    return { images, byName, byFileId, byWebUri, scannedPages: 0, truncated: false };
  }

  const seedList = Array.isArray(seed) ? seed : [];
  for (const image of seedList) consider(image);

  // Un seed plus court que la pagination normale signifie que la bibliothèque
  // a été lue jusqu'au bout : inutile de redemander les mêmes pages.
  const seedComplete = seed !== null && seedList.length < MAX_PAGES * PAGE_SIZE;
  const startPage = seed !== null ? MAX_PAGES + 1 : 1;
  const limit = Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : MAX_LOOKUP_PAGES;
  let scannedPages = 0;
  let truncated = false;

  if (!seedComplete && foundTotal < wantedTotal) {
    for (let page = startPage; page <= limit; page++) {
      if (foundTotal >= wantedTotal) break;
      const { material_infos: infos = [] } = await listMaterials(page);
      scannedPages++;
      for (const info of infos) consider(imageFromInfo(info));
      if (infos.length < PAGE_SIZE) break;
      if (page === limit) truncated = true;
    }
  }

  return { images, byName, byFileId, byWebUri, scannedPages, truncated };
}

// Cache court de la bibliothèque partagé entre /api/status, /api/contents,
// /api/media et /api/library : évite de relire toutes les pages TikTok à
// chaque requête ou sondage. Invalidé dès qu'une image est envoyée ou
// supprimée par ce serveur. Les appels concurrents partagent la même requête.
const LIBRARY_CACHE_TTL_MS = 15_000;
// Après un échec TikTok, on laisse passer ce délai avant de relancer une
// lecture en arrière-plan (évite une boucle d'appels quand le cookie est mort).
const LIBRARY_RETRY_COOLDOWN_MS = 15_000;
const libraryCache = {
  images: [],
  fetchedAt: 0,
  pending: null,
  lastError: null,
  lastAttemptAt: 0,
  version: 0,
};

// Abonnés (flux SSE du Dashboard) prévenus à chaque changement d'état de la
// bibliothèque : lecture lancée, terminée, échouée ou cache invalidé.
const libraryListeners = new Set();

function notifyLibraryChange() {
  if (libraryListeners.size === 0) return;
  const snapshot = getLibrarySnapshot();
  for (const listener of [...libraryListeners]) {
    try {
      listener(snapshot);
    } catch {
      // Un abonné défaillant ne doit pas bloquer les autres.
    }
  }
}

export function subscribeLibrary(listener) {
  if (typeof listener !== "function") return () => {};
  libraryListeners.add(listener);
  return () => {
    libraryListeners.delete(listener);
  };
}

export function invalidateLibraryCache() {
  libraryCache.fetchedAt = 0;
  libraryCache.lastError = null;
  libraryCache.lastAttemptAt = 0;
  libraryCache.version += 1;
  notifyLibraryChange();
}

export async function listLibraryCached({ maxAgeMs = LIBRARY_CACHE_TTL_MS, force = false } = {}) {
  const now = Date.now();
  if (!force && libraryCache.fetchedAt && now - libraryCache.fetchedAt < maxAgeMs) {
    return libraryCache.images;
  }
  if (libraryCache.pending) return libraryCache.pending;
  const task = (async () => {
    libraryCache.lastAttemptAt = Date.now();
    try {
      const images = await listLibrary();
      libraryCache.images = images;
      libraryCache.fetchedAt = Date.now();
      libraryCache.lastError = null;
      libraryCache.version += 1;
      return images;
    } catch (err) {
      libraryCache.lastError = err?.message || "TikTok n'a pas répondu.";
      throw err;
    } finally {
      libraryCache.pending = null;
      notifyLibraryChange();
    }
  })();
  libraryCache.pending = task;
  notifyLibraryChange();
  return task;
}

// Instantané immédiat du cache de bibliothèque : les routes de liste ne
// doivent JAMAIS attendre TikTok. Elles répondent avec le dernier instantané
// connu (même ancien) puis le rafraîchissement continue en arrière-plan.
export function getLibrarySnapshot() {
  const now = Date.now();
  const ageMs = libraryCache.fetchedAt ? now - libraryCache.fetchedAt : Infinity;
  return {
    images: libraryCache.images,
    fetchedAt: libraryCache.fetchedAt || null,
    ageMs: Number.isFinite(ageMs) ? ageMs : null,
    loaded: Boolean(libraryCache.fetchedAt),
    fresh: Boolean(libraryCache.fetchedAt) && ageMs < LIBRARY_CACHE_TTL_MS,
    pending: Boolean(libraryCache.pending),
    error: libraryCache.lastError,
    version: libraryCache.version,
  };
}

// Lance (ou rejoint) une lecture TikTok en arrière-plan. Ne bloque pas
// l'appelant et n'expose jamais de rejet non géré.
export function refreshLibraryInBackground() {
  if (!config.tiktokConfigured) return null;
  if (libraryCache.pending) return libraryCache.pending.catch(() => null);
  const now = Date.now();
  if (libraryCache.fetchedAt && now - libraryCache.fetchedAt < LIBRARY_CACHE_TTL_MS) return null;
  if (
    libraryCache.lastError &&
    libraryCache.lastAttemptAt &&
    now - libraryCache.lastAttemptAt < LIBRARY_RETRY_COOLDOWN_MS
  ) {
    return null;
  }
  return listLibraryCached({ force: true }).catch((err) => {
    console.warn("[tiktok] lecture de la bibliothèque en arrière-plan impossible :", err.message);
    return null;
  });
}

// Supprime des images de la bibliothèque. L'API TikTok attend les file_id
// (champ base_info.file_id), pas les material_id. Les identifiants sont
// envoyés par lots (10 par requête, 4 lots en parallèle) pour éviter N appels
// séquentiels sur un contenu de N segments. Si TikTok refuse un lot, le lot
// est retenté image par image afin de conserver un résultat exact par file_id.
const DELETE_BATCH_SIZE = 10;
const DELETE_BATCH_CONCURRENCY = 4;

export async function deleteImages(fileIds) {
  const ids = [...new Set((Array.isArray(fileIds) ? fileIds : []).map(String).filter(Boolean))];
  const deleteUrl = `/delete/?org_id=${orgParam()}&call_platform=library`;
  const deleteOne = async (fileId) => {
    try {
      await postApi(deleteUrl, { json: { ids: [fileId] } }, "Suppression refusée par TikTok");
      return { fileId, ok: true };
    } catch (err) {
      return { fileId, ok: false, error: err.message };
    }
  };
  const deleteBatch = async (batch) => {
    if (batch.length === 1) return [await deleteOne(batch[0])];
    try {
      await postApi(deleteUrl, { json: { ids: batch } }, "Suppression refusée par TikTok");
      return batch.map((fileId) => ({ fileId, ok: true }));
    } catch {
      const fallback = [];
      for (const fileId of batch) fallback.push(await deleteOne(fileId));
      return fallback;
    }
  };

  const batches = [];
  for (let index = 0; index < ids.length; index += DELETE_BATCH_SIZE) {
    batches.push(ids.slice(index, index + DELETE_BATCH_SIZE));
  }
  const perBatch = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= batches.length) return;
      perBatch[index] = await deleteBatch(batches[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(DELETE_BATCH_CONCURRENCY, batches.length) }, worker)
  );
  const results = perBatch.flat();
  if (results.some((result) => result.ok)) invalidateLibraryCache();
  return results;
}

// Renvoie une URL CDN signée et à jour pour chaque web_uri demandé.
// La bibliothèque TikTok peut mettre quelques secondes à référencer une image
// tout juste envoyée : on réessaie jusqu'à 3 fois. La recherche va plus loin
// que la pagination normale pour les anciens contenus restaurés.
export async function resolveImageUrls(webUris) {
  const unique = [...new Set((Array.isArray(webUris) ? webUris : []).filter(Boolean).map(String))];
  pruneUrlCache();

  for (let attempt = 1; attempt <= 3; attempt++) {
    const now = Date.now();
    const missing = new Set(
      unique.filter((uri) => {
        const cached = urlCache.get(uri);
        return !cached || cached.expiresAt <= now;
      })
    );
    if (missing.size === 0) break;

    await fetchMissingUrls(missing);
    pruneUrlCache();
    if (missing.size === 0 || attempt === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const now = Date.now();
  const result = new Map();
  let missingCount = 0;
  for (const uri of unique) {
    const cached = urlCache.get(uri);
    if (!cached || cached.expiresAt <= now) {
      missingCount++;
      continue;
    }
    result.set(uri, cached.url);
  }
  if (missingCount > 0) {
    throw new Error(
      `URLs TikTok introuvables pour ${missingCount} segment(s). Vérifiez que le cookie pointe sur le bon compte TikTok et qu'il est valide.`
    );
  }
  return result;
}
