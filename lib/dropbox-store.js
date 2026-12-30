// Stockage des bundles de segments sur Dropbox.
//
// TikTok réencode les images envoyées (JPEG) : les octets TS ne peuvent pas
// être relus depuis l'ad-site. Les bundles sont donc rangés tels quels dans
// Dropbox (/tk-cdn/media/<id>/<bundle>.ts) et servis par le Dashboard avec
// l'en-tête Range (l'API content de Dropbox le prend en charge en 206).
//
// Module sans dépendance au serveur : utilisé par le Dashboard et par le
// worker externe (qui reçoit les identifiants Dropbox dans la réponse au claim,
// uniquement avec un job attribué, comme les identifiants TikTok).
const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const UPLOAD_URL = "https://content.dropboxapi.com/2/files/upload";
const DOWNLOAD_URL = "https://content.dropboxapi.com/2/files/download";
const TOKEN_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const TOKEN_CACHE = new Map();
const PENDING_TOKENS = new Map();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUNDLE_ID_RE = /^bundle_\d{5}$/;
const MEDIA_ROOT = "/tk-cdn/media";

function storeError(message, props = {}) {
  const error = new Error(message);
  error.userMessage = message;
  Object.assign(error, props);
  return error;
}

function validCredentials(creds) {
  return Boolean(
    creds && typeof creds === "object" && creds.appKey && creds.appSecret && creds.refreshToken
  );
}

function credentialKey(creds) {
  return `${creds.appKey}:${creds.refreshToken}`;
}

// Chemin Dropbox canonique d'un bundle (jamais une URL publique).
export function dropboxMediaPath(jobId, bundleId) {
  const id = String(jobId || "").toLowerCase();
  if (!UUID_RE.test(id)) throw new Error("Identifiant de contenu invalide pour le stockage Dropbox.");
  const bundle = String(bundleId || "");
  if (!BUNDLE_ID_RE.test(bundle)) throw new Error("Identifiant de bundle invalide pour le stockage Dropbox.");
  return `${MEDIA_ROOT}/${id}/${bundle}.ts`;
}

export function dropboxMediaDir(jobId) {
  const id = String(jobId || "").toLowerCase();
  if (!UUID_RE.test(id)) throw new Error("Identifiant de contenu invalide pour le stockage Dropbox.");
  return `${MEDIA_ROOT}/${id}`;
}

export function isDropboxMediaPath(remotePath, jobId, bundleId) {
  try {
    return remotePath === dropboxMediaPath(jobId, bundleId);
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, init, timeoutMs) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw storeError(
      timedOut
        ? "Dropbox n'a pas répondu à temps (délai dépassé)."
        : `Impossible de joindre Dropbox (${err?.cause?.code || err?.message || "connexion impossible"}).`,
      { code: timedOut ? "DROPBOX_TIMEOUT" : "DROPBOX_NETWORK", temporary: true, statusCode: 502 }
    );
  }
}

async function readErrorSummary(response) {
  const text = await response.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // corps texte ou vide
  }
  return (
    data?.error_summary ||
    (typeof data?.error === "string" ? data.error : data?.error?.[".tag"]) ||
    text.slice(0, 200) ||
    `HTTP ${response.status}`
  );
}

async function getAccessToken(creds, { force = false } = {}) {
  if (!validCredentials(creds)) {
    throw storeError(
      "Dropbox n'est pas configuré pour le stockage des segments (DROPBOX_APP_KEY, DROPBOX_APP_SECRET, DROPBOX_REFRESH_TOKEN).",
      { code: "DROPBOX_NOT_CONFIGURED", statusCode: 503 }
    );
  }
  const key = credentialKey(creds);
  const cached = TOKEN_CACHE.get(key);
  if (!force && cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return cached.value;
  }
  if (PENDING_TOKENS.has(key)) return PENDING_TOKENS.get(key);
  const pending = (async () => {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: creds.refreshToken,
      client_id: creds.appKey,
      client_secret: creds.appSecret,
    });
    const response = await fetchWithTimeout(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      TOKEN_TIMEOUT_MS
    );
    if (!response.ok) {
      TOKEN_CACHE.delete(key);
      const summary = await readErrorSummary(response);
      const revoked = response.status === 400 && /invalid_grant|revoked|expired/i.test(summary);
      throw storeError(
        revoked
          ? "Dropbox a refusé le jeton de rafraîchissement (jeton expiré ou révoqué). Recrée DROPBOX_REFRESH_TOKEN avec « npm run dropbox:auth »."
          : `Dropbox a refusé la demande de jeton (${summary}).`,
        { code: revoked ? "DROPBOX_REVOKED" : "DROPBOX_TOKEN", statusCode: 502 }
      );
    }
    const data = await response.json().catch(() => null);
    if (!data?.access_token) {
      throw storeError("Réponse Dropbox inattendue : jeton d'accès absent.", {
        code: "DROPBOX_TOKEN",
        statusCode: 502,
      });
    }
    const expiresIn = Number(data.expires_in) || 14_400;
    const value = {
      value: data.access_token,
      expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
    };
    TOKEN_CACHE.set(key, value);
    return value.value;
  })();
  PENDING_TOKENS.set(key, pending);
  try {
    return await pending;
  } finally {
    PENDING_TOKENS.delete(key);
  }
}

async function authorizedFetch(creds, url, init, timeoutMs) {
  for (let attempt = 1; ; attempt++) {
    const token = await getAccessToken(creds, { force: attempt > 1 });
    const response = await fetchWithTimeout(
      url,
      { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } },
      timeoutMs
    );
    if (response.status === 401 && attempt === 1) {
      TOKEN_CACHE.delete(credentialKey(creds));
      await response.text().catch(() => {});
      continue;
    }
    return response;
  }
}

function accessError(response, summary, action) {
  if (response.status === 409 && /not_found/i.test(summary)) {
    return storeError(`Média introuvable dans Dropbox (${summary}).`, {
      code: "DROPBOX_NOT_FOUND",
      statusCode: 404,
    });
  }
  if (/insufficient_scope|missing_scope/i.test(summary)) {
    return storeError(
      `Dropbox refuse de ${action} : l'application n'a pas la permission nécessaire (files.content.read et files.content.write). Active-la dans l'App Console Dropbox, puis relance « npm run dropbox:auth » si besoin.`,
      { code: "DROPBOX_SCOPE", statusCode: 403 }
    );
  }
  if (response.status === 429 || response.status >= 500) {
    return storeError(`Dropbox a renvoyé une erreur temporaire (HTTP ${response.status}).`, {
      code: "DROPBOX_TEMPORARY",
      statusCode: 502,
      temporary: true,
    });
  }
  return storeError(`Dropbox a refusé de ${action} (${summary}).`, {
    code: "DROPBOX_STORE",
    statusCode: 502,
  });
}

// Envoie un bundle (octets TS concaténés, taille max ~140 Mo) sur Dropbox.
export async function uploadStoreObject(creds, remotePath, buffer, { timeoutMs = UPLOAD_TIMEOUT_MS } = {}) {
  if (!validCredentials(creds)) {
    throw storeError("Dropbox n'est pas configuré pour le stockage des segments.", {
      code: "DROPBOX_NOT_CONFIGURED",
      statusCode: 503,
    });
  }
  if (typeof remotePath !== "string" || !remotePath.startsWith(`${MEDIA_ROOT}/`)) {
    throw storeError("Chemin de stockage Dropbox invalide.", {
      code: "DROPBOX_PATH",
      statusCode: 400,
    });
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw storeError("Bundle vide impossible à envoyer sur Dropbox.", {
      code: "DROPBOX_EMPTY",
      statusCode: 400,
    });
  }
  const arg = JSON.stringify({
    path: remotePath,
    mode: "overwrite",
    autorename: false,
    mute: true,
    strict_conflict: false,
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    let response;
    try {
      response = await authorizedFetch(
        creds,
        UPLOAD_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Dropbox-API-Arg": arg,
          },
          body: buffer,
        },
        timeoutMs
      );
    } catch (err) {
      if (attempt < 3 && err?.temporary) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        continue;
      }
      throw err;
    }
    if (response.ok) {
      const result = await response.json().catch(() => ({}));
      return {
        path: result.path_display || result.path_lower || remotePath,
        size: Number.isFinite(result.size) ? result.size : buffer.length,
      };
    }
    const summary = await readErrorSummary(response);
    const error = accessError(response, summary, "enregistrer un bundle");
    if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      continue;
    }
    throw error;
  }
  throw storeError("Envoi du bundle sur Dropbox impossible.", {
    code: "DROPBOX_UPLOAD",
    statusCode: 502,
  });
}

// Télécharge un fichier (ou une plage Range) depuis Dropbox et renvoie la
// réponse fetch brute : l'appelant transmet 206 + Content-Range au lecteur.
// Un seul Range est accepté par l'API (bytes=début-fin), comme hls.js l'envoie.
export async function downloadStoreRange(
  creds,
  remotePath,
  { range = "", signal = null, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}
) {
  if (!validCredentials(creds)) {
    throw storeError("Dropbox n'est pas configuré pour le stockage des segments.", {
      code: "DROPBOX_NOT_CONFIGURED",
      statusCode: 503,
    });
  }
  if (typeof remotePath !== "string" || !remotePath.startsWith(`${MEDIA_ROOT}/`)) {
    throw storeError("Chemin de stockage Dropbox invalide.", {
      code: "DROPBOX_PATH",
      statusCode: 400,
    });
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined =
    signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
  const headers = {
    "Dropbox-API-Arg": JSON.stringify({ path: remotePath }),
  };
  if (typeof range === "string" && range.trim()) headers.Range = range.trim();
  const response = await authorizedFetch(
    creds,
    DOWNLOAD_URL,
    { method: "POST", headers, signal: combined },
    timeoutMs
  );
  if (response.ok || response.status === 416) return response;
  const summary = await readErrorSummary(response);
  throw accessError(response, summary, "lire un bundle");
}
