// Sauvegarde des archives de contenu sur Dropbox.
// OAuth2 avec jeton de rafraîchissement : un jeton d'accès court est obtenu
// automatiquement, puis l'archive ZIP est envoyée par l'API content.
// Une erreur Dropbox ne change jamais le statut du contenu : elle est seulement
// enregistrée dans job.dropbox pour l'afficher dans Contenus.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildBackupArchive, MAX_ARCHIVE_BYTES } from "./archive.js";
import { config } from "./config.js";
import { getJob, listJobs, saveJob, updateJob, UUID_RE } from "./jobs.js";
import {
  buildStateArchive,
  computeStateSignature,
  extractStateCovers,
  hasSubstantiveState,
  MAX_STATE_ARCHIVE_BYTES,
  parseStateWorkersOnly,
  STATE_FILENAME,
} from "./state.js";
import { hasLocalWorkerStore, restoreWorkerStore } from "./workers.js";

const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const UPLOAD_URL = "https://content.dropboxapi.com/2/files/upload";
const LIST_URL = "https://api.dropboxapi.com/2/files/list_folder";
const LIST_CONTINUE_URL = "https://api.dropboxapi.com/2/files/list_folder/continue";
const DOWNLOAD_URL = "https://content.dropboxapi.com/2/files/download";
const DELETE_URL = "https://api.dropboxapi.com/2/files/delete_v2";
const REMOTE_DIR = "/tk-cdn";
const STATE_REMOTE_PATH = `${REMOTE_DIR}/${STATE_FILENAME}`;
const BACKUP_STATE_FILE = path.join(config.dataDir, "data", "dropbox-backup.json");
const TOKEN_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;
const LIST_TIMEOUT_MS = 45_000;
const DELETE_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const STARTUP_DELAY_MS = 10_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

let cachedToken = null; // { value, expiresAt }
let pendingToken = null;
const inFlight = new Map();

const DROPBOX_GENERIC_MESSAGE =
  "Le service de sauvegarde est indisponible pour le moment. Réessaie plus tard.";

function dropboxError(message, props = {}) {
  const technical = String(message || "");
  const visitor = /dropbox|DROPBOX_/i.test(technical) ? DROPBOX_GENERIC_MESSAGE : technical;
  if (visitor !== technical) console.warn("[dropbox]", technical);
  const error = new Error(visitor);
  error.userMessage = visitor;
  error.technicalMessage = technical;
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

export function dropboxStateRemotePath() {
  return STATE_REMOTE_PATH;
}

function loadBackupState() {
  try {
    const raw = JSON.parse(fs.readFileSync(BACKUP_STATE_FILE, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveBackupState(patch) {
  try {
    const current = loadBackupState();
    const next = { ...current, ...patch };
    fs.mkdirSync(path.dirname(BACKUP_STATE_FILE), { recursive: true });
    const tmp = `${BACKUP_STATE_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, BACKUP_STATE_FILE);
  } catch (err) {
    console.warn("[dropbox] état local de sauvegarde non enregistré :", err.message);
  }
}

export function getStateBackupInfo() {
  const state = loadBackupState();
  return state.state && typeof state.state === "object" ? state.state : null;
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

// Envoie un buffer ZIP vers un chemin Dropbox. Si Dropbox refuse le jeton
// d'accès (401), le jeton est renouvelé une fois et l'envoi est retenté.
async function uploadBuffer(remotePath, buffer, filename) {
  if (!config.dropboxConfigured) throw notConfiguredError();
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
      filename: result.name || filename,
      size: Number.isFinite(result.size) ? result.size : buffer.length,
    };
  }
}

// Envoie un ZIP vers /tk-cdn/<id>.zip.
async function uploadArchive(id, buffer) {
  return uploadBuffer(dropboxRemotePath(id), buffer, `${id}.zip`);
}

export async function uploadStateBuffer(buffer) {
  return uploadBuffer(STATE_REMOTE_PATH, buffer, STATE_FILENAME);
}

// Lit le corps d'une réponse avec un plafond strict, sans jamais charger plus
// que maxBytes en mémoire (même sans Content-Length ou avec un en-tête menteur).
async function readLimitedResponse(response, maxBytes, tooLargeMessage) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {}
    throw dropboxError(tooLargeMessage, { code: "DROPBOX_TOO_LARGE", statusCode: 413 });
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw dropboxError(tooLargeMessage, { code: "DROPBOX_TOO_LARGE", statusCode: 413 });
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw dropboxError(tooLargeMessage, { code: "DROPBOX_TOO_LARGE", statusCode: 413 });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, total);
}

// Télécharge la sauvegarde d'état complète (/tk-cdn/tkcdn-state.zip).
// Renvoie null si elle n'existe pas encore (ancienne sauvegarde Dropbox).
export async function downloadRemoteState() {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const response = await authorizedFetch(DOWNLOAD_URL, {
    headers: { "Dropbox-API-Arg": JSON.stringify({ path: STATE_REMOTE_PATH }) },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  if (!response.ok) {
    const { summary } = await parseErrorBody(response);
    if (response.status === 409 && /not_found/i.test(summary)) return null;
    throw remoteAccessError(
      response,
      summary,
      "télécharger la sauvegarde d'état",
      "files.content.read"
    );
  }
  return readLimitedResponse(
    response,
    MAX_STATE_ARCHIVE_BYTES,
    "Sauvegarde d'état Dropbox trop volumineuse (60 Mo maximum)."
  );
}

// Empreinte de ce qui part dans l'archive d'un contenu : elle change quand le
// contenu est renommé, repris ou réimporté. Le planificateur la compare à
// l'empreinte du dernier envoi pour éviter les renvois inutiles.
export function backupSignature(job) {
  if (!job || typeof job !== "object") return "";
  const segments = (Array.isArray(job.segments) ? job.segments : []).map((segment) => ({
    segment: segment?.segment || null,
    name: segment?.name || null,
    fileId: segment?.fileId || null,
    webUri: segment?.webUri || null,
  }));
  const payload = {
    id: job.id || null,
    name: job.name || null,
    token: job.token || null,
    createdAt: job.createdAt || null,
    finishedAt: job.finishedAt || null,
    importedAt: job.importedAt || null,
    duration: Number.isFinite(job.duration) ? job.duration : null,
    segments,
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

// Vrai si l'archive Dropbox correspond à la version actuelle du contenu.
export function isDropboxUpToDate(job) {
  const state = job?.dropbox;
  if (!state || state.status !== "sent") return false;
  if (typeof state.signature !== "string" || !state.signature) return false;
  return state.signature === backupSignature(job);
}

// Requête authentifiée vers l'API Dropbox : renouvelle le jeton une fois si
// Dropbox répond 401 (jeton expiré ou révoqué).
async function authorizedFetch(url, { headers = {}, body, timeoutMs }) {
  for (let attempt = 1; ; attempt++) {
    const token = await getAccessToken({ force: attempt > 1 });
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { ...headers, Authorization: `Bearer ${token}` },
        body,
      },
      timeoutMs
    );
    if (response.status === 401 && attempt === 1) {
      cachedToken = null;
      await response.text().catch(() => {});
      continue;
    }
    return response;
  }
}

function remoteAccessError(response, summary, action, permission) {
  if (response.status === 401) {
    return dropboxError(
      "Dropbox a refusé l'accès (jeton invalide ou révoqué). Vérifie DROPBOX_APP_KEY, DROPBOX_APP_SECRET et DROPBOX_REFRESH_TOKEN, puis réessaie.",
      { code: "DROPBOX_AUTH", statusCode: 502 }
    );
  }
  if (response.status === 429 || response.status >= 500) {
    return dropboxError(
      `Dropbox a renvoyé une erreur temporaire (HTTP ${response.status}). Réessaie dans un instant.`,
      { code: "DROPBOX_TEMPORARY", statusCode: 502 }
    );
  }
  if (/insufficient_scope|missing_scope/i.test(summary)) {
    return dropboxError(
      `Dropbox refuse de ${action} : l'application n'a pas la permission nécessaire (${permission}). Active-la dans l'App Console Dropbox, onglet Permissions, puis relance « npm run dropbox:auth » si besoin.`,
      { code: "DROPBOX_SCOPE", statusCode: 403 }
    );
  }
  return dropboxError(`Dropbox a refusé de ${action} (${summary}).`, {
    code: "DROPBOX_REMOTE",
    statusCode: 502,
  });
}

// Liste les archives ZIP présentes dans /tk-cdn sur Dropbox.
export async function listRemoteArchives() {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const files = [];
  const collect = (entries) => {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.[".tag"] !== "file") continue;
      const name = String(entry.name || "");
      if (!/\.zip$/i.test(name)) continue;
      const match =
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.zip$/i.exec(name);
      // Ignore le ZIP d'état complet (tkcdn-state.zip) et tout fichier non contenu.
      if (!match) continue;
      const uploadedAt = Date.parse(entry.client_modified || entry.server_modified || "") || null;
      files.push({
        name,
        path: entry.path_display || entry.path_lower || `${REMOTE_DIR}/${name}`,
        size: Number.isFinite(entry.size) ? entry.size : null,
        uploadedAt,
        contentId: match[1].toLowerCase(),
      });
    }
  };

  const permission = "files.metadata.read et files.content.read";
  let response = await authorizedFetch(LIST_URL, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: REMOTE_DIR, recursive: false, include_deleted: false, limit: 200 }),
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (!response.ok) {
    const { summary } = await parseErrorBody(response);
    if (
      response.status === 409 &&
      !/insufficient_scope|missing_scope/i.test(summary) &&
      /not_found/i.test(summary)
    ) {
      return { files: [], folderMissing: true };
    }
    throw remoteAccessError(response, summary, "lister les archives", permission);
  }
  let data = await response.json().catch(() => null);
  if (!data || !Array.isArray(data.entries)) {
    throw dropboxError("Réponse Dropbox inattendue : liste des archives illisible.", {
      code: "DROPBOX_LIST",
      statusCode: 502,
    });
  }
  collect(data.entries);

  let pages = 1;
  while (data.has_more && pages < 100) {
    response = await authorizedFetch(LIST_CONTINUE_URL, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cursor: data.cursor }),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    if (!response.ok) {
      const { summary } = await parseErrorBody(response);
      throw remoteAccessError(response, summary, "lister les archives", permission);
    }
    data = await response.json().catch(() => null);
    if (!data || !Array.isArray(data.entries)) {
      throw dropboxError("Réponse Dropbox inattendue : suite de liste illisible.", {
        code: "DROPBOX_LIST",
        statusCode: 502,
      });
    }
    collect(data.entries);
    pages++;
  }

  files.sort((a, b) => a.name.localeCompare(b.name));
  return { files, folderMissing: false };
}

// Liste tout le contenu de /tk-cdn, récursivement (fichiers et dossiers).
// Ne sort jamais de /tk-cdn : les autres fichiers Dropbox restent invisibles.
export async function listRemoteTree() {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const entries = [];
  const collect = (list) => {
    for (const entry of Array.isArray(list) ? list : []) {
      const tag = entry?.[".tag"] === "folder" ? "folder" : "file";
      const rawPath = String(entry?.path_display || entry?.path_lower || "");
      if (!rawPath || rawPath.toLowerCase() === REMOTE_DIR.toLowerCase()) continue;
      if (!rawPath.toLowerCase().startsWith(`${REMOTE_DIR}/`)) continue;
      const modified = Date.parse(entry.client_modified || entry.server_modified || "") || null;
      entries.push({
        tag,
        name: String(entry.name || rawPath.split("/").pop() || ""),
        path: rawPath,
        size: tag === "file" && Number.isFinite(entry.size) ? entry.size : 0,
        modifiedAt: modified,
      });
    }
  };

  const permission = "files.metadata.read";
  let response = await authorizedFetch(LIST_URL, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: REMOTE_DIR, recursive: true, include_deleted: false, limit: 200 }),
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (!response.ok) {
    const { summary } = await parseErrorBody(response);
    if (
      response.status === 409 &&
      !/insufficient_scope|missing_scope/i.test(summary) &&
      /not_found/i.test(summary)
    ) {
      return { entries: [], folderMissing: true };
    }
    throw remoteAccessError(response, summary, "lister le dossier /tk-cdn", permission);
  }
  let data = await response.json().catch(() => null);
  if (!data || !Array.isArray(data.entries)) {
    throw dropboxError("Réponse Dropbox inattendue : liste de /tk-cdn illisible.", {
      code: "DROPBOX_LIST",
      statusCode: 502,
    });
  }
  collect(data.entries);
  let pages = 1;
  while (data.has_more && pages < 200) {
    response = await authorizedFetch(LIST_CONTINUE_URL, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cursor: data.cursor }),
      timeoutMs: LIST_TIMEOUT_MS,
    });
    if (!response.ok) {
      const { summary } = await parseErrorBody(response);
      throw remoteAccessError(response, summary, "lister le dossier /tk-cdn", permission);
    }
    data = await response.json().catch(() => null);
    if (!data || !Array.isArray(data.entries)) {
      throw dropboxError("Réponse Dropbox inattendue : suite de la liste de /tk-cdn illisible.", {
        code: "DROPBOX_LIST",
        statusCode: 502,
      });
    }
    collect(data.entries);
    pages++;
  }
  return { entries, folderMissing: false };
}

// Supprime une entrée de /tk-cdn (fichier ou dossier, récursivement). Refuse
// tout chemin hors /tk-cdn et la sauvegarde d'état tkcdn-state.zip.
export async function deleteRemoteEntry(remotePath) {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const target = String(remotePath || "").replace(/\/+$/, "");
  const lower = target.toLowerCase();
  if (
    !lower.startsWith(`${REMOTE_DIR.toLowerCase()}/`) ||
    lower === `${REMOTE_DIR.toLowerCase()}` ||
    lower === STATE_REMOTE_PATH.toLowerCase() ||
    target.includes("/../") ||
    target.endsWith("/..")
  ) {
    throw dropboxError(`Suppression Dropbox refusée pour ce chemin : ${remotePath}`, {
      code: "DROPBOX_PATH",
      statusCode: 400,
    });
  }
  const response = await authorizedFetch(
    DELETE_URL,
    {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
      timeoutMs: DELETE_TIMEOUT_MS,
    }
  );
  if (!response.ok) {
    const { summary } = await parseErrorBody(response);
    if (response.status === 409 && /not_found/i.test(summary)) {
      return { ok: true, missing: true, path: target };
    }
    throw remoteAccessError(response, summary, "supprimer une archive", "files.content.write");
  }
  return { ok: true, missing: false, path: target };
}

// Télécharge une archive ZIP depuis Dropbox et renvoie son contenu binaire.
export async function downloadRemoteArchive(remotePath) {
  if (!config.dropboxConfigured) throw notConfiguredError();
  const pathArg = String(remotePath || "");
  const response = await authorizedFetch(DOWNLOAD_URL, {
    headers: { "Dropbox-API-Arg": JSON.stringify({ path: pathArg }) },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  if (!response.ok) {
    const { summary } = await parseErrorBody(response);
    if (/not_found/i.test(summary)) {
      throw dropboxError(
        `Archive introuvable dans Dropbox (${pathArg}) : elle a peut-être été supprimée.`,
        { code: "DROPBOX_NOT_FOUND", statusCode: 404 }
      );
    }
    throw remoteAccessError(response, summary, "télécharger l'archive", "files.content.read");
  }
  try {
    return await readLimitedResponse(
      response,
      MAX_ARCHIVE_BYTES,
      "Archive Dropbox trop volumineuse (10 Mo maximum)."
    );
  } catch (err) {
    if (err?.userMessage) throw err;
    const reason = err?.cause?.code || err?.message || "connexion interrompue";
    throw dropboxError(
      `Téléchargement de l'archive interrompu (erreur réseau : ${reason}). Réessaie dans un instant.`,
      { code: "DROPBOX_NETWORK", statusCode: 502 }
    );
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
  const signature = backupSignature(job);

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
        signature,
      };
      updateJob(jobId, { dropbox: state });
      await saveJob(getJob(jobId) || job).catch(() => {});
      return state;
    } catch (err) {
      const message =
        err?.userMessage || "Envoi de la sauvegarde impossible pour le moment. Réessaie plus tard.";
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

// ---------- Sauvegarde d'état complète (comptes, dossiers, jobs, couvertures) ----------

let stateInFlight = null;

// Construit et envoie le ZIP d'état /tk-cdn/tkcdn-state.zip. Sans changement
// d'empreinte, l'envoi est ignoré sauf avec force = true.
export async function sendStateToDropbox({ automatic = true, force = false } = {}) {
  if (!config.dropboxConfigured) throw notConfiguredError();
  if (stateInFlight) return stateInFlight;

  stateInFlight = (async () => {
    const signature = computeStateSignature();
    const previous = getStateBackupInfo();
    if (!force && previous?.status === "sent" && previous.signature === signature) {
      return { ...previous, skipped: true };
    }
    try {
      // Serveur vierge ou non restauré : ne jamais écraser une sauvegarde
      // d'état déjà présente sur Dropbox avec un état local vide.
      if (automatic && !force && previous?.status !== "sent" && !hasSubstantiveState()) {
        if (previous?.status === "remotePreserved") return { ...previous, skipped: true };
        const remoteState = await downloadRemoteState();
        if (remoteState) {
          const info = {
            status: "remotePreserved",
            automatic,
            path: STATE_REMOTE_PATH,
            filename: STATE_FILENAME,
            size: remoteState.length,
            checkedAt: Date.now(),
            error: null,
          };
          saveBackupState({ state: info });
          console.log(
            "[dropbox] sauvegarde d'état distante conservée : aucune donnée locale à envoyer pour l'instant."
          );
          return { ...info, skipped: true };
        }
      }
      let built = await buildStateArchive();
      // Une couverture devenue introuvable sur TikTok ne doit pas effacer les
      // octets déjà sauvegardés sur Dropbox : on les reprend de la sauvegarde
      // distante avant de renvoyer l'état complet.
      if (Array.isArray(built.missingCovers) && built.missingCovers.length > 0) {
        try {
          const remoteState = await downloadRemoteState();
          if (remoteState) {
            const fallbackCovers = extractStateCovers(remoteState, built.missingCovers);
            if (fallbackCovers.size > 0) {
              built = await buildStateArchive({ fallbackCovers });
            }
          }
        } catch (err) {
          console.warn(
            "[dropbox] couvertures de la sauvegarde distante non récupérées :",
            err.userMessage || err.message
          );
        }
      }
      const uploaded = await uploadStateBuffer(built.buffer);
      const info = {
        status: "sent",
        automatic,
        path: uploaded.path,
        filename: uploaded.filename,
        size: uploaded.size,
        uploadedAt: Date.now(),
        error: null,
        signature,
        warnings: built.warnings,
        summary: built.summary,
      };
      saveBackupState({ state: info });
      return info;
    } catch (err) {
      const message =
        err?.userMessage || "Sauvegarde impossible pour le moment. Réessaie plus tard.";
      const info = {
        status: "error",
        automatic,
        error: message,
        failedAt: Date.now(),
      };
      saveBackupState({ state: info });
      const wrapped = new Error(message);
      wrapped.userMessage = message;
      wrapped.statusCode = Number.isFinite(err?.statusCode) ? err.statusCode : 502;
      wrapped.code = err?.code;
      throw wrapped;
    }
  })();

  try {
    return await stateInFlight;
  } finally {
    stateInFlight = null;
  }
}

// ---------- Sauvegarde immédiate après un changement ----------

let stateChangeTimer = null;
let stateChangeReason = "changement";
let stateChangeRunning = null;

// Demande une sauvegarde d'état dès que possible (par exemple après une
// création, révocation ou mise à jour de worker). Les appels rapprochés sont
// regroupés en un seul envoi.
export function scheduleStateBackup(reason = "changement", { delayMs = 800 } = {}) {
  if (!config.dropboxConfigured) return null;
  stateChangeReason = reason;
  if (stateChangeTimer) return stateChangeTimer;
  stateChangeTimer = setTimeout(() => {
    stateChangeTimer = null;
    void runScheduledStateBackup(stateChangeReason);
  }, Math.max(0, delayMs));
  stateChangeTimer.unref?.();
  return stateChangeTimer;
}

async function runScheduledStateBackup(reason) {
  if (stateChangeRunning) {
    // Un envoi est déjà en cours : nouvelle passe juste après.
    if (!stateChangeTimer) {
      stateChangeTimer = setTimeout(() => {
        stateChangeTimer = null;
        void runScheduledStateBackup(stateChangeReason);
      }, 400);
      stateChangeTimer.unref?.();
    }
    return null;
  }
  const task = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let result;
      try {
        result = await sendStateToDropbox({ automatic: true });
      } catch (err) {
        console.warn(
          `[dropbox] sauvegarde immédiate de l'état impossible (${reason}) :`,
          err.userMessage || err.message
        );
        return null;
      }
      if (result?.skipped) return result;
      console.log(`[dropbox] état complet envoyé après changement (${reason}).`);
      const signature = computeStateSignature();
      const info = getStateBackupInfo();
      if (info?.status === "sent" && info.signature === signature) return result;
      // Un autre changement est survenu pendant l'envoi : on renvoie l'état.
    }
    return null;
  })();
  stateChangeRunning = task;
  try {
    return await task;
  } finally {
    stateChangeRunning = null;
  }
}

// Au démarrage d'un Dashboard sans configuration locale des workers
// (redéploiement, nouveau serveur, volume perdu), restaure workers.json depuis
// tkcdn-state.zip sur Dropbox. Les jetons existants restent donc valides.
export async function restoreWorkersFromRemoteState() {
  if (!config.dropboxConfigured) return { restored: false, reason: "not_configured" };
  if (hasLocalWorkerStore()) return { restored: false, reason: "local" };
  const stateBuffer = await downloadRemoteState();
  if (!stateBuffer) return { restored: false, reason: "absent" };
  const raw = parseStateWorkersOnly(stateBuffer);
  if (!raw || !Array.isArray(raw.workers) || raw.workers.length === 0) {
    return { restored: false, reason: "empty" };
  }
  const result = await restoreWorkerStore(raw);
  return { restored: true, workers: result.workers };
}

// ---------- Planificateur de sauvegarde ----------

let schedulerHandle = null;

// Une passe parcourt les contenus prêts localement et envoie ceux qui ne sont
// pas encore sur Dropbox ou dont la version a changé depuis le dernier envoi.
// Sans configuration Dropbox, il ne fait rien.
async function runDropboxBackupPass(trigger) {
  if (!config.dropboxConfigured) return { checked: 0, sent: 0, failed: 0, skipped: 0 };
  const summary = { checked: 0, sent: 0, failed: 0, skipped: 0 };
  let jobs = [];
  try {
    jobs = listJobs();
  } catch (err) {
    console.warn("[dropbox] lecture des contenus impossible :", err.message);
    return summary;
  }

  for (const job of jobs) {
    if (job?.status !== "done") continue;
    summary.checked++;
    if (job.dropbox?.status === "sending") {
      summary.skipped++;
      continue;
    }
    if (isDropboxUpToDate(job)) {
      summary.skipped++;
      continue;
    }
    const jobDir = path.join(config.outputsDir, job.id);
    if (
      !fs.existsSync(path.join(jobDir, "master.m3u8")) ||
      !fs.existsSync(path.join(jobDir, "enc.key"))
    ) {
      summary.skipped++;
      continue;
    }
    try {
      await sendContentToDropbox(job.id, { automatic: true });
      summary.sent++;
      console.log(`[dropbox] archive de ${job.id} envoyée (${trigger}).`);
    } catch (err) {
      summary.failed++;
      console.warn(`[dropbox] sauvegarde de ${job.id} impossible :`, err.message);
    }
  }

  let state = { status: "skipped" };
  try {
    const result = await sendStateToDropbox({ automatic: true });
    state = result.skipped
      ? { status: "skipped" }
      : {
          status: "sent",
          uploadedAt: result.uploadedAt,
          size: result.size,
          warnings: result.warnings || [],
          summary: result.summary || null,
        };
    if (!result.skipped) {
      console.log(`[dropbox] état complet (comptes, médias, couvertures) envoyé (${trigger}).`);
    }
  } catch (err) {
    summary.failed++;
    state = { status: "error", error: err.message };
    console.warn(`[dropbox] sauvegarde d'état impossible :`, err.message);
  }

  if (summary.sent > 0 || summary.failed > 0 || state.status === "sent") {
    console.log(
      `[dropbox] sauvegarde ${trigger} : ${summary.sent} contenu(s) envoyé(s), ${summary.failed} en échec, ${summary.skipped} à jour ou ignoré(s), état=${state.status}.`
    );
  }
  return { ...summary, state };
}

// Démarre le planificateur : une passe peu après le démarrage (rattrapage),
// puis une passe toutes les DROPBOX_BACKUP_INTERVAL_MINUTES minutes (30 par défaut).
export function startDropboxScheduler({ startupDelayMs = STARTUP_DELAY_MS } = {}) {
  if (!config.dropboxConfigured) return null;
  if (schedulerHandle) return schedulerHandle;

  const intervalMs = Math.max(1000, Math.round(config.dropboxBackupIntervalMinutes * 60_000));
  let pending = null;
  const runOnce = (trigger = "planifiée") => {
    if (pending) return pending;
    pending = runDropboxBackupPass(trigger).finally(() => {
      pending = null;
    });
    return pending;
  };

  const startupTimer = setTimeout(() => {
    void runOnce("rattrapage au démarrage");
  }, Math.max(0, startupDelayMs));
  const interval = setInterval(() => {
    void runOnce("planifiée");
  }, intervalMs);
  startupTimer.unref?.();
  interval.unref?.();

  schedulerHandle = {
    intervalMs,
    runOnce,
    stop() {
      clearTimeout(startupTimer);
      clearInterval(interval);
      schedulerHandle = null;
    },
  };
  return schedulerHandle;
}
