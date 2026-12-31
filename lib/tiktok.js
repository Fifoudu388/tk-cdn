// Envoi des images vers TikTok (bibliothèque Business et stockage ad-site de
// bundles BMP) et récupération des URLs CDN signées.
// Nécessite TIKTOK_ORG_ID et TIKTOK_COOKIE dans .env pour la bibliothèque, et
// TIKTOK_ADSITE_UPLOAD_URL / TIKTOK_ADSITE_COOKIE pour l'ad-site.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { notifyTikTokSessionError, notifyTikTokSuccess } from "./telegram.js";

const API_BASE = "https://business.tiktok.com/api/v3/bm/material";
const PAGE_SIZE = 50;
// Pagination normale (listes, status, médias) : 20 pages = 1000 images.
const MAX_PAGES = 20;
// Recherche ciblée (restauration d'archive, lecture) : va plus loin dans la
// bibliothèque pour retrouver les images d'un ancien contenu. 1000 pages =
// 50 000 images, de quoi couvrir une bibliothèque de plus de 20 000 images
// sans s'arrêter avant la fin.
export const MAX_LOOKUP_PAGES = 1000;
const API_TIMEOUT_MS = 30_000;
// Le réempoi du cache CDN télécharge le bundle entier (jusqu'à ~30 Mo).
const ADSITE_WARM_TIMEOUT_MS = 90_000;
// Pauses croissantes entre les essais (2 s, 5 s, 15 s, 30 s) : 5 essais au total.
export const UPLOAD_RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Pause annulable entre deux pages d'un scan.
function sleepAbortable(ms, signal) {
  if (!(ms > 0) || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Limitation TikTok (code 10009) : après un refus de la bibliothèque, tous
// les scans attendent avant de refaire une requête. Le délai de base double
// à chaque refus rapproché (60 s, 120 s, 240 s…) jusqu'à 15 minutes.
const RATE_LIMIT_CALM_MS = 10 * 60_000;
const RATE_LIMIT_MAX_MS = 15 * 60_000;
const scanRateLimit = { until: 0, strikes: 0, lastHitAt: 0, retryAfterMs: 0 };

function rateLimitMessage(waitMs) {
  const seconds = Math.max(1, Math.ceil(Math.max(0, waitMs) / 1000));
  return `TikTok limite temporairement la lecture de la bibliothèque (code 10009). Nouvel essai dans ${seconds} s.`;
}

function baseRateLimitMs() {
  const value = Number(config.tiktokScanRateLimitMs);
  return Number.isFinite(value) && value > 0 ? value : 60_000;
}

function isRateLimitError(err) {
  return (
    Number(err?.code) === 10009 ||
    err?.kind === "rate-limit" ||
    err?.rateLimited === true
  );
}

export function getScanRateLimitState() {
  const now = Date.now();
  return {
    blocked: now < scanRateLimit.until,
    remainingMs: Math.max(0, scanRateLimit.until - now),
    strikes: scanRateLimit.strikes,
    retryAfterMs: scanRateLimit.retryAfterMs,
  };
}

function getScanRateLimitUntil() {
  return scanRateLimit.until;
}

function blockedByRateLimitError() {
  const now = Date.now();
  if (now >= scanRateLimit.until) return null;
  const waitMs = scanRateLimit.until - now;
  return makeError(rateLimitMessage(waitMs), {
    temporary: true,
    kind: "rate-limit",
    rateLimited: true,
    code: 10009,
    httpStatus: 200,
    retryAfterMs: waitMs,
  });
}

function registerRateLimit(err) {
  const now = Date.now();
  const base = baseRateLimitMs();
  if (
    scanRateLimit.lastHitAt &&
    now - scanRateLimit.lastHitAt > Math.max(RATE_LIMIT_CALM_MS, base * 4)
  ) {
    scanRateLimit.strikes = 0;
  }
  scanRateLimit.strikes = Math.min(8, scanRateLimit.strikes + 1);
  const retryAfterMs = Math.min(
    RATE_LIMIT_MAX_MS,
    Math.max(base, base * 2 ** Math.min(5, scanRateLimit.strikes - 1))
  );
  scanRateLimit.until = now + retryAfterMs;
  scanRateLimit.lastHitAt = now;
  scanRateLimit.retryAfterMs = retryAfterMs;
  console.warn(
    `[tiktok] limite de lecture TikTok (code 10009) : pause de ${Math.max(1, Math.ceil(retryAfterMs / 1000))} s avant le prochain scan.`
  );
  return makeError(rateLimitMessage(retryAfterMs), {
    temporary: true,
    kind: "rate-limit",
    rateLimited: true,
    code: 10009,
    httpStatus: Number.isFinite(err?.httpStatus) ? err.httpStatus : 200,
    retryAfterMs,
    strikes: scanRateLimit.strikes,
  });
}

function noteTikTokListSuccess() {
  if (
    scanRateLimit.strikes > 0 &&
    scanRateLimit.lastHitAt &&
    Date.now() - scanRateLimit.lastHitAt > Math.max(RATE_LIMIT_CALM_MS, baseRateLimitMs() * 4)
  ) {
    scanRateLimit.strikes = 0;
    scanRateLimit.retryAfterMs = 0;
  }
}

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
// Assez grand pour garder les URLs fraîches de tous les médias d'une
// bibliothèque de plus de 5 000 images (le battement de cœur en rafraîchit
// jusqu'à 10 par passage sans que le plafond n'évince les premiers).
const MAX_URL_CACHE = 20_000;
// Le cache est aussi rangé sur disque (volume de données) : après un
// redéploiement, les vidéos déjà lues retrouvent leurs URLs signées sans
// relire la bibliothèque TikTok. Les entrées expirées sont ignorées.
const URL_CACHE_FILE = path.join(config.dataDir, "data", "url-cache.json");
const URL_CACHE_SAVE_DELAY_MS = 1500;
let urlCacheLoaded = false;
let urlCacheDirty = false;
let urlCacheSaveTimer = null;

function loadUrlCacheFromDisk() {
  if (urlCacheLoaded) return;
  urlCacheLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(URL_CACHE_FILE, "utf8"));
    const entries = raw && typeof raw === "object" ? raw.entries || raw : null;
    if (!entries || typeof entries !== "object") return;
    const now = Date.now();
    for (const [uri, entry] of Object.entries(entries)) {
      if (!entry || typeof entry.url !== "string" || !Number.isFinite(entry.expiresAt)) continue;
      if (entry.expiresAt <= now || urlCache.has(uri)) continue;
      urlCache.set(uri, { url: entry.url, expiresAt: entry.expiresAt });
    }
    pruneUrlCache(now);
  } catch {
    // Absent ou illisible : le cache se remplira à la demande.
  }
}

function saveUrlCacheToDisk() {
  if (!urlCacheDirty) return;
  urlCacheDirty = false;
  try {
    pruneUrlCache();
    const entries = {};
    for (const [uri, entry] of urlCache) entries[uri] = { url: entry.url, expiresAt: entry.expiresAt };
    const dir = path.dirname(URL_CACHE_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${URL_CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, URL_CACHE_FILE);
  } catch {
    // Cache disque facultatif : une erreur d'écriture ne casse pas la lecture.
  }
}

function scheduleUrlCacheSave() {
  urlCacheDirty = true;
  if (urlCacheSaveTimer) return;
  urlCacheSaveTimer = setTimeout(() => {
    urlCacheSaveTimer = null;
    saveUrlCacheToDisk();
  }, URL_CACHE_SAVE_DELAY_MS);
  urlCacheSaveTimer.unref?.();
}

// Retire les URLs expirées et plafonne le cache pour qu'il ne grossisse pas
// sans fin pendant la vie du serveur.
function pruneUrlCache(now = Date.now()) {
  loadUrlCacheFromDisk();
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
  // Alerte Telegram (une seule par 24 h tant que le cookie reste invalide).
  notifyTikTokSessionError(`${label} : ${clean}`);
  return new Error(
    `Session TikTok expirée ou cookie invalide (${label}) : ${clean}. Copiez un nouveau cookie dans TIKTOK_COOKIE, puis redémarrez le serveur.`
  );
}

// Appel POST vers l'API TikTok ; renvoie le champ data de la réponse ou lève une erreur lisible.
// `signal` permet à un scan de bibliothèque d'être interrompu au bout d'un délai
// global (chaque requête garde aussi son propre timeout de 30 s).
async function postApi(pathAndQuery, { form, json, signal }, errorLabel) {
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
    const timeoutSignal = AbortSignal.timeout(API_TIMEOUT_MS);
    response = await fetch(`${API_BASE}${pathAndQuery}`, {
      ...init,
      signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
    });
  } catch (err) {
    const aborted = Boolean(signal?.aborted);
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw makeError(
      aborted
        ? `${errorLabel} : recherche interrompue (délai dépassé).`
        : timedOut
          ? `${errorLabel} : TikTok n'a pas répondu à temps (timeout).`
          : `${errorLabel} : erreur réseau (${err?.message || "connexion impossible"}).`,
      {
        temporary: !aborted,
        kind: aborted ? "deadline" : timedOut ? "timeout" : "network",
        aborted,
      }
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
        kind: code === 10009 ? "rate-limit" : temporary ? "temporary" : "api",
        code: Number.isFinite(code) ? code : null,
        httpStatus: Number.isFinite(response.status) ? response.status : null,
      }
    );
  }
  // Appel TikTok réussi : prévient une seule fois si une alerte cookie avait été envoyée.
  notifyTikTokSuccess();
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

// ---------- Stockage ad-site TikTok (fichiers .image à liens longs) ----------

// Le mode « bundles ad-site » n'est actif que si TIKTOK_ADSITE_UPLOAD_URL est
// configuré : sans lui, tk-cdn garde l'envoi PNG par segment (bibliothèque
// Creative). Les fichiers .image de l'ad-site vivent sur un autre CDN
// (p16/p19-ad-site-sign-*.tiktokcdn.com) avec des liens signés ~1 an et ne
// figurent pas dans la bibliothèque Creative, donc ne subissent pas sa purge.
export function isAdSiteEnabled() {
  return Boolean(config.tiktok?.adSite?.uploadUrl);
}

export function adSiteBundleConfig() {
  const adSite = config.tiktok?.adSite || {};
  return {
    maxBytes: Number(adSite.bundleTargetBytes) > 0 ? Number(adSite.bundleTargetBytes) : 30 * 1024 * 1024,
    maxSegments: Number(adSite.bundleMaxSegments) > 0 ? Number(adSite.bundleMaxSegments) : 8,
  };
}

export function isAdSiteCdnUrl(raw) {
  if (typeof raw !== "string" || raw.length > 4096 || /[\u0000-\u0020\u007f"'<>\\]/.test(raw)) {
    return false;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  const hosts = Array.isArray(config.tiktok?.adSite?.cdnHosts) ? config.tiktok.adSite.cdnHosts : [];
  return hosts.some((entry) => {
    const domain = String(entry || "").toLowerCase();
    return Boolean(domain) && (host === domain || host.endsWith(`.${domain}`));
  });
}

// Date d'expiration d'un lien ad-site signé (paramètre x-expires en secondes).
// 0 si TikTok n'a pas fourni de date : le lien est alors considéré sans limite
// connue (aucune alerte d'expiration).
export function adSiteUrlExpiresAt(raw) {
  try {
    const value = Number(new URL(raw).searchParams.get("x-expires"));
    if (Number.isFinite(value) && value > 1e9) return Math.round(value * 1000);
  } catch {
    // URL illisible : pas de date
  }
  return 0;
}

// Gabarit publicitaire observé dans les réponses d'envoi (Ads Manager) :
// https://<hote>/<web_uri>~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51&...
const ADSITE_TEMPLATE = "~tplv-d5opwmad15-ttam-origin.image";
const ADSITE_DEFAULT_HOST = "p16-ad-site-sign-sg.tiktokcdn.com";
const ADSITE_LK3S = "6d71dd51";

// Reconstruit une URL ad-site à partir du web_uri quand la réponse d'envoi ne
// fournit pas data.url : hôte CDN autorisé, gabarit image ad-site. Sans
// signature, l'expiration est inconnue (0 = aucune alerte).
export function adSiteUrlFromWebUri(rawWebUri) {
  let webUri = String(rawWebUri || "").trim().replace(/^\/+/, "");
  const tilde = webUri.indexOf("~");
  if (tilde > 0) webUri = webUri.slice(0, tilde);
  if (
    !webUri ||
    webUri.length > 512 ||
    !/^[A-Za-z0-9._/-]+$/.test(webUri) ||
    webUri.includes("..")
  ) {
    return null;
  }
  const hosts = Array.isArray(config.tiktok?.adSite?.cdnHosts) ? config.tiktok.adSite.cdnHosts : [];
  const host = String(hosts[0] || ADSITE_DEFAULT_HOST).toLowerCase();
  if (!host || /[\u0000-\u0020\u007f/"'<>\\]/.test(host)) return null;
  const url = `https://${host}/${webUri}${ADSITE_TEMPLATE}?lk3s=${ADSITE_LK3S}`;
  return isAdSiteCdnUrl(url) ? url : null;
}

function findAdSiteUrl(value, depth = 0, seen = new Set()) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const text = value.trim();
    if (/^https:\/\//i.test(text) && isAdSiteCdnUrl(text)) return text;
    return null;
  }
  if (typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  const entries = Array.isArray(value) ? value : Object.values(value);
  for (const entry of entries.slice(0, 500)) {
    const found = findAdSiteUrl(entry, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function findAdSiteWebUri(data) {
  const holders = [data?.data?.image_info, data?.data, data?.image_info, data];
  for (const holder of holders) {
    if (holder && typeof holder === "object") {
      for (const key of ["web_uri", "web_uri_v2", "webUri", "uri"]) {
        if (typeof holder[key] === "string" && holder[key].trim()) return holder[key].trim();
      }
    }
  }
  return null;
}

function adSiteSessionError(detail) {
  const clean = String(detail || "").replace(/[.\s]+$/, "");
  notifyTikTokSessionError(`ad-site : ${clean}`);
  return makeError(
    `Session TikTok ads.tiktok.com expirée ou cookie invalide : ${clean}. Copiez un nouveau cookie ads.tiktok.com dans TIKTOK_ADSITE_COOKIE, puis redémarrez le serveur.`,
    {}
  );
}

// Le bundle ad-site est un vrai BMP 24 bits : TikTok le sert tel quel
// (`imagex-fmt: bmp2bmp`) tant qu'il est dans le cache CDN, alors qu'il
// recompresse PNG/JPEG (`jpeg2jpeg`) et convertit un BMP en JPEG (`bmp2jpeg`)
// dès qu'une requête atteint l'origine. Il est envoyé sous un nom .bmp et un
// type image/bmp, puis immédiatement relu en entier pour fixer le BMP dans le
// cache CDN (voir warmAdSiteBundleUrl).
function adSiteFileName(name) {
  const base = String(name || "bundle")
    .trim()
    .replace(/\.(image|png|jpe?g|webp|bmp)$/i, "");
  return `${base || "bundle"}.bmp`;
}

async function uploadAdSiteRequest(buffer, name) {
  const adSite = config.tiktok?.adSite || {};
  if (!adSite.uploadUrl) {
    throw makeError(
      "Stockage ad-site TikTok non configuré : renseigne TIKTOK_ADSITE_UPLOAD_URL (endpoint d'envoi ad-site) puis redémarre.",
      {}
    );
  }
  const form = new FormData();
  form.append(
    adSite.fileField || "Filedata",
    new Blob([buffer], { type: "image/bmp" }),
    adSiteFileName(name)
  );
  const origin = adSite.origin || "https://ads.tiktok.com";
  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin,
    referer:
      adSite.referer ||
      `${origin}/i18n/creative-library/own/image${
        adSite.advertiserId ? `?aadvid=${encodeURIComponent(adSite.advertiserId)}` : ""
      }`,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  };
  if (adSite.cookie) headers.cookie = adSite.cookie;
  if (adSite.csrfToken) headers["x-csrftoken"] = adSite.csrfToken;
  if (adSite.accessToken) headers["access-token"] = adSite.accessToken;

  let response;
  try {
    response = await fetch(adSite.uploadUrl, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw makeError(
      timedOut
        ? "Envoi du fichier ad-site TikTok : TikTok n'a pas répondu à temps (timeout)."
        : `Envoi du fichier ad-site TikTok : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  let text;
  try {
    text = await response.text();
  } catch (err) {
    throw makeError(
      `Envoi du fichier ad-site TikTok : réponse interrompue (${err?.message || "erreur réseau"}).`,
      { temporary: true, kind: "network" }
    );
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const detail = `HTTP ${response.status}`;
    if (
      response.status === 401 ||
      response.status === 403 ||
      isSessionError(response.status, null, text.slice(0, 300))
    ) {
      throw adSiteSessionError(detail);
    }
    if (isTemporaryStatus(response.status)) {
      throw makeError(`Envoi du fichier ad-site TikTok : réponse illisible (HTTP ${response.status}).`, {
        temporary: true,
        httpStatus: response.status,
      });
    }
    throw makeError(
      `Envoi du fichier ad-site TikTok : réponse illisible (HTTP ${response.status}) : ${text.slice(0, 160)}`,
      {}
    );
  }
  const code = data?.code;
  if (!response.ok || (typeof code === "number" && code !== 0)) {
    const detail = data?.msg || data?.message || text.slice(0, 200);
    if (isSessionError(response.status, code, detail)) {
      throw adSiteSessionError(detail || `HTTP ${response.status}`);
    }
    const temporary = isTemporaryStatus(response.status) || isTemporaryCode(code) || isTemporaryDetail(detail);
    throw makeError(
      `TikTok a refusé le fichier ad-site (HTTP ${response.status}, code ${code ?? "?"}) : ${detail}`,
      {
        temporary,
        kind: code === 10009 ? "rate-limit" : temporary ? "temporary" : "api",
        code: Number.isFinite(code) ? code : null,
        httpStatus: Number.isFinite(response.status) ? response.status : null,
      }
    );
  }
  // Réponse réelle : { msg:"success", code:0, data:{ url, image_info:{ web_uri }, uri } }.
  // data.url suffit ; si absent, on reconstruit depuis web_uri (hôtes autorisés).
  const direct = typeof data?.data?.url === "string" ? data.data.url.trim() : "";
  let url = isAdSiteCdnUrl(direct) ? direct : findAdSiteUrl(data);
  const webUri = findAdSiteWebUri(data);
  if (!url && webUri) url = adSiteUrlFromWebUri(webUri);
  if (!url) {
    throw makeError(
      "TikTok n'a pas renvoyé d'URL ad-site exploitable (data.url et data.image_info.web_uri absents ou hôte non autorisé) : vérifie TIKTOK_ADSITE_UPLOAD_URL, TIKTOK_ADSITE_CDN_HOSTS et la session ads.tiktok.com.",
      {}
    );
  }
  // Relit tout de suite le fichier pour l'inscrire dans le cache CDN pendant
  // que TikTok sert encore le BMP d'origine. Sans ce réempoi, la première
  // lecture après la conversion (bmp2jpeg) ne trouve plus les segments.
  const warm = await warmAdSiteBundleUrl(url, buffer.length, buffer);
  notifyTikTokSuccess();
  return { url, expiresAt: adSiteUrlExpiresAt(url), webUri, warmed: true, warm };
}

// Télécharge un bundle ad-site tout juste envoyé et vérifie que TikTok sert
// encore exactement le BMP d'origine. Un GET complet (pas seulement une plage)
// remplit le cache CDN : les lectures Range suivantes restent en bmp2bmp.
// Lève une erreur `converted: true` si TikTok a déjà reconverti l'image en JPEG.
export async function warmAdSiteBundleUrl(url, expectedBytes, expectedBuffer = null) {
  const expected = Number(expectedBytes);
  if (!Number.isSafeInteger(expected) || expected <= 0) {
    throw new Error("Taille attendue invalide pour vérifier un bundle ad-site.");
  }
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        accept: "*/*",
        "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
      },
      signal: AbortSignal.timeout(ADSITE_WARM_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw makeError(
      timedOut
        ? "Vérification du bundle ad-site TikTok : TikTok n'a pas répondu à temps (timeout) pendant la mise en cache."
        : `Vérification du bundle ad-site TikTok : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    throw makeError(
      `Vérification du bundle ad-site TikTok : réponse interrompue (${err?.message || "erreur réseau"}).`,
      { temporary: true, kind: "network" }
    );
  }
  const contentType = String(response.headers.get("content-type") || "").toLowerCase();
  const imagexFmt = String(response.headers.get("imagex-fmt") || "").toLowerCase();
  const xLengthHeader = response.headers.get("x-length");
  const contentLengthHeader = response.headers.get("content-length");
  const xLength = xLengthHeader === null ? null : Number(xLengthHeader);
  const contentLength = contentLengthHeader === null ? null : Number(contentLengthHeader);
  const isBmpMagic = bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
  const converted =
    contentType.startsWith("image/jpeg") ||
    imagexFmt === "bmp2jpeg" ||
    imagexFmt === "jpeg2jpeg" ||
    (contentType.startsWith("image/") && !contentType.startsWith("image/bmp")) ||
    (bytes.length > 0 && !isBmpMagic);
  if (converted) {
    throw makeError(
      `TikTok a reconverti le bundle ad-site en JPEG (content-type ${contentType || "inconnu"}, imagex-fmt ${imagexFmt || "inconnu"}, ${bytes.length} octets au lieu de ${expected}) : le BMP n'est plus conservé.`,
      { converted: true, temporary: false, httpStatus: response.status, contentType, imagexFmt }
    );
  }
  const sizeOk =
    bytes.length === expected &&
    (xLength === null || xLength === expected) &&
    (contentLength === null || contentLength === expected);
  const identical = expectedBuffer ? bytes.equals(expectedBuffer) : isBmpMagic && sizeOk;
  if (!response.ok || !contentType.startsWith("image/bmp") || !sizeOk || !identical) {
    const temporary = response.status >= 500 || response.status === 429;
    throw makeError(
      `Bundle ad-site TikTok inattendu après envoi (HTTP ${response.status}, content-type ${contentType || "inconnu"}, ${bytes.length} octets au lieu de ${expected}) : le fichier n'est pas conservé tel quel.`,
      { temporary, kind: temporary ? "temporary" : "adsite", httpStatus: response.status, contentType, imagexFmt }
    );
  }
  return { bytes: bytes.length, contentType, imagexFmt, status: response.status };
}

// Envoie un bundle BMP (plusieurs segments regroupés dans sa zone pixels)
// sur le stockage ad-site TikTok, réchauffe son cache CDN et renvoie son URL
// signée longue durée. Si TikTok a déjà reconverti le BMP en JPEG au premier
// envoi, un second envoi neuf est tenté immédiatement avant d'échouer.
export async function uploadAdSiteBundle(buffer, name, { onRetry } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const attemptName =
      attempt === 1
        ? name
        : String(name || "bundle").replace(/(\.image)$/i, `-r${attempt}$1`);
    try {
      return await withTikTokRetry(() => uploadAdSiteRequest(buffer, attemptName), { onRetry });
    } catch (err) {
      lastError = err;
      if (!err?.converted || attempt >= 2) break;
    }
  }
  if (lastError?.converted) {
    throw makeError(
      `TikTok ne conserve plus le BMP ad-site : ${lastError.message} Deux envois successifs ont été reconvertis en JPEG ; le bundle ne peut pas être stocké intact.`,
      { ...lastError, attempts: 2 }
    );
  }
  throw lastError;
}

// ---------- Creative Library TikTok Ads (liste et suppression lentes) ----------

// Normalise un web_uri d'image (chemin sans hôte, sans suffixe ~tplv…).
export function normalizeAdSiteWebUri(raw) {
  let value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return "";
    }
  }
  try {
    value = decodeURIComponent(value);
  } catch {
    // chemin déjà lisible
  }
  value = value.replace(/^\/+/, "");
  const tilde = value.indexOf("~");
  if (tilde > 0) value = value.slice(0, tilde);
  return value.toLowerCase();
}

// Vérifie que la session Ads Manager peut lister/supprimer les images de la
// Creative Library : base dérivée de TIKTOK_ADSITE_UPLOAD_URL, cookie ads et
// identifiant d'annonceur.
export function adsManagerCleanupConfig() {
  const ads = config.tiktok?.adSite || {};
  const missing = [];
  if (!ads.uploadUrl) missing.push("TIKTOK_ADSITE_UPLOAD_URL");
  if (!ads.cookie) missing.push("TIKTOK_ADSITE_COOKIE");
  if (!ads.advertiserId) missing.push("TIKTOK_ADSITE_ADVERTISER_ID");
  if (!ads.csrfToken) missing.push("csrftoken (TIKTOK_ADSITE_CSRF_TOKEN ou cookie TIKTOK_ADSITE_COOKIE)");
  return { configured: missing.length === 0, missing };
}

function adsManagerEndpoint(kind) {
  const ads = config.tiktok?.adSite || {};
  const base = ads.apiBase || ads.origin || "https://ads.tiktok.com";
  const override = kind === "delete" ? ads.deleteUrl : ads.listUrl;
  const path =
    kind === "delete"
      ? "/api/v3/i18n/material/image/delete/"
      : "/api/v4/i18n/statistics/op/material/asset/list/";
  let url;
  try {
    url = new URL(override || `${base}${path}`);
  } catch {
    url = new URL(path, base);
  }
  if (ads.advertiserId && !url.searchParams.has("aadvid")) {
    url.searchParams.set("aadvid", ads.advertiserId);
  }
  if (!url.searchParams.has("req_src")) url.searchParams.set("req_src", "ad_creation");
  return url.toString();
}

function adsManagerHeaders() {
  const ads = config.tiktok?.adSite || {};
  const origin = ads.origin || "https://ads.tiktok.com";
  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
    "cache-control": "no-cache",
    pragma: "no-cache",
    "content-type": "application/json",
    origin,
    referer:
      ads.referer ||
      `${origin}/i18n/creative-library/own/image${
        ads.advertiserId ? `?aadvid=${encodeURIComponent(ads.advertiserId)}` : ""
      }`,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  };
  if (ads.cookie) headers.cookie = ads.cookie;
  if (ads.csrfToken) headers["x-csrftoken"] = ads.csrfToken;
  if (ads.accessToken) headers["access-token"] = ads.accessToken;
  return headers;
}

// Appel JSON à l'API Creative Library d'Ads Manager avec essais espacés
// (code 10009, HTTP 429/5xx, réseau). Les erreurs de session/permission ne
// sont pas retentées.
async function adsManagerRequest(kind, { body, label }) {
  const ads = config.tiktok?.adSite || {};
  const url = adsManagerEndpoint(kind);
  const retryDelays = Array.isArray(ads.retryDelaysMs) ? ads.retryDelaysMs : [];
  for (let attempt = 1; ; attempt++) {
    let response;
    let text = "";
    try {
      response = await fetch(url, {
        method: kind === "delete" || kind === "list" ? "POST" : "GET",
        headers: adsManagerHeaders(),
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      const error = makeError(
        timedOut
          ? `Ads Manager (${label}) : TikTok n'a pas répondu à temps (timeout).`
          : `Ads Manager (${label}) : erreur réseau (${err?.message || "connexion impossible"}).`,
        { temporary: true, kind: timedOut ? "timeout" : "network" }
      );
      if (attempt <= retryDelays.length) {
        await sleep(retryDelays[attempt - 1]);
        continue;
      }
      throw error;
    }
    try {
      text = await response.text();
    } catch (err) {
      const error = makeError(
        `Ads Manager (${label}) : réponse interrompue (${err?.message || "erreur réseau"}).`,
        { temporary: true, kind: "network" }
      );
      if (attempt <= retryDelays.length) {
        await sleep(retryDelays[attempt - 1]);
        continue;
      }
      throw error;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (
        response.status === 401 ||
        response.status === 403 ||
        isSessionError(response.status, null, text.slice(0, 300))
      ) {
        throw makeError(
          `Session Ads Manager refusée ou expirée (${label}, HTTP ${response.status}). Copiez un nouveau cookie ads.tiktok.com dans TIKTOK_ADSITE_COOKIE, puis redémarrez le serveur.`,
          { session: true, kind: "session", httpStatus: response.status }
        );
      }
      if (isTemporaryStatus(response.status)) {
        const error = makeError(
          `Ads Manager (${label}) : réponse illisible (HTTP ${response.status}).`,
          { temporary: true, httpStatus: response.status, kind: "temporary" }
        );
        if (attempt <= retryDelays.length) {
          await sleep(retryDelays[attempt - 1]);
          continue;
        }
        throw error;
      }
      throw makeError(
        `Ads Manager (${label}) : réponse illisible (HTTP ${response.status}) : ${text.slice(0, 160)}`,
        { httpStatus: response.status, kind: "api" }
      );
    }
    const code = data?.code;
    const badCode = code !== undefined && code !== null && Number(code) !== 0;
    if (!response.ok || badCode) {
      const detail = data?.msg || data?.message || text.slice(0, 200);
      const permission = Number(code) === 40102 || /permission_statement_failure|KEY_OPERATOR_ERROR/i.test(text);
      if (isSessionError(response.status, code, detail) || permission) {
        throw makeError(
          `Session Ads Manager refusée ou expirée (${label}${Number.isFinite(Number(code)) ? `, code ${code}` : ""}) : ${detail || `HTTP ${response.status}`}. Copiez un nouveau cookie ads.tiktok.com dans TIKTOK_ADSITE_COOKIE, puis redémarrez le serveur.`,
          {
            session: true,
            kind: "session",
            code: Number.isFinite(Number(code)) ? Number(code) : null,
            httpStatus: Number.isFinite(response.status) ? response.status : null,
          }
        );
      }
      const rateLimited =
        Number(code) === 10009 ||
        response.status === 429 ||
        /please wait|rate limit|too many requests/i.test(String(detail || ""));
      const temporary =
        rateLimited ||
        isTemporaryStatus(response.status) ||
        isTemporaryDetail(detail);
      const error = makeError(
        `Ads Manager a refusé ${label} (HTTP ${response.status}, code ${code ?? "?"}) : ${detail}`,
        {
          temporary,
          rateLimited,
          kind: rateLimited ? "rate-limit" : temporary ? "temporary" : "api",
          code: Number.isFinite(Number(code)) ? Number(code) : null,
          httpStatus: Number.isFinite(response.status) ? response.status : null,
        }
      );
      if (temporary && attempt <= retryDelays.length) {
        const waitMs = retryDelays[attempt - 1];
        console.warn(
          `[tiktok] Ads Manager (${label}) : ${rateLimited ? "limite 10009" : "erreur temporaire"}, nouvel essai dans ${Math.round(waitMs / 100) / 10} s.`
        );
        await sleep(waitMs);
        continue;
      }
      throw error;
    }
    return data;
  }
}

const CREATIVE_LIST_ARRAY_KEYS = [
  "table",
  "list",
  "materials",
  "material_infos",
  "image_list",
  "images",
  "items",
];

function creativeResponseRoots(payload) {
  const roots = [];
  const add = (value) => {
    if (value && typeof value === "object" && !Array.isArray(value) && !roots.includes(value)) {
      roots.push(value);
    }
  };
  add(payload);
  add(payload?.data);
  add(payload?.data?.data);
  add(payload?.result);
  add(payload?.result?.data);
  return roots;
}

function extractCreativeRows(payload) {
  for (const root of creativeResponseRoots(payload)) {
    for (const key of CREATIVE_LIST_ARRAY_KEYS) {
      if (Array.isArray(root[key])) return root[key];
    }
  }
  return [];
}

function extractCreativeTotal(payload) {
  for (const root of creativeResponseRoots(payload)) {
    for (const holder of [root.pagination, root.page_info, root.pageInfo, root]) {
      if (!holder || typeof holder !== "object") continue;
      for (const key of ["total_count", "totalCount", "total"]) {
        const value = Number(holder[key]);
        if (Number.isFinite(value) && value >= 0) return value;
      }
    }
  }
  return null;
}

function creativeImageFromRow(row) {
  if (!row || typeof row !== "object") return null;
  const rawId = row.image_material_id ?? row.material_id ?? row.mid ?? row.id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === "") return null;
  let info = row.image_info;
  if (typeof info === "string") {
    try {
      info = JSON.parse(info);
    } catch {
      info = null;
    }
  }
  const rawWebUri =
    (info && typeof info === "object" ? info.web_uri || info.web_uri_v2 || info.uri : null) ||
    row.web_uri ||
    row.webUri ||
    row.image_uri ||
    "";
  const imageUrl =
    (info && typeof info === "object" && typeof info.url === "string" ? info.url : "") ||
    (typeof row.image_url === "string" ? row.image_url : "");
  const name = row.material_name || row.image_name || row.name || "";
  return {
    id: String(rawId).trim(),
    name: String(name || "").trim(),
    webUri: normalizeAdSiteWebUri(rawWebUri || imageUrl),
    imageUrl,
    source: row.material_source ?? null,
  };
}

// Liste toutes les images de la Creative Library TikTok Ads en paginant
// lentement (petites pages, pause entre pages, nouvel essai sur 10009).
export async function listAdSiteCreativeLibrary({ onPage } = {}) {
  const status = adsManagerCleanupConfig();
  if (!status.configured) {
    throw makeError(
      `Session Ads Manager non configurée : ${status.missing.join(", ")} manquant(s).`,
      { kind: "config" }
    );
  }
  const ads = config.tiktok?.adSite || {};
  const pageSize = Math.max(1, Number(ads.listPageSize) || 20);
  const delayMs = Math.max(0, Number(ads.listDelayMs) || 0);
  const maxPages = Math.max(1, Number(ads.listMaxPages) || 500);
  const images = [];
  const seen = new Set();
  let total = null;
  let pagesRead = 0;
  let truncated = false;
  const today = new Date().toISOString().slice(0, 10);
  for (let page = 1; page <= maxPages; page++) {
    const body = {
      common_req: {
        dimensions: ["image_material_id"],
        metrics: [
          "material_name",
          "image_info",
          "image_material_id",
          "permission_type",
          "material_source",
          "is_linked_shoppable_content",
        ],
        filters: [
          {
            field: "material_source_alias",
            filter_type: 10,
            in_field_values: ["126", "127", "147", "148"],
          },
          { field: "opt_status", filter_type: 10, in_field_values: ["1"] },
          { field: "material_platform", filter_type: 0, in_field_values: ["1"] },
        ],
        page,
        page_size: pageSize,
        st: "2000-01-01",
        et: today,
        lifetime: 2,
        sort_stat: "create_time",
        sort_order: 1,
      },
      report_id: "asset_material",
    };
    const payload = await adsManagerRequest("list", {
      body,
      label: "la liste des images de la Creative Library",
    });
    pagesRead = page;
    const rows = extractCreativeRows(payload);
    const pageTotal = extractCreativeTotal(payload);
    if (pageTotal !== null) total = pageTotal;
    let added = 0;
    for (const row of rows) {
      const image = creativeImageFromRow(row);
      if (!image || seen.has(image.id)) continue;
      seen.add(image.id);
      images.push(image);
      added += 1;
    }
    try {
      onPage?.({ page, pagesRead, total, fetched: images.length });
    } catch {
      // un observateur défaillant ne doit pas interrompre la lecture
    }
    if (rows.length === 0 || added === 0) break;
    if (total !== null && images.length >= total) break;
    if (total === null && rows.length < pageSize) break;
    if (page >= maxPages) {
      truncated = true;
      break;
    }
    if (delayMs > 0) await sleep(delayMs);
  }
  if (total !== null && images.length < total && pagesRead >= maxPages) truncated = true;
  return { images, total: total !== null ? total : images.length, pagesRead, truncated };
}

// Supprime un lot d'images de la Creative Library TikTok Ads. L'appel réel
// capturé dans la Creative Library actuelle est POST
// /api/v3/i18n/material/image/delete/ avec le corps JSON { ids: [material_id] }.
export async function deleteAdSiteCreativeBatch(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  if (list.length === 0) return { deleted: 0 };
  await adsManagerRequest("delete", {
    body: { ids: list },
    label: `la suppression de ${list.length} image(s) de la Creative Library`,
  });
  return { deleted: list.length };
}

function todayIso() {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Fenêtre de dates transmise à la liste TikTok (st/et) : le jour d'envoi des
// segments du média, avec une marge d'un jour de chaque côté (fuseaux et
// conversions qui passent minuit). Les images d'un ancien média peuvent ainsi
// être retrouvées sans parcourir toute la bibliothèque.
function dateRangeBounds(dateRange) {
  if (!DATE_ONLY_RE.test(String(dateRange?.st || "")) || !DATE_ONLY_RE.test(String(dateRange?.et || ""))) {
    return null;
  }
  const start = Date.parse(`${dateRange.st}T00:00:00Z`);
  const end = Date.parse(`${dateRange.et}T23:59:59Z`);
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : null;
}

// Date de création d'une image TikTok (champ base_info.create_time), en ms.
// Accepte un nombre (secondes ou millisecondes) ou une date texte.
function createTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) return createTimeMs(Number(trimmed));
  const normalized = trimmed.includes("T") ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

// Empreinte d'une page pour repérer une pagination qui ne progresse pas
// (mêmes images renvoyées à chaque page).
function pageSignature(infos) {
  if (!Array.isArray(infos) || infos.length === 0) return null;
  const ids = infos.map((info) => {
    const base = info?.base_info || {};
    return String(base.file_id ?? base.web_uri ?? base.material_name ?? "");
  });
  return `${infos.length}:${ids.join("|")}`;
}

function listMaterials(page, { signal, dateRange } = {}) {
  const st = DATE_ONLY_RE.test(String(dateRange?.st || "")) ? dateRange.st : "2020-01-01";
  const et = DATE_ONLY_RE.test(String(dateRange?.et || "")) ? dateRange.et : todayIso();
  return postApi(
    `/list/?org_id=${orgParam()}&call_platform=library`,
    {
      signal,
      json: {
        m_type: 2,
        metrics: [],
        is_lifetime: 0,
        st,
        et,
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
  ).then((data) => {
    const infos = Array.isArray(data?.material_infos) ? data.material_infos : [];
    // Certaines réponses TikTok annoncent le total de la bibliothèque : il
    // permet d'arrêter la lecture dès que toutes les images sont connues.
    const candidates = [data?.total, data?.total_count, data?.totalCount, data?.pagination?.total];
    let total = null;
    for (const value of candidates) {
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0) {
        total = Math.floor(number);
        break;
      }
    }
    return { infos, total };
  });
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
  loadUrlCacheFromDisk();
  const previous = urlCache.get(image.webUri);
  const expires = expiresAt(image.imageUrl);
  urlCache.set(image.webUri, { url: image.imageUrl, expiresAt: expires });
  if (!previous || previous.url !== image.imageUrl || expires > previous.expiresAt + 60_000) {
    scheduleUrlCacheSave();
  }
}
// Liste les images de la bibliothèque de matériaux (20 pages maximum par
// défaut ; maxPages permet une lecture plus profonde si besoin). Les pages
// sont lues par le même parcours borné que la recherche ciblée (1 à la fois
// et pause de 250 ms par défaut pour éviter le code 10009 ; réglables avec
// TIKTOK_SCAN_PAGE_CONCURRENCY et TIKTOK_SCAN_PAGE_DELAY_MS) et traitées dans
// l'ordre : une page incomplète termine la lecture. Le résultat est identique
// à une lecture séquentielle.
export async function listLibrary({
  maxPages = MAX_PAGES,
  signal = null,
  onProgress = null,
  pageDelayMs = undefined,
  concurrency = undefined,
  onScanDone = null,
} = {}) {
  const images = [];
  const limit = Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : MAX_PAGES;
  let pagesRead = 0;
  const scan = await scanLibraryPages({
    startPage: 1,
    limit,
    concurrency:
      Number.isFinite(concurrency) && concurrency > 0
        ? Math.floor(concurrency)
        : config.tiktokScanPageConcurrency,
    pageDelayMs: Number.isFinite(pageDelayMs) ? pageDelayMs : config.tiktokScanPageDelayMs,
    signal,
    onPage: (infos, pageNumber) => {
      pagesRead += 1;
      for (const info of infos) {
        const image = imageFromInfo(info);
        if (image) {
          // La lecture de la bibliothèque remplit aussi le cache d'URLs :
          // les vidéos récentes se lisent sans aucun appel TikTok en plus.
          cacheImageUrl(image);
          images.push(image);
        }
      }
      if (typeof onProgress === "function") {
        try {
          onProgress({ pages: pagesRead, page: pageNumber, images: images.length });
        } catch {
          // progression facultative
        }
      }
    },
  });
  if (typeof onScanDone === "function") {
    try {
      onScanDone(scan);
    } catch {
      // observateur facultatif
    }
  }
  return images;
}

// Un seul scan de bibliothèque TikTok à la fois : lecture publique,
// préchargement du player, réparation, recherche de segments, lecture de la
// bibliothèque et battement de cœur passent tous par cette file. Les scans
// suivants attendent la fin du scan en cours (ou leur propre délai).
let activeScanRelease = null;
const scanWaiters = [];
function releaseScanSlot() {
  const next = scanWaiters.shift();
  if (next) {
    next.cleanup();
    next.resolve(releaseScanSlot);
  } else {
    activeScanRelease = null;
  }
}
function acquireScanSlot(signal) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!activeScanRelease) {
    activeScanRelease = releaseScanSlot;
    return Promise.resolve(activeScanRelease);
  }
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      const index = scanWaiters.indexOf(waiter);
      if (index >= 0) scanWaiters.splice(index, 1);
      settled = true;
      waiter.cleanup();
      resolve(null);
    };
    const waiter = {
      resolve: (release) => {
        if (settled) return;
        settled = true;
        resolve(release);
      },
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    scanWaiters.push(waiter);
  });
}

function emptyScanResult() {
  return {
    scannedPages: 0,
    lastProcessedPage: 0,
    endOfLibrary: null,
    truncated: false,
    duplicatePage: null,
    duplicateOfPage: null,
    total: null,
    stoppedByTotal: false,
  };
}

// Parcours de pages de la bibliothèque TikTok, de startPage à limit. Par défaut
// une seule page à la fois avec une petite pause entre deux pages (lecture
// séquentielle pour ne pas déclencher le code 10009). L'option
// TIKTOK_SCAN_PAGE_CONCURRENCY reste disponible pour les tests ou un réglage
// explicite. Les pages sont traitées dans l'ordre croissant et le parcours
// s'arrête dès que shouldStop() est vrai, qu'une page incomplète marque la fin
// de la bibliothèque, qu'un refus 10009 survient ou que signal est annulé.
const SCAN_PAGE_CONCURRENCY_MAX = 16;
async function scanLibraryPages({
  startPage = 1,
  limit = MAX_LOOKUP_PAGES,
  maxPages = 0,
  concurrency = config.tiktokScanPageConcurrency,
  pageDelayMs = config.tiktokScanPageDelayMs,
  signal = null,
  shouldStop = () => false,
  onPage = () => {},
  dateRange = null,
} = {}) {
  const first = Math.max(1, Math.floor(Number(startPage)) || 1);
  const lastLimit = Math.max(first - 1, Math.floor(Number(limit)) || 0);
  const pageCap = Math.max(0, Math.floor(Number(maxPages)) || 0);
  const last = pageCap > 0 ? Math.min(lastLimit, first + pageCap - 1) : lastLimit;
  const cappedByMaxPages = last < lastLimit;
  const totalPages = last - first + 1;
  if (totalPages <= 0) return emptyScanResult();
  const preBlocked = blockedByRateLimitError();
  if (preBlocked) throw preBlocked;
  const releaseSlot = await acquireScanSlot(signal);
  if (!releaseSlot) return emptyScanResult();
  // Contrôleur local : annulé par le délai global (signal) ou par une erreur
  // d'une page, ce qui libère les autres requêtes en cours.
  const local = new AbortController();
  try {
    const afterWaitBlocked = blockedByRateLimitError();
    if (afterWaitBlocked) throw afterWaitBlocked;
    const maxWorkers = Math.max(
      1,
      Math.min(SCAN_PAGE_CONCURRENCY_MAX, Math.floor(Number(concurrency)) || 1)
    );
    const delayMs = Number.isFinite(Number(pageDelayMs))
      ? Math.max(0, Math.floor(Number(pageDelayMs)))
      : 0;
    const abortLocal = () => local.abort();
    if (signal) {
      if (signal.aborted) local.abort();
      else signal.addEventListener("abort", abortLocal, { once: true });
    }
    const pendingPages = new Map(); // page -> infos, en attente d'ordre croissant
    let nextPage = first;
    let processPage = first;
    let endOfLibrary = null; // première page incomplète (< PAGE_SIZE)
    let scannedPages = 0;
    let lastProcessedPage = 0; // dernière page traitée dans l'ordre croissant
    let failure = null;
    let duplicatePage = null;
    let duplicateOfPage = null;
    let knownTotal = null; // total annoncé par TikTok, s'il est présent
    let itemsSeen = 0;
    let stoppedByTotal = false;
    const seenSignatures = new Map(); // empreinte -> première page qui l'a renvoyée

    const stop = () =>
      local.signal.aborted || failure !== null || duplicatePage !== null || shouldStop();
    // Traite les pages dès qu'elles sont disponibles dans l'ordre croissant :
    // une page incomplète termine la lecture, et les pages suivantes déjà
    // demandées sont ignorées. Une page identique à une page déjà lue (curseur
    // bloqué) arrête aussi le parcours au lieu de relire la même page 1000 fois.
    const drain = () => {
      while (processPage <= last && pendingPages.has(processPage)) {
        const infos = pendingPages.get(processPage);
        pendingPages.delete(processPage);
        const signature = pageSignature(infos);
        if (signature !== null && seenSignatures.has(signature)) {
          duplicatePage = processPage;
          duplicateOfPage = seenSignatures.get(signature);
          pendingPages.clear();
          break;
        }
        if (signature !== null) seenSignatures.set(signature, processPage);
        scannedPages++;
        lastProcessedPage = processPage;
        try {
          onPage(infos, processPage);
        } catch (err) {
          failure = failure || err;
          local.abort();
          return;
        }
        if (infos.length < PAGE_SIZE) {
          endOfLibrary = processPage;
          pendingPages.clear();
          break;
        }
        itemsSeen += infos.length;
        if (knownTotal !== null && knownTotal > 0 && itemsSeen >= knownTotal) {
          // Toutes les images annoncées par TikTok sont connues : inutile de
          // demander les pages suivantes.
          stoppedByTotal = true;
          endOfLibrary = processPage;
          pendingPages.clear();
          break;
        }
        processPage++;
        if (stop()) break;
      }
    };

    const worker = async () => {
      let fetchedAny = false;
      for (;;) {
        if (stop()) return;
        if (nextPage > last) return;
        if (endOfLibrary !== null && nextPage >= endOfLibrary) return;
        const blockedNow = blockedByRateLimitError();
        if (blockedNow) {
          failure = failure || blockedNow;
          local.abort();
          return;
        }
        if (fetchedAny && delayMs > 0) {
          await sleepAbortable(delayMs, local.signal);
          if (stop()) return;
        }
        const pageNumber = nextPage++;
        let infos;
        try {
          const pageData = await listMaterials(pageNumber, {
            signal: local.signal,
            dateRange,
          });
          infos = Array.isArray(pageData?.infos)
            ? pageData.infos
            : Array.isArray(pageData)
              ? pageData
              : [];
          if (Number.isFinite(pageData?.total)) knownTotal = pageData.total;
          noteTikTokListSuccess();
        } catch (err) {
          // Annulation (délai global ou autre page en échec) : rien à signaler.
          if (local.signal.aborted) return;
          if (isRateLimitError(err)) {
            failure = failure || registerRateLimit(err);
          } else {
            failure = failure || err;
          }
          local.abort();
          return;
        }
        fetchedAny = true;
        if (stop()) return;
        // Page située après la fin de la bibliothèque déjà connue : inutile.
        if (endOfLibrary !== null && pageNumber > endOfLibrary) continue;
        if (infos.length < PAGE_SIZE && (endOfLibrary === null || pageNumber < endOfLibrary)) {
          endOfLibrary = pageNumber;
        }
        pendingPages.set(pageNumber, infos);
        drain();
      }
    };

    try {
      const workers = Math.min(maxWorkers, totalPages);
      await Promise.all(Array.from({ length: workers }, () => worker()));
    } finally {
      if (signal) signal.removeEventListener("abort", abortLocal);
    }
    if (failure) {
      failure.scanProgress = {
        scannedPages,
        lastProcessedPage,
        endOfLibrary,
        duplicatePage,
        duplicateOfPage,
      };
      throw failure;
    }
    const truncated =
      endOfLibrary === null &&
      scannedPages >= totalPages &&
      duplicatePage === null &&
      !shouldStop() &&
      !signal?.aborted &&
      !cappedByMaxPages;
    return {
      scannedPages,
      lastProcessedPage,
      endOfLibrary,
      truncated,
      duplicatePage,
      duplicateOfPage,
      total: knownTotal,
      stoppedByTotal,
    };
  } finally {
    // Après une annulation (délai global atteint), la requête HTTP en cours
    // peut encore être traitée quelques millisecondes côté TikTok : on laisse
    // un court délai avant de libérer le verrou pour que deux parcours ne se
    // chevauchent jamais, même à la milliseconde près.
    if (local.signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    releaseSlot();
  }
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
  timeoutMs = config.tiktokScanTimeoutMs,
  concurrency = config.tiktokScanPageConcurrency,
  dateRange = null,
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
    return {
      images,
      byName,
      byFileId,
      byWebUri,
      scannedPages: 0,
      rawItems: 0,
      imagesParsed: 0,
      truncated: false,
      timedOut: false,
      emptyLibrary: false,
      shapeIssue: null,
      duplicatePage: null,
      duplicateOfPage: null,
    };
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
  // Délai global du scan : un arrêt propre rend la main au player (au lieu de
  // garder une recherche en attente pendant plusieurs minutes sur un petit
  // serveur). Les pages déjà lues restent utiles (cache d'URLs rempli).
  let timedOut = false;
  let duplicatePage = null;
  let duplicateOfPage = null;
  let rawItems = 0;
  let imagesParsed = 0;
  let shapeIssue = null;

  if (!seedComplete && foundTotal < wantedTotal) {
    const deadline =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const controller = new AbortController();
    let timer = null;
    if (Number.isFinite(deadline)) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.max(0, deadline - Date.now()));
      timer.unref?.();
    }
    try {
      const scan = await scanLibraryPages({
        startPage,
        limit,
        concurrency,
        signal: controller.signal,
        dateRange,
        shouldStop: () =>
          foundTotal >= wantedTotal || Date.now() >= deadline || Boolean(shapeIssue),
        onPage: (infos) => {
          rawItems += infos.length;
          let parsedHere = 0;
          for (const info of infos) {
            const image = imageFromInfo(info);
            if (!image) continue;
            parsedHere += 1;
            cacheImageUrl(image);
            consider(image);
          }
          imagesParsed += parsedHere;
          if (infos.length > 0 && parsedHere === 0 && !shapeIssue) {
            shapeIssue = `réponse TikTok incomplète : ${infos.length} élément(s) reçu(s) sans image exploitable (champs base_info.file_id absents ?)`;
          }
        },
      });
      scannedPages = scan.scannedPages;
      truncated = scan.truncated;
      duplicatePage = scan.duplicatePage;
      duplicateOfPage = scan.duplicateOfPage;
      if (
        foundTotal < wantedTotal &&
        (controller.signal.aborted || Date.now() >= deadline)
      ) {
        timedOut = true;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    images,
    byName,
    byFileId,
    byWebUri,
    scannedPages,
    rawItems,
    imagesParsed,
    truncated,
    timedOut,
    emptyLibrary: scannedPages > 0 && rawItems === 0,
    shapeIssue,
    duplicatePage,
    duplicateOfPage,
  };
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
  // Le scan catalogue continu a la priorité sur le verrou de lecture : une
  // relecture complète de la bibliothèque (445 pages, ~2 min) prendrait le
  // verrou entre deux passages et affamerait le scan. Elle reprendra après.
  if (catalogSweep.running) return null;
  if (libraryCache.pending) return libraryCache.pending.catch(() => null);
  if (getScanRateLimitState().blocked) return null;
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

// ---------- Résolution des URLs signées (partagée, en arrière-plan) ----------

// Un seul travail de lecture TikTok à la fois, partagé par tous les appelants :
// un film, trois tentatives du player ou deux films ne lancent jamais plusieurs
// scans concurrents de la bibliothèque. Chaque page lue remplit le cache d'URLs.
// Les pages sont demandées en parallèle (même parcours borné que la recherche
// par nom) et la lecture s'arrête dès que toutes les URLs demandées sont trouvées.
const urlPending = new Map(); // web_uri -> { waiters: [{ resolve(url|null), passive }] }
const urlScopes = new Map(); // web_uri -> { st, et } (jour d'envoi du média)
const urlScanKeys = new Map(); // web_uri -> clé du média (job.id) pour reprendre son scan
// Curseur du balayage général partagé par toute la bibliothèque : il avance
// d'un essai à l'autre (et survit aux résolutions réussies des autres médias).
const GENERAL_SWEEP_CURSOR_KEY = "__library_sweep__";
let urlWorker = null;
// Scan complet du catalogue TikTok en arrière-plan : contrairement au
// balayage déclenché par une requête du player, il enchaîne les passages
// (TIKTOK_CATALOG_SWEEP_PAGES pages au plus, 6 par défaut, avec une pause
// confortable TIKTOK_CATALOG_SWEEP_PAUSE_MS entre deux) uniquement quand le
// bouton Scan manuel est pressé ou qu'une lecture/réparation/rafraîchissement
// a besoin d'URLs manquantes. L'état est conservé en mémoire : quitter le
// Dashboard ou recharger la page ne l'interrompt pas.
const CATALOG_SWEEP_DISAPPEARED_TTL_MS = 30 * 60_000;
const CATALOG_SWEEP_COVERAGE_TTL_MS = 24 * 3600_000;
const sweepDisappeared = new Map(); // web_uri -> expiration (absent après couverture complète)
const catalogSweep = {
  running: false,
  done: false,
  reason: null,
  startedAt: 0,
  finishedAt: 0,
  passes: 0,
  pagesRead: 0,
  passPages: 0,
  passFrom: null,
  passTo: null,
  lastPage: 0,
  cursor: 1,
  libraryComplete: false,
  coverageAt: 0,
  truncated: false,
  totalSegments: 0,
  resolvedSegments: 0,
  remainingSegments: 0,
  media: [],
  namedById: new Map(),
  lastError: null,
  pausedUntil: 0,
  pauseReason: null,
  lastPassAt: 0,
  lastPassPages: 0,
  lastPassMatched: 0,
  lastPassImages: 0,
  stallCursor: 0,
  stallCount: 0,
  endRefusedPage: 0,
  getTargets: null,
  timer: null,
};
let lastUrlWorkerSummary = null;
// Curseur de page par passage : un scan interrompu par le délai global reprend
// à la page suivante au lieu de relire les 100 premières pages à chaque essai.
// Les entrées expirent après 30 min sans utilisation et la table est bornée.
const SCAN_CURSOR_TTL_MS = 30 * 60_000;
const SCAN_CURSOR_MAX = 200;
const SCAN_CURSORS_FILE = path.join(config.dataDir, "data", "scan-cursors.json");
const scanCursors = new Map(); // clé -> { nextPage, updatedAt, exhaustedAt }
let scanCursorsLoaded = false;

// Le curseur général (et les curseurs par média utiles) sont rangés sur
// disque dans DATA_DIR : un redémarrage reprend au curseur au lieu de relire
// les 200 premières pages. Le curseur général ne périme pas avec le TTL
// mémoire (30 min) : une reprise le lendemain doit continuer au bon endroit.
function loadScanCursorsFromDisk() {
  if (scanCursorsLoaded) return;
  scanCursorsLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(SCAN_CURSORS_FILE, "utf8"));
    const entries = raw && typeof raw === "object" ? raw.cursors || raw : null;
    if (!entries || typeof entries !== "object") return;
    const now = Date.now();
    const loaded = [];
    for (const [key, entry] of Object.entries(entries)) {
      if (!key || !entry || typeof entry !== "object") continue;
      const nextPage = Math.floor(Number(entry.nextPage));
      if (!Number.isFinite(nextPage) || nextPage < 1 || nextPage > MAX_LOOKUP_PAGES) continue;
      const exhaustedAt = Number.isFinite(Number(entry.exhaustedAt))
        ? Math.max(0, Number(entry.exhaustedAt))
        : 0;
      loaded.push([key, { nextPage, exhaustedAt, updatedAt: now }]);
    }
    const general = loaded.filter(([key]) => key === GENERAL_SWEEP_CURSOR_KEY);
    const others = loaded.filter(([key]) => key !== GENERAL_SWEEP_CURSOR_KEY);
    const kept = others.slice(-(SCAN_CURSOR_MAX - 1));
    for (const [key, entry] of [...kept, ...general]) {
      scanCursors.delete(key);
      scanCursors.set(key, entry);
    }
  } catch {
    // Absent ou illisible : le curseur repart de la page 1.
  }
}

function isCursorExpired(key, entry, now = Date.now()) {
  if (!entry) return true;
  if (key === GENERAL_SWEEP_CURSOR_KEY) return false;
  return now - entry.updatedAt > SCAN_CURSOR_TTL_MS;
}

function saveScanCursorsToDisk() {
  try {
    const now = Date.now();
    const cursors = {};
    for (const [key, entry] of scanCursors) {
      if (!entry || isCursorExpired(key, entry, now)) continue;
      cursors[key] = {
        nextPage: entry.nextPage,
        exhaustedAt: entry.exhaustedAt || 0,
        updatedAt: entry.updatedAt || now,
      };
    }
    const dir = path.dirname(SCAN_CURSORS_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${SCAN_CURSORS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: 1, savedAt: now, cursors }),
      { encoding: "utf8", mode: 0o600 }
    );
    fs.renameSync(tmp, SCAN_CURSORS_FILE);
  } catch {
    // Persistance facultative : une erreur d'écriture ne casse pas le scan.
  }
}
// Après un scan sans résultat pour une URL, on attend avant de relancer un
// scan complet de la bibliothèque : le player réessaie toutes les 1 à 3 s et
// un contenu dont les images n'existent plus ne doit pas provoquer 750 appels
// TikTok par essai.
const URL_SCAN_FAILED_COOLDOWN_MS = 30_000;
const urlFailedAt = new Map(); // web_uri -> date du dernier échec
// Dernier bilan de la résolution d'URLs (pour les messages d'erreur et les
// journaux) : nombre de pages lues, délai dépassé, erreur TikTok réelle.
const urlScanState = {
  at: 0,
  requested: 0,
  missing: 0,
  matched: 0,
  scannedPages: 0,
  rawItems: 0,
  images: 0,
  withWebUri: 0,
  withImageUrl: 0,
  truncated: false,
  timedOut: false,
  error: null,
  duplicatePage: null,
  duplicateOfPage: null,
  emptyLibrary: false,
  shapeIssue: null,
  scopeSt: null,
  scopeEt: null,
  scopeIgnored: false,
  scopeEmpty: false,
  rateLimitedUntil: 0,
  rateLimited: false,
};
export function getUrlResolutionState() {
  const state = { ...urlScanState };
  const until = scanRateLimit.until;
  state.rateLimitedUntil = until;
  state.rateLimited = Date.now() < until;
  return state;
}

// Vrai si un scan partagé (lecture publique, préchargement, réparation ou
// battement de cœur) est en cours ou si des URLs attendent encore leur tour.
export function isUrlResolutionBusy() {
  return Boolean(urlWorker || urlPending.size > 0);
}

function cachedImageUrl(uri, now = Date.now()) {
  const cached = urlCache.get(uri);
  if (cached && Number.isFinite(cached.expiresAt) && cached.expiresAt > now) return cached.url;
  return null;
}

// Instantané des URLs signées encore valides pour une liste de web_uri :
// utilisé pour choisir les médias dont le lien expire le plus tôt et pour
// pouvoir remettre les anciennes URLs si un rafraîchissement échoue.
export function snapshotCachedUrls(webUris) {
  pruneUrlCache();
  const now = Date.now();
  const result = new Map();
  for (const raw of Array.isArray(webUris) ? webUris : []) {
    const uri = String(raw || "");
    if (!uri) continue;
    const entry = urlCache.get(uri);
    if (entry && Number.isFinite(entry.expiresAt) && entry.expiresAt > now) {
      result.set(uri, { url: entry.url, expiresAt: entry.expiresAt });
    }
  }
  return result;
}

// Retire les URLs en mémoire pour forcer une nouvelle résolution (le cache
// disque n'est pas modifié tant qu'aucune nouvelle URL n'est trouvée) et
// oublie un éventuel délai après échec pour ces URLs.
export function invalidateImageUrls(webUris) {
  loadUrlCacheFromDisk();
  for (const raw of Array.isArray(webUris) ? webUris : []) {
    const uri = String(raw || "");
    if (!uri) continue;
    urlCache.delete(uri);
    urlFailedAt.delete(uri);
  }
}

// Remet les anciennes URLs encore valides après un rafraîchissement en échec,
// sans écraser une URL fraîche qui aurait déjà été trouvée pour le même uri.
export function restoreCachedUrls(entries) {
  if (!entries) return;
  loadUrlCacheFromDisk();
  const now = Date.now();
  const list = entries instanceof Map ? entries.entries() : Object.entries(entries);
  for (const [uri, entry] of list) {
    if (!uri || !entry || typeof entry.url !== "string") continue;
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) continue;
    if (urlCache.has(uri)) continue;
    urlCache.set(uri, { url: entry.url, expiresAt: entry.expiresAt });
  }
}

function getScanCursor(key) {
  loadScanCursorsFromDisk();
  const now = Date.now();
  const entry = scanCursors.get(key);
  if (isCursorExpired(key, entry, now)) {
    return { nextPage: 1, updatedAt: now, exhaustedAt: 0 };
  }
  return { ...entry };
}

function saveScanCursor(key, patch) {
  loadScanCursorsFromDisk();
  const now = Date.now();
  const previous = scanCursors.get(key);
  const next = {
    nextPage: 1,
    exhaustedAt: 0,
    ...(previous && !isCursorExpired(key, previous, now) ? previous : {}),
    ...patch,
    updatedAt: now,
  };
  scanCursors.delete(key);
  scanCursors.set(key, next);
  while (scanCursors.size > SCAN_CURSOR_MAX) {
    scanCursors.delete(scanCursors.keys().next().value);
  }
  saveScanCursorsToDisk();
  return next;
}

function pendingMediaKeys() {
  const keys = new Set();
  for (const uri of urlPending.keys()) {
    keys.add(urlScanKeys.get(uri) || "global");
  }
  return [...keys];
}

function hasPendingForKey(scanKey) {
  for (const uri of urlPending.keys()) {
    if ((urlScanKeys.get(uri) || "global") === scanKey) return true;
  }
  return false;
}

// Une fois toutes les URLs d'un média trouvées, ses propres curseurs
// repartent de la page 1 pour un futur rafraîchissement ; le curseur du
// balayage général de la bibliothèque, lui, est conservé.
function resetMediaCursors(scanKey) {
  if (!scanKey) return;
  loadScanCursorsFromDisk();
  let changed = scanCursors.delete(`g:${scanKey}`);
  for (const key of [...scanCursors.keys()]) {
    if (key.startsWith(`t:${scanKey}:`)) {
      scanCursors.delete(key);
      changed = true;
    }
  }
  if (changed) saveScanCursorsToDisk();
}

function shortSweepId(id) {
  return String(id || "").slice(0, 8);
}

export function getCatalogSweepState() {
  const now = Date.now();
  const rate = getScanRateLimitState();
  const rateUntil = rate.blocked ? now + rate.remainingMs : 0;
  // Hors scan, une ancienne pause 10009 n'a plus lieu d'être affichée.
  const pausedUntil = catalogSweep.running
    ? Math.max(catalogSweep.pausedUntil || 0, rateUntil)
    : 0;
  const media = (catalogSweep.media || []).map((entry) => ({
    ...entry,
    shortId: shortSweepId(entry.id),
    namedImages: catalogSweep.namedById.get(entry.id)?.size || 0,
  }));
  const storedCursor = getScanCursor(GENERAL_SWEEP_CURSOR_KEY).nextPage;
  const liveCursor = Math.max(
    Number.isFinite(storedCursor) ? storedCursor : 1,
    (catalogSweep.passTo || 0) + 1
  );
  return {
    running: catalogSweep.running,
    done: catalogSweep.done,
    reason: catalogSweep.reason,
    startedAt: catalogSweep.startedAt,
    finishedAt: catalogSweep.finishedAt,
    passes: catalogSweep.passes,
    pagesRead: catalogSweep.pagesRead + (catalogSweep.running ? catalogSweep.passPages : 0),
    passPages: catalogSweep.passPages,
    passFrom: catalogSweep.passFrom,
    passTo: catalogSweep.passTo,
    lastPage: catalogSweep.lastPage,
    cursor: catalogSweep.running
      ? liveCursor
      : Math.max(
          1,
          Number.isFinite(Number(catalogSweep.startedAt ? catalogSweep.cursor : storedCursor))
            ? Number(catalogSweep.startedAt ? catalogSweep.cursor : storedCursor)
            : 1
        ),
    libraryComplete:
      catalogSweep.libraryComplete &&
      (!catalogSweep.coverageAt || now - catalogSweep.coverageAt < CATALOG_SWEEP_COVERAGE_TTL_MS),
    coverageAt: catalogSweep.coverageAt,
    endRefusedPage: catalogSweep.endRefusedPage || 0,
    truncated: catalogSweep.truncated,
    totalSegments: catalogSweep.totalSegments,
    resolvedSegments: catalogSweep.resolvedSegments,
    remainingSegments: catalogSweep.remainingSegments,
    media,
    lastError: catalogSweep.lastError,
    paused: pausedUntil > now,
    pausedUntil: pausedUntil > now ? pausedUntil : 0,
    pauseSeconds: pausedUntil > now ? Math.max(1, Math.ceil((pausedUntil - now) / 1000)) : 0,
    pauseReason:
      pausedUntil > now
        ? catalogSweep.pauseReason || "limite TikTok temporaire (code 10009)"
        : null,
    rateLimited: rate.blocked,
    lastPassAt: catalogSweep.lastPassAt,
    lastPassPages: catalogSweep.lastPassPages,
    lastPassMatched: catalogSweep.lastPassMatched,
    lastPassImages: catalogSweep.lastPassImages,
    updatedAt: now,
  };
}

// Recalcule la liste des médias à couvrir (fournie par le serveur) : chaque
// média apporte ses web_uri distants, sa fenêtre de dates et son nom lisible.
// Les URLs encore valides en cache sont comptées comme résolues.
function refreshCatalogTargets() {
  loadUrlCacheFromDisk();
  const provider = catalogSweep.getTargets;
  let raw = [];
  let providerError = null;
  if (typeof provider === "function") {
    try {
      const value = provider();
      raw = Array.isArray(value) ? value : [];
    } catch (err) {
      providerError = err?.message || String(err) || "liste des médias impossible";
    }
  }
  const now = Date.now();
  const media = [];
  const pending = [];
  let total = 0;
  let resolved = 0;
  let remaining = 0;
  for (const item of raw) {
    const id = String(item?.id ?? "").trim();
    const uris = [
      ...new Set((Array.isArray(item?.uris) ? item.uris : []).filter(Boolean).map(String)),
    ];
    if (!id || uris.length === 0) continue;
    const missing = [];
    let mediaResolved = 0;
    for (const uri of uris) {
      if (cachedImageUrl(uri, now)) mediaResolved += 1;
      else missing.push(uri);
    }
    total += uris.length;
    resolved += mediaResolved;
    remaining += missing.length;
    media.push({
      id,
      label: typeof item?.label === "string" && item.label.trim() ? item.label.trim() : null,
      total: uris.length,
      resolved: mediaResolved,
      remaining: missing.length,
    });
    const scope = normalizeDateScope(item?.scope);
    for (const uri of missing) pending.push({ uri, scanKey: id, scope });
  }
  catalogSweep.totalSegments = total;
  catalogSweep.resolvedSegments = resolved;
  catalogSweep.remainingSegments = remaining;
  catalogSweep.media = media;
  return { total, resolved, remaining, media, pending, providerError };
}

function ensureCatalogPending(pending) {
  const now = Date.now();
  for (const item of pending) {
    if (cachedImageUrl(item.uri, now)) continue;
    urlFailedAt.delete(item.uri);
    sweepDisappeared.delete(item.uri);
    let entry = urlPending.get(item.uri);
    if (!entry) {
      entry = { waiters: [] };
      urlPending.set(item.uri, entry);
    }
    if (item.scope && !urlScopes.get(item.uri)) urlScopes.set(item.uri, item.scope);
    if (!urlScanKeys.get(item.uri)) urlScanKeys.set(item.uri, item.scanKey || "global");
  }
}

function pendingNamedText(targets) {
  const parts = [];
  const pending = (targets.media || []).filter((entry) => entry.remaining > 0);
  for (const entry of pending.slice(0, 12)) {
    const named = catalogSweep.namedById.get(entry.id)?.size || 0;
    parts.push(`${shortSweepId(entry.id)} : ${named} image(s) nommée(s) vue(s)`);
  }
  if (pending.length > 12) parts.push(`… (+${pending.length - 12} média(s))`);
  return parts.join(" ; ");
}

function coverageNamedText(targets) {
  const pending = (targets.media || []).filter((entry) => entry.remaining > 0);
  const pagesRead = Number(catalogSweep.pagesRead) || 0;
  const pagesText = pagesRead > 0 ? ` sur les ${pagesRead} page(s) lues` : "";
  return pending
    .slice(0, 12)
    .map((entry) => {
      const named = catalogSweep.namedById.get(entry.id)?.size || 0;
      return `${shortSweepId(entry.id)} : ${named} image(s) nommée(s) vue(s)${pagesText} (${entry.total} segment(s), ${entry.remaining} introuvable(s))`;
    })
    .join(" ; ");
}

function finishCatalogSweep({
  success = false,
  coverage = false,
  error = null,
  refusedPage = null,
} = {}) {
  if (catalogSweep.timer) {
    clearTimeout(catalogSweep.timer);
    catalogSweep.timer = null;
  }
  const targets = refreshCatalogTargets();
  const allUris = [...urlPending.keys()];
  // Les attentes passives (rafraîchissement) ne sont jamais pénalisées.
  if (allUris.length > 0) cancelPassivePendingUrls(allUris);
  // Les attentes actives restantes sont closes avec le motif exact ; la
  // cooldown évite de relancer aussitôt un scan complet depuis le player.
  if (urlPending.size > 0) failPendingUrls();
  catalogSweep.running = false;
  catalogSweep.done = true;
  catalogSweep.finishedAt = Date.now();
  catalogSweep.passPages = 0;
  catalogSweep.pausedUntil = 0;
  catalogSweep.pauseReason = null;
  catalogSweep.stallCursor = 0;
  catalogSweep.stallCount = 0;
  if (coverage && !error) {
    catalogSweep.libraryComplete = true;
    catalogSweep.coverageAt = Date.now();
    if (refusedPage) {
      catalogSweep.endRefusedPage = refusedPage;
      // La page refusée > 1 prouve que les pages 1..refusedPage-1 ont déjà été
      // couvertes (curseur persistant), même si ce processus vient de démarrer
      // et n'a encore lu aucune page dans cette session.
      if (catalogSweep.pagesRead < refusedPage - 1) {
        catalogSweep.pagesRead = refusedPage - 1;
      }
    }
  }
  if (success || (coverage && !error && refusedPage)) catalogSweep.lastError = null;
  else if (error) catalogSweep.lastError = String(error);
  catalogSweep.cursor = getScanCursor(GENERAL_SWEEP_CURSOR_KEY).nextPage;
  if (coverage && !error && targets.remaining > 0) {
    const until = Date.now() + CATALOG_SWEEP_DISAPPEARED_TTL_MS;
    for (const item of targets.pending) sweepDisappeared.set(item.uri, until);
    for (const uri of allUris) sweepDisappeared.set(uri, until);
  }
  const reason = catalogSweep.reason || "auto";
  if (refusedPage) {
    console.warn(
      `[tiktok] scan catalogue (${reason}) : page ${refusedPage} refusée par TikTok (code 10009) : fin de bibliothèque atteinte (pages 1..${Math.max(0, refusedPage - 1)} lues, ${catalogSweep.pagesRead} page(s) lue(s), ${catalogSweep.passes} passage(s)).`
    );
  }
  if (success || targets.remaining === 0) {
    console.log(
      `[tiktok] scan catalogue (${reason}) terminé : tous les segments sont résolus (${catalogSweep.pagesRead} page(s) lue(s), ${catalogSweep.passes} passage(s)).`
    );
  } else if (coverage && !error) {
    const named = coverageNamedText(targets);
    console.warn(
      `[tiktok] scan catalogue (${reason}) terminé : couverture complète de la bibliothèque (${catalogSweep.pagesRead} page(s) lue(s)${catalogSweep.truncated ? ", limite de pagination atteinte" : ""}) ; ${targets.remaining} segment(s) restant(s) introuvable(s) sur ${targets.total}${named ? ` ; ${named}` : ""} : ces images ne sont plus dans la bibliothèque TikTok (disparues ou supprimées).`
    );
  } else if (error) {
    console.warn(
      `[tiktok] scan catalogue (${reason}) arrêté : ${catalogSweep.lastError} (${catalogSweep.pagesRead} page(s) lue(s), ${targets.remaining} segment(s) restant(s)).`
    );
  } else {
    console.log(
      `[tiktok] scan catalogue (${reason}) terminé : ${targets.remaining} segment(s) restant(s) sur ${targets.total} (${catalogSweep.pagesRead} page(s) lue(s)).`
    );
  }
}

function onCatalogWorkerFinished() {
  if (!catalogSweep.running) return;
  const summary = lastUrlWorkerSummary || {};
  lastUrlWorkerSummary = null;
  catalogSweep.passes += 1;
  catalogSweep.lastPassAt = Date.now();
  catalogSweep.pagesRead += Number(summary.pages) || 0;
  catalogSweep.lastPassPages = Number(summary.pages) || 0;
  catalogSweep.lastPassMatched = Number(summary.matched) || 0;
  catalogSweep.lastPassImages = Number(summary.images) || 0;
  if (summary.from != null) catalogSweep.passFrom = summary.from;
  if (summary.to != null && summary.to >= 1) {
    catalogSweep.passTo = summary.to;
    if (summary.to > catalogSweep.lastPage) catalogSweep.lastPage = summary.to;
  }
  catalogSweep.passPages = 0;
  if (summary.truncated) catalogSweep.truncated = true;
  const cursor = getScanCursor(GENERAL_SWEEP_CURSOR_KEY);
  catalogSweep.cursor = cursor.nextPage;
  const targets = refreshCatalogTargets();
  const named = pendingNamedText(targets);
  let range;
  if (
    Number(summary.pages) > 0 &&
    summary.from != null &&
    summary.to != null &&
    summary.to >= summary.from
  ) {
    range = `pages ${summary.from}..${summary.to} (${summary.pages} lue(s))`;
  } else if (summary.from != null) {
    range = `page ${summary.from} non lue`;
  } else {
    range = `${Number(summary.pages) || 0} page(s) lue(s)`;
  }
  const reason = catalogSweep.reason || "auto";
  console.log(
    `[tiktok] scan catalogue (${reason}) passage ${catalogSweep.passes} : ${range}, curseur suivant ${cursor.nextPage}, ${targets.remaining} segment(s) restant(s) sur ${targets.total}${
      Number(summary.matched) > 0 ? `, ${summary.matched} trouvé(s) ce passage` : ""
    }${named ? ` ; ${named}` : ""}.`
  );
  if (summary.errorMessage) catalogSweep.lastError = summary.errorMessage;
  else if (!summary.rateLimited) catalogSweep.lastError = null;
  const passPages = Number(summary.pages) || 0;
  if (passPages > 0) {
    catalogSweep.stallCursor = 0;
    catalogSweep.stallCount = 0;
  }
  if (summary.rateLimited) {
    // 10009 dès la première page du passage avec un curseur déjà au-delà de la
    // page 1 : la page est refusée, que les pages précédentes aient été lues
    // dans cette session ou avant un redémarrage (curseur persistant sur
    // disque). Ne pas dépendre de catalogSweep.pagesRead, remis à 0 au
    // démarrage d'un scan manuel neuf. Après quelques essais sans progresser
    // sur la même page, conclure fin de bibliothèque au lieu de boucler des
    // heures avec des pauses croissantes.
    const firstPage = Math.floor(Number(summary.from));
    const refusedPage = passPages === 0 && firstPage > 1 ? firstPage : 0;
    let stallLimit = 0;
    if (refusedPage > 0) {
      if (catalogSweep.stallCursor === refusedPage) catalogSweep.stallCount += 1;
      else {
        catalogSweep.stallCursor = refusedPage;
        catalogSweep.stallCount = 1;
      }
      stallLimit = Math.max(1, Math.floor(Number(config.tiktokCatalogSweepStallLimit)) || 3);
      if (catalogSweep.stallCount >= stallLimit) {
        const cursor = getScanCursor(GENERAL_SWEEP_CURSOR_KEY);
        saveScanCursor(GENERAL_SWEEP_CURSOR_KEY, {
          nextPage: cursor.nextPage,
          exhaustedAt: Date.now(),
        });
        finishCatalogSweep({ coverage: true, refusedPage });
        return;
      }
    }
    const rate = getScanRateLimitState();
    const waitMs = rate.blocked ? rate.remainingMs : 1000;
    catalogSweep.pausedUntil = Date.now() + waitMs;
    catalogSweep.pauseReason = "limite TikTok temporaire (code 10009)";
    const attemptText = refusedPage > 0 ? ` (page ${refusedPage} refusée, essai ${catalogSweep.stallCount}/${stallLimit})` : "";
    console.warn(
      `[tiktok] scan catalogue : limite TikTok 10009, pause de ${Math.max(1, Math.ceil(waitMs / 1000))} s avant reprise automatique${attemptText}.`
    );
    scheduleCatalogPass(waitMs + 250);
    return;
  }
  if (summary.errorMessage) {
    finishCatalogSweep({
      coverage: Boolean(summary.reachedEnd || summary.truncated),
      error: summary.errorMessage,
    });
    return;
  }
  if (targets.remaining === 0) {
    finishCatalogSweep({ success: true });
    return;
  }
  if (summary.reachedEnd || summary.truncated) {
    finishCatalogSweep({ coverage: true });
    return;
  }
  scheduleCatalogPass(config.tiktokCatalogSweepPauseMs);
}

function scheduleCatalogPass(delayMs = 0) {
  if (!catalogSweep.running) return;
  if (catalogSweep.timer) clearTimeout(catalogSweep.timer);
  catalogSweep.timer = setTimeout(() => {
    catalogSweep.timer = null;
    catalogSweepStep();
  }, Math.max(0, delayMs));
  catalogSweep.timer.unref?.();
}

function catalogSweepStep() {
  if (!catalogSweep.running) return;
  if (urlWorker) return; // le passage en cours rappellera onCatalogWorkerFinished
  const targets = refreshCatalogTargets();
  if (targets.providerError) {
    finishCatalogSweep({ error: targets.providerError });
    return;
  }
  if (targets.total === 0) {
    catalogSweep.running = false;
    catalogSweep.done = true;
    catalogSweep.finishedAt = Date.now();
    catalogSweep.lastError = null;
    console.log(
      `[tiktok] scan catalogue (${catalogSweep.reason || "auto"}) : aucun média prêt avec des segments TikTok à résoudre.`
    );
    return;
  }
  if (targets.remaining === 0) {
    finishCatalogSweep({ success: true });
    return;
  }
  const rate = getScanRateLimitState();
  if (rate.blocked) {
    const waitMs = rate.remainingMs;
    if (catalogSweep.pausedUntil < Date.now() + waitMs) {
      catalogSweep.pausedUntil = Date.now() + waitMs;
      catalogSweep.pauseReason = "limite TikTok temporaire (code 10009)";
      console.warn(
        `[tiktok] scan catalogue : pause de ${Math.max(1, Math.ceil(waitMs / 1000))} s (limite TikTok 10009) avant reprise automatique.`
      );
    }
    scheduleCatalogPass(waitMs + 250);
    return;
  }
  catalogSweep.pausedUntil = 0;
  catalogSweep.pauseReason = null;
  ensureCatalogPending(targets.pending);
  if (urlPending.size === 0) {
    finishCatalogSweep({ success: true });
    return;
  }
  catalogSweep.passFrom = getScanCursor(GENERAL_SWEEP_CURSOR_KEY).nextPage || 1;
  catalogSweep.passTo = null;
  catalogSweep.passPages = 0;
  startUrlWorker();
}

// Démarre (ou relance) le scan complet du catalogue. `restart: true` repart
// de la page 1 avec des compteurs neufs ; sans redémarrage, un scan déjà en
// cours n'est pas interrompu. `getTargets` fournit la liste des médias prêts
// et de leurs web_uri (le serveur la passe une fois ; elle est conservée).
export function startCatalogSweep({ reason = "manual", restart = false, getTargets = null } = {}) {
  if (typeof getTargets === "function") catalogSweep.getTargets = getTargets;
  if (!config.tiktokConfigured) {
    catalogSweep.lastError = "TikTok n'est pas configuré (TIKTOK_ORG_ID, TIKTOK_COOKIE).";
    return getCatalogSweepState();
  }
  if (catalogSweep.running) return getCatalogSweepState();
  const wake = reason === "manual" ? "manual" : "auto";
  if (!restart) {
    // Couverture déjà complète et curseur marqué en fin de bibliothèque : un
    // nouveau Scan manuel n'a pas à refaire des pauses 10009 à l'infini. Seul
    // « Repartir de zéro » (restart: true) relit la bibliothèque depuis la page 1.
    const general = getScanCursor(GENERAL_SWEEP_CURSOR_KEY);
    if (general.exhaustedAt && general.nextPage > 1) {
      // Le curseur épuisé survit au redémarrage : la couverture est déjà
      // complète même si l'état mémoire a été perdu.
      if (!catalogSweep.libraryComplete) {
        catalogSweep.libraryComplete = true;
        catalogSweep.coverageAt = Date.now();
      }
      if (!catalogSweep.endRefusedPage) catalogSweep.endRefusedPage = general.nextPage;
      catalogSweep.running = false;
      catalogSweep.done = true;
      catalogSweep.reason = wake;
      catalogSweep.finishedAt = catalogSweep.finishedAt || Date.now();
      catalogSweep.lastError = null;
      catalogSweep.pausedUntil = 0;
      catalogSweep.pauseReason = null;
      const targets = refreshCatalogTargets();
      syncCatalogMediaState(targets);
      if (wake === "manual") {
        console.log(
          `[tiktok] scan manuel du catalogue : couverture déjà complète (page ${general.nextPage} refusée par TikTok, fin de bibliothèque atteinte) ; utiliser « Repartir de zéro » pour relire toute la bibliothèque depuis la page 1.`
        );
      }
      return getCatalogSweepState();
    }
  }
  catalogSweep.stallCursor = 0;
  catalogSweep.stallCount = 0;
  if (restart) {
    catalogSweep.endRefusedPage = 0;
    catalogSweep.passes = 0;
    catalogSweep.pagesRead = 0;
    catalogSweep.passPages = 0;
    catalogSweep.passFrom = null;
    catalogSweep.passTo = null;
    catalogSweep.lastPage = 0;
    catalogSweep.libraryComplete = false;
    catalogSweep.coverageAt = 0;
    catalogSweep.truncated = false;
    catalogSweep.namedById = new Map();
    catalogSweep.media = [];
    catalogSweep.totalSegments = 0;
    catalogSweep.resolvedSegments = 0;
    catalogSweep.remainingSegments = 0;
    catalogSweep.lastPassAt = 0;
    catalogSweep.lastPassPages = 0;
    catalogSweep.lastPassMatched = 0;
    catalogSweep.lastPassImages = 0;
    sweepDisappeared.clear();
    // Repartir de zéro efface proprement tous les curseurs (général et par
    // média) puis réenregistre le curseur général à la page 1.
    loadScanCursorsFromDisk();
    scanCursors.clear();
    saveScanCursor(GENERAL_SWEEP_CURSOR_KEY, { nextPage: 1, exhaustedAt: 0 });
    // Un scan manuel du catalogue doit pouvoir repartir même si les curseurs
    // par média ou un ancien délai d'échec bloquaient encore la reprise.
    for (const uri of [...urlPending.keys()]) urlFailedAt.delete(uri);
  } else {
    // Reprise au curseur enregistré (disque ou mémoire).
    getScanCursor(GENERAL_SWEEP_CURSOR_KEY);
  }
  const preview = refreshCatalogTargets();
  if (preview.providerError) {
    catalogSweep.done = true;
    catalogSweep.lastError = preview.providerError;
    return getCatalogSweepState();
  }
  if (preview.total === 0 || preview.remaining === 0) {
    catalogSweep.running = false;
    catalogSweep.done = true;
    catalogSweep.reason = wake;
    catalogSweep.startedAt = Date.now();
    catalogSweep.finishedAt = Date.now();
    catalogSweep.lastError = null;
    syncCatalogMediaState(preview);
    if (wake === "manual") {
      console.log(
        preview.total === 0
          ? "[tiktok] scan manuel du catalogue : aucun média prêt avec des segments TikTok à résoudre."
          : `[tiktok] scan manuel du catalogue : tous les segments sont déjà résolus (${preview.total} segment(s) en cache).`
      );
    }
    return getCatalogSweepState();
  }
  catalogSweep.running = true;
  catalogSweep.done = false;
  catalogSweep.reason = wake;
  catalogSweep.startedAt = Date.now();
  catalogSweep.finishedAt = 0;
  catalogSweep.lastError = null;
  catalogSweep.pausedUntil = 0;
  catalogSweep.pauseReason = null;
  const resumePage = getScanCursor(GENERAL_SWEEP_CURSOR_KEY).nextPage || 1;
  const resumeText =
    restart || resumePage <= 1 ? "depuis la page 1" : `reprise au curseur page ${resumePage}`;
  if (wake === "manual") {
    console.log(
      `[tiktok] scan manuel du catalogue démarré (${resumeText}, couverture complète de la bibliothèque TikTok).`
    );
  } else {
    console.log(
      `[tiktok] scan automatique du catalogue démarré (nécessité : URLs manquantes demandées par une lecture, une réparation ou un rafraîchissement ; ${resumeText}).`
    );
  }
  scheduleCatalogPass(0);
  return getCatalogSweepState();
}

function syncCatalogMediaState(targets) {
  if (!targets || !Array.isArray(targets.media)) return;
  catalogSweep.totalSegments = targets.total;
  catalogSweep.resolvedSegments = targets.resolved;
  catalogSweep.remainingSegments = targets.remaining;
  catalogSweep.media = targets.media;
}

function settlePendingUrls() {
  const resolvedKeys = new Set();
  if (urlPending.size === 0) return resolvedKeys;
  for (const [uri, entry] of [...urlPending]) {
    const url = cachedImageUrl(uri);
    if (!url) continue;
    const key = urlScanKeys.get(uri) || null;
    urlPending.delete(uri);
    urlScopes.delete(uri);
    urlScanKeys.delete(uri);
    if (key) resolvedKeys.add(key);
    for (const waiter of entry.waiters) waiter.resolve(url);
  }
  for (const key of resolvedKeys) {
    if (!hasPendingForKey(key)) resetMediaCursors(key);
  }
  return resolvedKeys;
}

// Retire des attentes passives (rafraîchissement planifié) sans marquer les
// URLs en échec : un média absent du scan ou pas encore trouvé n'est jamais
// pénalisé par le délai d'un autre média.
function cancelPassivePendingUrls(uris) {
  let removed = 0;
  for (const uri of uris) {
    const entry = urlPending.get(uri);
    if (!entry) continue;
    const kept = [];
    for (const waiter of entry.waiters) {
      if (waiter.passive) {
        waiter.resolve(null);
        removed += 1;
      } else {
        kept.push(waiter);
      }
    }
    if (kept.length === 0) {
      urlPending.delete(uri);
      urlScopes.delete(uri);
      urlScanKeys.delete(uri);
    } else {
      entry.waiters = kept;
    }
  }
  return removed;
}

// Termine les attentes ciblées par `shouldFail`. Les attentes passives ne
// créent jamais de délai d'échec ; sans attente active, elles sont simplement
// retirées (résolues à null). Les URLs non ciblées restent en attente.
function failPendingUrls({ shouldFail = () => true } = {}) {
  const now = Date.now();
  for (const uri of urlFailedAt.keys()) {
    if (now - urlFailedAt.get(uri) >= URL_SCAN_FAILED_COOLDOWN_MS) urlFailedAt.delete(uri);
  }
  const failed = [];
  for (const [uri, entry] of [...urlPending]) {
    if (!shouldFail(uri)) continue;
    const hasActive = entry.waiters.some((waiter) => !waiter.passive);
    if (hasActive) urlFailedAt.set(uri, now);
    urlPending.delete(uri);
    urlScopes.delete(uri);
    urlScanKeys.delete(uri);
    for (const waiter of entry.waiters) waiter.resolve(null);
    failed.push(uri);
  }
  return failed;
}

function normalizeDateScope(scope) {
  if (!scope || !DATE_ONLY_RE.test(String(scope.st || "")) || !DATE_ONLY_RE.test(String(scope.et || ""))) {
    return null;
  }
  return { st: String(scope.st), et: String(scope.et) };
}

function requestImageUrls(uris, { scope = null, scanKey = null, passive = false, autoStart = true } = {}) {
  pruneUrlCache();
  const waits = [];
  const now = Date.now();
  const dateScope = normalizeDateScope(scope);
  const rawKey = typeof scanKey === "string" ? scanKey.trim().slice(0, 120) : "";
  const batchKey = rawKey || (dateScope ? `${dateScope.st}..${dateScope.et}` : "global");
  for (const uri of uris) {
    const cached = cachedImageUrl(uri, now);
    if (cached) {
      waits.push(Promise.resolve(cached));
      continue;
    }
    let entry = urlPending.get(uri);
    if (!entry && (sweepDisappeared.get(uri) || 0) > now) {
      // Couverture complète déjà atteinte et image absente : le player reçoit
      // aussitôt un 422 clair (disparue de TikTok) sans relancer un scan.
      waits.push(Promise.resolve(null));
      continue;
    }
    if (!entry && now - (urlFailedAt.get(uri) || 0) < URL_SCAN_FAILED_COOLDOWN_MS) {
      // Scan récent sans résultat pour cette URL : réponds aussitôt
      // « indisponible » au lieu de relancer un scan complet de la
      // bibliothèque à chaque tentative du player.
      waits.push(Promise.resolve(null));
      continue;
    }
    if (!entry) {
      entry = { waiters: [] };
      urlPending.set(uri, entry);
      urlFailedAt.delete(uri);
      if (dateScope) urlScopes.set(uri, dateScope);
      urlScanKeys.set(uri, batchKey);
    } else {
      if (dateScope && !urlScopes.get(uri)) urlScopes.set(uri, dateScope);
      if (!urlScanKeys.get(uri)) urlScanKeys.set(uri, batchKey);
    }
    const waiter = { passive: Boolean(passive), resolve: null };
    waits.push(new Promise((resolve) => {
      waiter.resolve = resolve;
    }));
    entry.waiters.push(waiter);
  }
  if (autoStart && urlPending.size > 0) startUrlWorker();
  return waits;
}

function startUrlWorker() {
  if (urlWorker) return;
  lastUrlWorkerSummary = null;
  urlWorker = runUrlWorker()
    .catch((err) => {
      console.warn("[tiktok] résolution des URLs de segments impossible :", err?.message || err);
      lastUrlWorkerSummary = {
        ...(lastUrlWorkerSummary || {}),
        pages: lastUrlWorkerSummary?.pages || 0,
        matched: lastUrlWorkerSummary?.matched || 0,
        images: lastUrlWorkerSummary?.images || 0,
        errorMessage: err?.message || String(err) || "erreur TikTok",
      };
      if (!catalogSweep.running) failPendingUrls();
    })
    .finally(() => {
      urlWorker = null;
      if (catalogSweep.running) {
        // Le scan catalogue enchaîne lui-même le passage suivant (petite pause,
        // backoff 10009, arrêt en fin de bibliothèque ou quand tout est résolu).
        onCatalogWorkerFinished();
      } else if (urlPending.size > 0) {
        // Des URLs demandées pendant la dernière passe repartent aussitôt,
        // toujours dans un seul travail à la fois (si le délai d'échec le permet).
        startUrlWorker();
      }
    });
}

async function runUrlWorker() {
  // La bibliothèque TikTok peut mettre quelques secondes à référencer une
  // image tout juste envoyée : on réessaie jusqu'à 3 fois. Tout le travail est
  // borné dans le temps pour ne jamais laisser une requête en attente.
  // Pour un ancien média, un premier passage cible le jour d'envoi (st/et) :
  // ses images sont retrouvées sans parcourir les milliers d'images plus
  // récentes. Le balayage général reste le repli si le filtre ne suffit pas.
  const timeoutMs = config.tiktokScanTimeoutMs;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const expired = () => controller.signal.aborted || Date.now() >= deadline;
  // Médias présents au début de ce passage : seuls eux peuvent être marqués
  // en échec à la fin. Un média ajouté pendant le scan reste en attente et
  // sera servi par le passage suivant sans "délai TikTok dépassé".
  const startedUris = new Set(urlPending.keys());
  const requested = startedUris.size;
  const requestedActive = [...startedUris].some((uri) =>
    (urlPending.get(uri)?.waiters || []).some((waiter) => !waiter.passive)
  );
  const searchedUris = new Set();
  const resolvedKeys = new Set();
  let workerError = null;
  let workerRateLimited = false;
  // Curseur général marqué en fin de bibliothèque (page refusée par TikTok) :
  // les URLs encore en attente sont considérées comme couvertes sans redemander
  // la page refusée.
  let generalExhausted = false;
  const stats = {
    scannedPages: 0,
    rawItems: 0,
    images: 0,
    withWebUri: 0,
    withImageUrl: 0,
    matched: 0,
    truncated: false,
    duplicatePage: null,
    duplicateOfPage: null,
    emptyLibrary: false,
    shapeIssue: null,
    scopeSt: null,
    scopeEt: null,
    scopeIgnored: false,
    scopeEmpty: false,
    insideWindow: 0,
    outsideWindow: 0,
  };
  const passDiagnostics = [];
  const mediaKeys = new Map();
  for (const uri of urlPending.keys()) {
    const key = urlScanKeys.get(uri);
    if (!key || key === "global") continue;
    if (!mediaKeys.has(key)) {
      mediaKeys.set(key, { prefix: `${key}-`, ids: new Set() });
    }
  }

  const finalizeSummary = () => {
    const generalPasses = passDiagnostics.filter((entry) => entry.mode === "général");
    const generalPass = generalPasses[0] || null;
    const reachedEndPasses = generalPasses.some((entry) => entry.reachedEnd);
    let errorMessage = workerError;
    if (!errorMessage) {
      if (stats.emptyLibrary) {
        errorMessage =
          "Bibliothèque TikTok vide : la page 1 ne contient aucune image (mauvais compte, cookie ou filtre).";
      } else if (stats.shapeIssue) {
        errorMessage = stats.shapeIssue;
      } else if (stats.duplicatePage !== null) {
        errorMessage = `Pagination TikTok bloquée : la page ${stats.duplicatePage} renvoie les mêmes images que la page ${stats.duplicateOfPage}.`;
      }
    }
    lastUrlWorkerSummary = {
      from: generalPass?.from ?? null,
      to: generalPass?.to ?? null,
      pages: stats.scannedPages,
      matched: stats.matched,
      images: stats.images,
      rawItems: stats.rawItems,
      reachedEnd: reachedEndPasses || stats.emptyLibrary || stats.duplicatePage !== null,
      truncated: Boolean(stats.truncated),
      emptyLibrary: Boolean(stats.emptyLibrary),
      shapeIssue: stats.shapeIssue || null,
      duplicatePage: stats.duplicatePage ?? null,
      errorMessage,
      rateLimited: workerRateLimited,
      timedOut: Boolean(controller.signal.aborted || Date.now() >= deadline),
      remaining: urlPending.size,
      at: Date.now(),
    };
  };

  const publishState = ({ error = null, timedOut = false } = {}) => {
    const total = Math.max(requested, stats.matched + urlPending.size);
    Object.assign(urlScanState, {
      at: Date.now(),
      requested: total,
      missing: urlPending.size,
      matched: stats.matched,
      scannedPages: stats.scannedPages,
      rawItems: stats.rawItems,
      images: stats.images,
      withWebUri: stats.withWebUri,
      withImageUrl: stats.withImageUrl,
      truncated: stats.truncated,
      timedOut,
      error,
      duplicatePage: stats.duplicatePage,
      duplicateOfPage: stats.duplicateOfPage,
      emptyLibrary: stats.emptyLibrary,
      shapeIssue: stats.shapeIssue,
      scopeSt: stats.scopeSt,
      scopeEt: stats.scopeEt,
      scopeIgnored: stats.scopeIgnored,
      scopeEmpty: stats.scopeEmpty,
      rateLimitedUntil: getScanRateLimitUntil(),
      rateLimited: Date.now() < getScanRateLimitUntil(),
    });
  };

  const initialBlocked = blockedByRateLimitError();
  if (initialBlocked) {
    publishState({ error: initialBlocked.message, timedOut: false });
    console.warn(`[tiktok] résolution des URLs de segments impossible : ${initialBlocked.message}`);
    workerError = initialBlocked.message;
    workerRateLimited = true;
    if (catalogSweep.running) finalizeSummary();
    else failPendingUrls();
    clearTimeout(timer);
    return;
  }

  const makeOnPage = (scope, bounds, startPage = 1) => {
    let pagesInPass = 0;
    return (infos, pageNumber = null) => {
      // Chaque page lue couvre les URLs déjà en attente au début du passage
      // (pour le passage ciblé, celles de cette fenêtre de dates).
      for (const uri of urlPending.keys()) {
        if (!startedUris.has(uri)) continue;
        if (scope) {
          const scoped = urlScopes.get(uri);
          if (!scoped || scoped.st !== scope.st || scoped.et !== scope.et) continue;
        }
        searchedUris.add(uri);
      }
      pagesInPass += 1;
      stats.scannedPages += 1;
      if (catalogSweep.running) {
        catalogSweep.passPages = stats.scannedPages;
        if (Number.isFinite(pageNumber) && pageNumber > 0) {
          catalogSweep.passTo = pageNumber;
          if (pageNumber > catalogSweep.lastPage) catalogSweep.lastPage = pageNumber;
        }
      }
      stats.rawItems += infos.length;
      if (infos.length === 0 && pagesInPass === 1 && startPage <= 1) {
        if (scope) stats.scopeEmpty = true;
        else stats.emptyLibrary = true;
      }
      let parsedHere = 0;
      let inside = 0;
      let outside = 0;
      const diagBounds =
        bounds ||
        (stats.scopeSt && stats.scopeEt
          ? dateRangeBounds({ st: stats.scopeSt, et: stats.scopeEt })
          : null);
      for (const info of infos) {
        const image = imageFromInfo(info);
        if (!image) continue;
        parsedHere += 1;
        stats.images += 1;
        if (image.webUri) stats.withWebUri += 1;
        if (image.imageUrl) stats.withImageUrl += 1;
        const created = createTimeMs(image.createdAt);
        if (bounds && created !== null) {
          if (created >= bounds.start && created <= bounds.end) inside += 1;
          else outside += 1;
        }
        if (diagBounds && created !== null) {
          if (created >= diagBounds.start && created <= diagBounds.end) stats.insideWindow += 1;
          else stats.outsideWindow += 1;
        }
        if (image.name) {
          for (const [key, entry] of mediaKeys.entries()) {
            if (image.name.startsWith(entry.prefix)) {
              const id = image.fileId || image.webUri || image.name;
              entry.ids.add(id);
              if (catalogSweep.running) {
                let seen = catalogSweep.namedById.get(key);
                if (!seen) {
                  seen = new Set();
                  catalogSweep.namedById.set(key, seen);
                }
                seen.add(id);
              }
            }
          }
        }
        if (image.webUri && urlPending.has(image.webUri)) stats.matched += 1;
        cacheImageUrl(image);
      }
      // Progression visible pendant le passage (page en cours, 422 et UI).
      // `at` n'est mis à jour qu'à la publication finale : les tests et les
      // messages attendent l'état complet (scopeIgnored, timedOut…).
      urlScanState.requested = Math.max(requested, stats.matched + urlPending.size);
      urlScanState.missing = urlPending.size;
      urlScanState.matched = stats.matched;
      urlScanState.scannedPages = stats.scannedPages;
      urlScanState.rawItems = stats.rawItems;
      urlScanState.images = stats.images;
      urlScanState.withWebUri = stats.withWebUri;
      urlScanState.withImageUrl = stats.withImageUrl;
      if (infos.length > 0 && parsedHere === 0 && !stats.shapeIssue) {
        stats.shapeIssue = `réponse TikTok incomplète : ${infos.length} élément(s) reçu(s) sans image exploitable (champs base_info.file_id absents ?)`;
        return;
      }
      // Filtre de date : si la première page ne contient aucune image de la
      // fenêtre demandée alors que l'API renvoie des images hors fenêtre, le
      // filtre n'est pas appliqué : on arrête ce passage ciblé pour laisser le
      // balayage général utiliser le temps restant.
      if (scope && bounds && pagesInPass === 1 && inside === 0 && outside > 0) {
        stats.scopeIgnored = true;
      }
      for (const key of settlePendingUrls()) resolvedKeys.add(key);
    };
  };

  const runScanPass = async ({
    scope = null,
    deadlineMs = deadline,
    allowRetries = false,
    cursorKey = null,
    cursorMediaKey = null,
    generalSweep = false,
    maxPages = 0,
  } = {}) => {
    const passDeadline = Math.min(deadline, deadlineMs);
    const passController = new AbortController();
    const passTimer = setTimeout(
      () => passController.abort(),
      Math.max(0, passDeadline - Date.now())
    );
    passTimer.unref?.();
    const passSignal =
      typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, passController.signal])
        : controller.signal;
    const passExpired = () => passSignal.aborted || Date.now() >= passDeadline;
    const bounds = dateRangeBounds(scope);
    const mode = scope ? `cible ${scope.st}..${scope.et}` : "général";
    if (scope) {
      stats.scopeSt = scope.st;
      stats.scopeEt = scope.et;
    }
    const maxAttempts = allowRetries ? 3 : 1;
    const applyCursor = (key, nextPage, { reset = false, scopeDone = false } = {}) => {
      if (scopeDone) {
        saveScanCursor(key, { nextPage: 1, exhaustedAt: Date.now() });
      } else if (reset) {
        saveScanCursor(key, { nextPage: 1, exhaustedAt: 0 });
      } else {
        const safe = nextPage < 1 || nextPage > MAX_LOOKUP_PAGES ? 1 : nextPage;
        if (safe === 1) {
          saveScanCursor(key, { nextPage: 1, exhaustedAt: 0 });
        } else {
          const previous = getScanCursor(key);
          saveScanCursor(key, {
            nextPage: Math.max(previous.nextPage, safe),
            exhaustedAt: 0,
          });
        }
      }
    };
    const persistProgress = (nextPage, options, passMediaKeys) => {
      if (generalSweep) {
        const keys = new Set([GENERAL_SWEEP_CURSOR_KEY]);
        for (const mediaKey of [...(passMediaKeys || []), ...pendingMediaKeys()]) {
          if (resolvedKeys.has(mediaKey)) continue;
          keys.add(`g:${mediaKey}`);
        }
        for (const key of keys) applyCursor(key, nextPage, options);
        return;
      }
      if (!cursorKey) return;
      if (cursorMediaKey && resolvedKeys.has(cursorMediaKey)) return;
      applyCursor(cursorKey, nextPage, options);
    };
    const diagnosticCursor = () => {
      const key = generalSweep ? GENERAL_SWEEP_CURSOR_KEY : cursorKey;
      return key ? getScanCursor(key) : null;
    };
    try {
      for (let attempt = 1; attempt <= maxAttempts && urlPending.size > 0; attempt++) {
        settlePendingUrls();
        if (urlPending.size === 0) break;
        if (passExpired() || controller.signal.aborted) break;
        const passMediaKeys = generalSweep ? pendingMediaKeys() : [];
        let startPage;
        if (generalSweep) {
          // Un seul balayage général sert tous les médias en attente. Il
          // reprend au curseur partagé de la bibliothèque, qui avance d'un
          // essai à l'autre et n'est jamais remis à la page 1 par la
          // résolution d'un autre média. Les curseurs par média sont mis à
          // jour en parallèle pour chaque média en attente.
          const nextCursor = getScanCursor(GENERAL_SWEEP_CURSOR_KEY);
          if (nextCursor.exhaustedAt && nextCursor.nextPage > 1) {
            generalExhausted = true;
            passDiagnostics.push({
              mode,
              from: nextCursor.nextPage,
              to: nextCursor.nextPage - 1,
              pages: 0,
              cursorNext: nextCursor.nextPage,
              cursorExhausted: true,
              reachedEnd: true,
            });
            break;
          }
          const next = nextCursor.nextPage;
          startPage = Number.isFinite(next) ? Math.floor(next) : 1;
        } else {
          const cursor = cursorKey
            ? getScanCursor(cursorKey)
            : { nextPage: 1, exhaustedAt: 0 };
          if (scope && cursor.exhaustedAt && Date.now() - cursor.updatedAt < SCAN_CURSOR_TTL_MS) {
            break;
          }
          startPage = Number.isFinite(cursor.nextPage) ? Math.floor(cursor.nextPage) : 1;
        }
        if (startPage < 1 || startPage > MAX_LOOKUP_PAGES) startPage = 1;
        const onPage = makeOnPage(scope, bounds, startPage);
        let scan;
        try {
          scan = await scanLibraryPages({
            startPage,
            limit: MAX_LOOKUP_PAGES,
            maxPages,
            signal: passSignal,
            dateRange: scope,
            shouldStop: () =>
              urlPending.size === 0 ||
              passExpired() ||
              Boolean(stats.shapeIssue) ||
              stats.duplicatePage !== null ||
              (scope ? stats.scopeIgnored || stats.scopeEmpty : stats.emptyLibrary),
            onPage,
          });
        } catch (err) {
          const progress = err?.scanProgress || null;
          if (progress && progress.lastProcessedPage >= startPage) {
            persistProgress(progress.lastProcessedPage + 1, { reset: false }, passMediaKeys);
          }
          const cursorAfter = diagnosticCursor();
          passDiagnostics.push({
            mode,
            from: startPage,
            to: progress?.lastProcessedPage || startPage - 1,
            pages: progress?.scannedPages || 0,
            cursorNext: cursorAfter ? cursorAfter.nextPage : null,
            cursorExhausted: Boolean(cursorAfter?.exhaustedAt),
            error: err,
          });
          throw err;
        }
        if (scan.duplicatePage && !stats.duplicatePage) {
          stats.duplicatePage = scan.duplicatePage;
          stats.duplicateOfPage = scan.duplicateOfPage;
        }
        stats.truncated = stats.truncated || Boolean(scan.truncated);
        const fatal = Boolean(stats.shapeIssue) || stats.duplicatePage !== null;
        const scopeDone = Boolean(scope && (stats.scopeIgnored || stats.scopeEmpty));
        const reachedEnd =
          scan.endOfLibrary !== null || scan.duplicatePage !== null || Boolean(scan.truncated);
        if (fatal) {
          // Réponse incohérente : on repartira de la page 1 au prochain essai.
          persistProgress(1, { reset: true }, passMediaKeys);
        } else if (reachedEnd || scopeDone) {
          // Fenêtre filtrée ou bibliothèque entièrement lue : on repartira
          // de la page 1 plus tard. Pour une fenêtre ciblée, on la marque
          // comme lue pour ne pas gaspiller le délai à la relire à chaque essai.
          persistProgress(1, scopeDone ? { scopeDone: true } : { reset: true }, passMediaKeys);
        } else if (scan.lastProcessedPage >= startPage) {
          persistProgress(scan.lastProcessedPage + 1, { reset: false }, passMediaKeys);
        }
        const cursorAfter = diagnosticCursor();
        passDiagnostics.push({
          mode,
          from: startPage,
          to: scan.lastProcessedPage || startPage - 1,
          pages: scan.scannedPages,
          cursorNext: cursorAfter ? cursorAfter.nextPage : null,
          cursorExhausted: Boolean(cursorAfter?.exhaustedAt),
          reachedEnd:
            scan.endOfLibrary !== null || scan.duplicatePage !== null || Boolean(scan.truncated),
        });
        if (urlPending.size === 0) break;
        if (
          stats.shapeIssue ||
          stats.duplicatePage ||
          stats.emptyLibrary ||
          (scope && (stats.scopeIgnored || stats.scopeEmpty)) ||
          passExpired()
        ) {
          break;
        }
        if (attempt < maxAttempts) {
          // Curseur partagé arrivé au bout de la bibliothèque : on repart
          // aussitôt de la page 1 pour vérifier si elle est vide ou si elle a
          // seulement raccourci, sans attendre 1 s.
          if (reachedEnd && startPage > 1) continue;
          await sleep(Math.min(1000, Math.max(0, passDeadline - Date.now())));
        }
      }
    } finally {
      clearTimeout(passTimer);
    }
  };

  const logScanDiagnostic = () => {
    const passText = passDiagnostics.length
      ? passDiagnostics
          .map((entry) => {
            const range =
              entry.to >= entry.from
                ? `pages ${entry.from}..${entry.to}`
                : `page ${entry.from} non lue`;
            const cursor =
              entry.cursorNext != null
                ? `curseur suivant ${entry.cursorNext}${entry.cursorExhausted ? " (fenêtre lue)" : ""}`
                : "sans curseur";
            const errorText = entry.error ? `, erreur ${String(entry.error).slice(0, 90)}` : "";
            return `${entry.mode} ${range} (${entry.pages} lue(s)), ${cursor}${entry.reachedEnd ? ", fin de liste" : ""}${errorText}`;
          })
          .join(" | ")
      : "aucun passage";
    const namedText = [...mediaKeys.entries()]
      .filter(([, entry]) => entry.ids.size > 0)
      .map(([key, entry]) => `${String(key).slice(0, 8)} : ${entry.ids.size} image(s) nommée(s) vue(s)`)
      .join(" ; ");
    console.warn(
      `[tiktok] diagnostic scan URLs : ${passText} ; images ${stats.images} (dans fenêtre ${stats.insideWindow}, hors fenêtre ${stats.outsideWindow})${namedText ? ` ; ${namedText}` : ""} ; ${urlPending.size} restante(s).`
    );
  };

  try {
    // 1) Passage ciblé sur le jour d'envoi, un par fenêtre de dates et par
    // média en attente. Le curseur de pages permet de reprendre où le passage
    // précédent s'est arrêté ; une fenêtre entièrement lue est ignorée pendant
    // quelque temps pour laisser tout le délai au balayage général.
    const targets = [];
    const seenTargets = new Set();
    for (const uri of urlPending.keys()) {
      const scope = urlScopes.get(uri);
      if (!scope) continue;
      const scanKey = urlScanKeys.get(uri) || "global";
      const cursorKey = `t:${scanKey}:${scope.st}|${scope.et}`;
      if (seenTargets.has(cursorKey)) continue;
      seenTargets.add(cursorKey);
      targets.push({ scope, scanKey, cursorKey });
    }
    for (const { scope, scanKey, cursorKey } of targets) {
      // Le scan catalogue consacre tout le délai au balayage général de la
      // bibliothèque (la fenêtre de dates n'est pas rejouée à chaque passage).
      if (catalogSweep.running) break;
      if (urlPending.size === 0 || expired()) break;
      if (stats.shapeIssue || stats.duplicatePage || stats.emptyLibrary) break;
      const stillInScope = [...urlPending.keys()].some((uri) => {
        const scoped = urlScopes.get(uri);
        return scoped && scoped.st === scope.st && scoped.et === scope.et &&
          (urlScanKeys.get(uri) || "global") === scanKey;
      });
      if (!stillInScope) continue;
      if (!stats.scopeSt) {
        stats.scopeSt = scope.st;
        stats.scopeEt = scope.et;
      }
      const targetCursor = getScanCursor(cursorKey);
      if (
        targetCursor.exhaustedAt &&
        Date.now() - targetCursor.updatedAt < SCAN_CURSOR_TTL_MS
      ) {
        continue;
      }
      stats.scopeEmpty = false;
      const scopedBudget = Math.max(1000, Math.floor(timeoutMs * 0.6));
      await runScanPass({
        scope,
        deadlineMs: Math.min(deadline, Date.now() + scopedBudget),
        allowRetries: false,
        cursorKey,
        cursorMediaKey: scanKey,
      });
      if (stats.shapeIssue || stats.duplicatePage || stats.emptyLibrary || stats.scopeIgnored) break;
      if (expired()) break;
    }
    // 2) Un seul balayage général pour toutes les URLs restantes (tous les
    // médias en attente), avec un curseur partagé pour la bibliothèque et un
    // curseur par média qui survivent d'un essai au suivant.
    if (
      urlPending.size > 0 &&
      !expired() &&
      !stats.shapeIssue &&
      !stats.duplicatePage &&
      !stats.emptyLibrary
    ) {
      stats.scopeEmpty = false;
      await runScanPass({
        scope: null,
        deadlineMs: deadline,
        // Le scan catalogue enchaîne lui-même les passages : pas de nouvelle
        // tentative depuis la page 1 dans le même passage après la fin de la
        // bibliothèque (sinon les pages seraient relues en boucle), et chaque
        // passage est plafonné à TIKTOK_CATALOG_SWEEP_PAGES (6 par défaut).
        allowRetries: !catalogSweep.running,
        generalSweep: true,
        maxPages: catalogSweep.running ? config.tiktokCatalogSweepPages : 0,
      });
    }
    settlePendingUrls();
    // Les attentes passives (rafraîchissement planifié) ne bloquent jamais le
    // scan : si elles n'ont pas été trouvées dans leur propre délai, elles
    // sont retirées sans être marquées en échec.
    const passiveUris = [];
    for (const [uri, entry] of urlPending) {
      if (entry.waiters.some((waiter) => waiter.passive)) passiveUris.push(uri);
    }
    if (passiveUris.length > 0) cancelPassivePendingUrls(passiveUris);
    if (catalogSweep.running) {
      // Pendant le scan catalogue, les attentes restent en place d'un passage
      // à l'autre : aucun média n'est marqué en échec tant que la bibliothèque
      // n'est pas entièrement couverte.
      publishState({ error: null, timedOut: Date.now() >= deadline });
    } else if (urlPending.size > 0) {
      // Seuls les médias présents au début du passage et réellement couverts
      // par des pages lues peuvent être marqués « délai dépassé ». Les autres
      // (arrivés pendant le scan ou pas encore atteints) restent en attente.
      const failSet = new Set(
        [...urlPending.keys()].filter(
          (uri) => startedUris.has(uri) && (searchedUris.has(uri) || generalExhausted)
        )
      );
      if (failSet.size > 0) {
        const timedOut =
          expired() && !stats.emptyLibrary && !stats.shapeIssue && !stats.duplicatePage;
        publishState({ error: null, timedOut });
        const total = Math.max(requested, stats.matched + urlPending.size);
        const notes = [];
        if (stats.emptyLibrary) notes.push("bibliothèque vide (page 1 sans image)");
        if (stats.shapeIssue) notes.push(stats.shapeIssue);
        if (stats.duplicatePage) {
          notes.push(
            `pagination identique : page ${stats.duplicatePage} = page ${stats.duplicateOfPage}`
          );
        }
        if (stats.scopeIgnored) notes.push("filtre de date ignoré par TikTok");
        if (stats.scopeEmpty) notes.push("aucune image dans la fenêtre de date");
        if (stats.images > 0 && stats.withWebUri === 0) notes.push("aucune image avec web_uri");
        if (stats.truncated) notes.push("limite de pagination atteinte");
        const detail = notes.length > 0 ? ` (${notes.join(" ; ")})` : "";
        console.warn(
          `[tiktok] résolution des URLs de segments : ${failSet.size}/${total} URL(s) introuvable(s) après ${stats.scannedPages} page(s) lue(s), ${stats.images} image(s) exploitable(s) sur ${stats.rawItems} élément(s)${
            timedOut ? ` (délai de ${Math.round(timeoutMs / 1000)} s dépassé)` : ""
          }${detail}.`
        );
        logScanDiagnostic();
        failPendingUrls({ shouldFail: (uri) => failSet.has(uri) });
      } else {
        console.log(
          `[tiktok] scan partagé : ${urlPending.size} URL(s) en attente hors du passage courant, reprise au curseur suivant.`
        );
      }
    } else if (requestedActive || stats.matched > 0) {
      publishState({ error: null, timedOut: false });
    }
  } catch (err) {
    const message = err?.message || String(err) || "erreur TikTok";
    workerError = message;
    workerRateLimited = isRateLimitError(err);
    publishState({ error: message, timedOut: false });
    console.warn(`[tiktok] résolution des URLs de segments impossible : ${message}`);
    if (urlPending.size > 0 || passDiagnostics.length > 0) logScanDiagnostic();
    if (!catalogSweep.running) failPendingUrls();
  } finally {
    clearTimeout(timer);
    finalizeSummary();
  }
}

// Relance la résolution en arrière-plan sans attendre le résultat : le player
// public appelle ceci dès l'ouverture de player.html pour avoir les URLs prêtes
// avant la demande du manifeste.
export function prefetchImageUrls(webUris, { scope = null, scanKey = null } = {}) {
  const unique = [...new Set((Array.isArray(webUris) ? webUris : []).filter(Boolean).map(String))];
  if (unique.length === 0) return;
  requestImageUrls(unique, { scope, scanKey });
}

// Attend au plus waitMs que les URLs soient trouvées ; la recherche continue
// en arrière-plan pour la tentative suivante du player. Ne lève jamais.
export async function resolveImageUrlsBounded(webUris, { waitMs = 0, scope = null, scanKey = null } = {}) {
  const unique = [...new Set((Array.isArray(webUris) ? webUris : []).filter(Boolean).map(String))];
  if (unique.length === 0) return { urls: new Map(), missing: [] };
  pruneUrlCache();
  const done = Promise.all(requestImageUrls(unique, { scope, scanKey }));
  if (waitMs > 0) {
    let timer = null;
    await Promise.race([
      done,
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  } else {
    await done;
  }
  const now = Date.now();
  const urls = new Map();
  const missing = [];
  let resolving = false;
  for (const uri of unique) {
    const url = cachedImageUrl(uri, now);
    if (url) {
      urls.set(uri, url);
    } else {
      missing.push(uri);
      if (urlPending.has(uri)) resolving = true;
    }
  }
  return { urls, missing, resolving };
}

// Résolution en lot de plusieurs médias dans le même scan partagé. Les
// attentes sont passives : après waitMs, les URLs non encore trouvées sont
// retirées sans être marquées en échec (le scan en cours pour d'autres médias
// continue et le curseur avance). Utilisé par le rafraîchissement planifié.
export async function resolveImageUrlsBatchBounded(
  items,
  { waitMs = 0, passive = true } = {}
) {
  const groups = (Array.isArray(items) ? items : []).map((item, index) => {
    const unique = [
      ...new Set(
        (Array.isArray(item?.uris) ? item.uris : []).filter(Boolean).map(String)
      ),
    ];
    return {
      id: item?.id != null ? String(item.id) : String(index),
      uris: unique,
      scope: item?.scope ?? null,
      scanKey: item?.scanKey ?? null,
    };
  });
  const result = new Map();
  if (groups.length === 0) return result;
  pruneUrlCache();
  const waits = [];
  for (const group of groups) {
    if (group.uris.length === 0) continue;
    waits.push(
      ...requestImageUrls(group.uris, {
        scope: group.scope,
        scanKey: group.scanKey,
        passive,
        autoStart: false,
      })
    );
  }
  if (urlPending.size > 0 && waits.length > 0) startUrlWorker();
  if (waitMs > 0 && waits.length > 0) {
    let timer = null;
    await Promise.race([
      Promise.allSettled(waits),
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  const now = Date.now();
  const cancelUris = [];
  for (const group of groups) {
    const urls = new Map();
    const missing = [];
    let resolving = false;
    for (const uri of group.uris) {
      const url = cachedImageUrl(uri, now);
      if (url) {
        urls.set(uri, url);
        continue;
      }
      missing.push(uri);
      if (urlPending.has(uri)) resolving = true;
      if (passive) cancelUris.push(uri);
    }
    result.set(group.id, { urls, missing, resolving });
  }
  if (passive && cancelUris.length > 0) cancelPassivePendingUrls(cancelUris);
  return result;
}

// Renvoie une URL CDN signée et à jour pour chaque web_uri demandé.
// La recherche va plus loin que la pagination normale pour les anciens
// contenus restaurés. Lève une erreur si des URLs restent introuvables.
export async function resolveImageUrls(webUris, { timeoutMs = config.tiktokScanTimeoutMs + 5000, scope = null, scanKey = null } = {}) {
  const unique = [...new Set((Array.isArray(webUris) ? webUris : []).filter(Boolean).map(String))];
  if (unique.length === 0) return new Map();
  let timer = null;
  const urls = await Promise.race([
    Promise.all(requestImageUrls(unique, { scope, scanKey })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!urls) {
    throw new Error(
      `URLs TikTok introuvables : recherche interrompue après ${Math.round(timeoutMs / 1000)} s. Vérifie que le cookie pointe sur le bon compte TikTok et qu'il est valide.`
    );
  }
  const result = new Map();
  let missingCount = 0;
  unique.forEach((uri, index) => {
    const url = urls[index];
    if (url) result.set(uri, url);
    else missingCount++;
  });
  if (missingCount > 0) {
    throw new Error(
      `URLs TikTok introuvables pour ${missingCount} segment(s). Vérifiez que le cookie pointe sur le bon compte TikTok et qu'il est valide.`
    );
  }
  return result;
}
