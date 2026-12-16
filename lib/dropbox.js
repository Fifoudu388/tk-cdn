// Sauvegarde des archives de contenu sur Dropbox.
// OAuth2 avec jeton de rafraîchissement : un jeton d'accès court est obtenu
// automatiquement, puis l'archive ZIP est envoyée par l'API content.
// Une erreur Dropbox ne change jamais le statut du contenu : elle est seulement
// enregistrée dans job.dropbox pour l'afficher dans Contenus.
import { buildBackupArchive } from "./archive.js";
import { config } from "./config.js";
import { getJob, saveJob, updateJob, UUID_RE } from "./jobs.js";

const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const UPLOAD_URL = "https://content.dropboxapi.com/2/files/upload";
const REMOTE_DIR = "/tk-cdn";
const TOKEN_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

let cachedToken = null; // { value, expiresAt }
let pendingToken = null;
const inFlight = new Map();

function dropboxError(message, props = {}) {
  const error = new Error(message);
  error.userMessage = message;
  Object.assign(error, props);
  return error;
}

function notConfiguredError() {
  return dropboxError(
    "Dropbox n'est pas configuré : renseigne DROPBOX_APP_KEY, DROPBOX_APP_SECRET et DROPBOX_REFRESH_TOKEN dans les variables d'environnement, puis redémarre le serveur.",
    { statusCode: 503, code: "DROPBOX_NOT_CONFIGURED" }
  );
}

export function dropboxRemotePath(id) {
  return `${REMOTE_DIR}/${id}.zip`;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw dropboxError(
        "Dropbox n'a pas répondu à temps (délai dépassé). Réessaie dans un instant.",
        { code: "DROPBOX_TIMEOUT" }
      );
    }
    const reason = err?.cause?.code || err?.cause?.message || err?.message || "connexion impossible";
    throw dropboxError(
      `Impossible de joindre Dropbox (erreur réseau : ${reason}). Vérifie la connexion du serveur puis réessaie.`,
      { code: "DROPBOX_NETWORK" }
    );
  }
}

async function parseErrorBody(response) {
  const text = await response.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // réponse texte ou vide
  }
  const summary =
    data?.error_summary ||
    (typeof data?.error === "string" ? data.error : data?.error?.[".tag"]) ||
    text.slice(0, 200) ||
    `HTTP ${response.status}`;
  return { data, summary };
}

function tokenErrorMessage(data, status) {
  const code =
    typeof data?.error === "string" ? data.error : data?.error?.[".tag"] || data?.error_description || "";
  if (code === "invalid_grant") {
    return dropboxError(
      "Dropbox a refusé le jeton de rafraîchissement (jeton expiré ou révoqué). Recrée un jeton avec « npm run dropbox:auth », mets à jour DROPBOX_REFRESH_TOKEN, puis redémarre le serveur.",
      { code: "DROPBOX_REVOKED", statusCode: 502 }
    );
  }
  if (code === "invalid_client" || status === 401) {
    return dropboxError(
      "Dropbox a refusé l'application (clé ou secret invalide). Vérifie DROPBOX_APP_KEY et DROPBOX_APP_SECRET, puis redémarre le serveur.",
      { code: "DROPBOX_CLIENT", statusCode: 502 }
    );
  }
  if (status === 429 || status >= 500) {
    return dropboxError(
      `Dropbox a renvoyé une erreur temporaire (HTTP ${status}). Réessaie dans un instant.`,
      { code: "DROPBOX_TEMPORARY", statusCode: 502 }
    );
  }
  return dropboxError(
    `Dropbox a refusé la demande de jeton (${code || `HTTP ${status}`}). Vérifie DROPBOX_APP_KEY, DROPBOX_APP_SECRET et DROPBOX_REFRESH_TOKEN.`,
    { code: "DROPBOX_TOKEN", statusCode: 502 }
  );
}

// Renvoie un jeton d'accès valide. Le jeton est renouvelé automatiquement
// quand il approche de son expiration (ou tout de suite si force = true).
async function getAccessToken({ force = false } = {}) {
  if (!config.dropboxConfigured) throw notConfiguredError();
  if (!force && cachedToken && cachedToken.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return cachedToken.value;
  }
  if (pendingToken) return pendingToken;

  pendingToken = (async () => {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: config.dropbox.refreshToken,
      client_id: config.dropbox.appKey,
      client_secret: config.dropbox.appSecret,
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
      cachedToken = null;
      const { data } = await parseErrorBody(response);
      throw tokenErrorMessage(data, response.status);
    }
    const data = await response.json().catch(() => null);
    if (!data?.access_token) {
      throw dropboxError("Réponse Dropbox inattendue : jeton d'accès absent.", {
        code: "DROPBOX_TOKEN",
        statusCode: 502,
      });
    }
    const expiresIn = Number(data.expires_in) || 14_400;
    cachedToken = {
      value: data.access_token,
      expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
    };
    return cachedToken.value;
  })();

  try {
    return await pendingToken;
  } finally {
    pendingToken = null;
  }
}

// Envoie un ZIP vers /tk-cdn/<id>.zip. Si Dropbox refuse le jeton d'accès
// (401), le jeton est renouvelé une fois et l'envoi est retenté.
async function uploadArchive(id, buffer) {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const remotePath = dropboxRemotePath(id);
  const arg = JSON.stringify({
    path: remotePath,
    mode: "overwrite",
    autorename: false,
    mute: true,
    strict_conflict: false,
  });

  for (let attempt = 1; ; attempt++) {
    const token = await getAccessToken({ force: attempt > 1 });
    const response = await fetchWithTimeout(
      UPLOAD_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Dropbox-API-Arg": arg,
        },
        body: buffer,
      },
      UPLOAD_TIMEOUT_MS
    );

    if (response.status === 401 && attempt === 1) {
      cachedToken = null;
      await response.text().catch(() => {});
      continue;
    }

    if (!response.ok) {
      const { summary } = await parseErrorBody(response);
      if (response.status === 401) {
        throw dropboxError(
          "Dropbox a refusé l'accès (jeton invalide ou révoqué). Vérifie DROPBOX_APP_KEY, DROPBOX_APP_SECRET et DROPBOX_REFRESH_TOKEN, puis réessaie.",
          { code: "DROPBOX_AUTH", statusCode: 502 }
        );
      }
      if (response.status === 429 || response.status >= 500) {
        throw dropboxError(
          `Dropbox a renvoyé une erreur temporaire (HTTP ${response.status}). Réessaie dans un instant.`,
          { code: "DROPBOX_TEMPORARY", statusCode: 502 }
        );
      }
      if (/insufficient_scope|missing_scope/i.test(summary)) {
        throw dropboxError(
          "Dropbox refuse l'envoi : l'application n'a pas la permission d'écrire des fichiers (files.content.write). Active-la dans l'App Console Dropbox, onglet Permissions, puis réessaie.",
          { code: "DROPBOX_SCOPE", statusCode: 403 }
        );
      }
      if (/path|conflict|malformed/i.test(summary)) {
        throw dropboxError(
          `Dropbox refuse le chemin ${remotePath} (${summary}). Vérifie que l'application est autorisée sur le bon dossier Dropbox.`,
          { code: "DROPBOX_PATH", statusCode: 502 }
        );
      }
      throw dropboxError(`Dropbox a refusé l'envoi (${summary}).`, {
        code: "DROPBOX_UPLOAD",
        statusCode: 502,
      });
    }

    const result = await response.json().catch(() => ({}));
    return {
      path: result.path_display || result.path_lower || remotePath,
      filename: result.name || `${id}.zip`,
      size: Number.isFinite(result.size) ? result.size : buffer.length,
    };
  }
}

// Construit l'archive du contenu et l'envoie sur Dropbox.
// L'état est enregistré dans job.dropbox (sending, sent, error) sans jamais
// toucher au statut du contenu ni à ses segments TikTok.
export async function sendContentToDropbox(id, { automatic = false } = {}) {
  const jobId = String(id || "").toLowerCase();
  if (!UUID_RE.test(jobId)) {
    throw dropboxError("Identifiant de contenu invalide.", { statusCode: 400 });
  }
  const job = getJob(jobId);
  if (!job) {
    throw dropboxError("Contenu introuvable sur ce serveur.", { statusCode: 404 });
  }
  if (job.status !== "done") {
    throw dropboxError("Seul un contenu prêt à lire peut être envoyé sur Dropbox.", {
      statusCode: 409,
    });
  }
  if (!config.dropboxConfigured) throw notConfiguredError();
  if (inFlight.has(jobId)) return inFlight.get(jobId);

  const task = (async () => {
    updateJob(jobId, {
      dropbox: { status: "sending", automatic, startedAt: Date.now(), error: null },
    });
    await saveJob(getJob(jobId) || job).catch(() => {});

    try {
      const { buffer, filename } = await buildBackupArchive([jobId]);
      const uploaded = await uploadArchive(jobId, buffer);
      const state = {
        status: "sent",
        automatic,
        path: uploaded.path,
        filename,
        size: uploaded.size,
        uploadedAt: Date.now(),
        error: null,
      };
      updateJob(jobId, { dropbox: state });
      await saveJob(getJob(jobId) || job).catch(() => {});
      return state;
    } catch (err) {
      const message =
        err?.userMessage || `Envoi sur Dropbox impossible : ${err?.message || "raison inconnue"}.`;
      const state = {
        status: "error",
        automatic,
        error: message,
        failedAt: Date.now(),
      };
      updateJob(jobId, { dropbox: state });
      await saveJob(getJob(jobId) || job).catch(() => {});
      const wrapped = new Error(message);
      wrapped.userMessage = message;
      wrapped.statusCode = Number.isFinite(err?.statusCode) ? err.statusCode : 502;
      wrapped.code = err?.code;
      wrapped.dropbox = state;
      throw wrapped;
    } finally {
      inFlight.delete(jobId);
    }
  })();

  inFlight.set(jobId, task);
  return task;
}
