// Workers FFmpeg et file de traitements distribuée.
// Le serveur principal reste la source de vérité : il garde les comptes, les
// médias, l'état des jobs (job.json), les clés et Dropbox. Un worker externe
// (processus `node worker.js`) s'authentifie avec un jeton, télécharge la vidéo
// source, convertit avec FFmpeg, envoie les segments à TikTok puis renvoie la
// playlist et sa progression. Un bail (lease) empêche deux workers d'exécuter
// le même job ; si le worker disparaît, le job est remis en file.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import {
  getJob,
  hasAllSegments,
  listActiveJobs,
  listJobs,
  listJobSummaries,
  publicJob,
  saveJob,
  updateJob,
  UUID_RE,
} from "./jobs.js";
import { notifyJobError, notifyWorkerLost } from "./telegram.js";
import { deleteImages, isAdSiteCdnUrl, listLibrary } from "./tiktok.js";
import {
  BUNDLE_BMP_DATA_OFFSET,
  BUNDLE_BMP_HEADER_BYTES,
  BUNDLE_BMP_MAX_FILE_BYTES,
  bundleBmpHeightForFileSize,
} from "./bundle.js";
import {
  cancelRelayUpload,
  confirmRelaySourceSpooled,
  hasRelaySession,
} from "./upload-relay.js";
import { deleteHfSegments, isHfEnabled, isHfPath } from "./huggingface.js";
import { workerPackageInfo } from "./worker-package.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const BUNDLE_ID_RE = /^bundle_\d{5}$/;
const ACTIVE_WORK_STATUSES = ["converting", "uploading", "finalizing"];
const DATA_DIR = path.join(config.dataDir, "data");
const STORE_PATH = path.join(DATA_DIR, "workers.json");

const store = { workers: [], priority: [] };
let storeLoaded = false;
let wakeLocalWorkerHandler = null;
// Réveille tout de suite le worker local quand un job vient d'être mis en file
// (sinon sa boucle sonde à intervalle croissant au repos).
export function wakeLocalWorker() {
  try {
    wakeLocalWorkerHandler?.();
  } catch {
    // un échec de réveil ne doit jamais casser la mise en file
  }
}
let storeChangeHandler = null;
const runtimeWorkers = new Map(); // workerId -> { id, name, source, concurrency, lastSeen, registeredAt, version }
const envUpdateRequests = new Map(); // workerId (jeton partagé) -> date de demande de mise à jour
let managerStarted = false;

export class WorkerError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "WorkerError";
    this.statusCode = statusCode;
    this.userMessage = message;
  }
}

function leaseMs() {
  return config.workers.leaseSeconds * 1000;
}

export function heartbeatIntervalMs() {
  // Avec le bail par défaut de 180 s : un heartbeat toutes les 60 s.
  return Math.min(60_000, Math.max(200, Math.floor(leaseMs() / 3)));
}

// Fenêtre pendant laquelle un worker est vu « en ligne » : au moins deux
// intervalles de heartbeat + 5 s de marge, plafonnée au bail. Un worker qui
// respecte l'intervalle reste donc en ligne, et un worker arrêté passe hors
// ligne au plus tard à l'expiration de son bail.
export function offlineWindowMs() {
  return Math.min(leaseMs(), Math.max(3000, heartbeatIntervalMs() * 2 + 5000));
}

function cleanWorkerVersion(raw) {
  const value = String(raw ?? "").trim();
  if (!value || value.length > 64 || !/^[A-Za-z0-9._+-]+$/.test(value)) return null;
  return value;
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function safeEqualHex(a, b) {
  try {
    const left = Buffer.from(String(a), "utf8");
    const right = Buffer.from(String(b), "utf8");
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function safeName(raw, fallback = "Worker") {
  const clean = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 60);
  return clean || fallback;
}

function clampConcurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(config.workers.maxConcurrency, Math.max(1, Math.round(n)));
}

const ENV_WORKER_ID_RE = /^env-[0-9a-f]{8}-[0-9a-f]{8}$/;

// Ordre de priorité : uniquement des identifiants de workers externes
// (jeton dédié ou jeton partagé), sans le worker local ni les doublons.
function normalizePriorityIds(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const value of list.slice(0, 500)) {
    const id = typeof value === "string" ? value.trim() : "";
    if (!id || id === "local" || seen.has(id)) continue;
    if (!UUID_RE.test(id) && !ENV_WORKER_ID_RE.test(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// ---------- Stockage des jetons de workers (hash uniquement) ----------

export function loadWorkerStore() {
  if (storeLoaded) return store;
  storeLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
    if (raw && Array.isArray(raw.workers)) {
      store.workers = raw.workers
        .filter(
          (entry) =>
            entry &&
            UUID_RE.test(String(entry.id || "")) &&
            typeof entry.tokenHash === "string" &&
            entry.name
        )
        .map((entry) => ({
          id: entry.id,
          name: safeName(entry.name),
          tokenHash: entry.tokenHash,
          concurrency: clampConcurrency(entry.concurrency),
          createdAt: Number(entry.createdAt) || Date.now(),
          version: cleanWorkerVersion(entry.version),
          updateRequestedAt: Number(entry.updateRequestedAt) || null,
          updatedAt: Number(entry.updatedAt) || null,
        }));
      // Nettoie les identifiants de workers dédiés supprimés ; les workers
      // à jeton partagé sont reconnus à leur format d'identifiant.
      const knownIds = new Set(store.workers.map((entry) => entry.id));
      store.priority = normalizePriorityIds(raw.priority).filter(
        (id) => knownIds.has(id) || ENV_WORKER_ID_RE.test(id)
      );
    }
  } catch {
    // Fichier absent ou illisible : aucun worker enregistré.
  }
  return store;
}

// Appelé après chaque écriture de workers.json (création, révocation, mise à
// jour, version d'un worker). Le serveur y branche la sauvegarde Dropbox
// immédiate ; sans handler (tests unitaires, worker), il ne se passe rien.
export function setWorkerStoreChangeHandler(handler) {
  storeChangeHandler = typeof handler === "function" ? handler : null;
}

async function saveWorkerStore({ notify = true } = {}) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = path.join(DATA_DIR, `.workers.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    await fsp.writeFile(
      tmp,
      JSON.stringify({ version: 1, workers: store.workers, priority: store.priority }, null, 2),
      {
        encoding: "utf8",
        mode: 0o600,
      }
    );
    await fsp.rename(tmp, STORE_PATH);
    await fsp.chmod(STORE_PATH, 0o600).catch(() => {});
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  if (notify) {
    try {
      storeChangeHandler?.();
    } catch {
      // La sauvegarde Dropbox ne doit jamais bloquer la gestion des workers.
    }
  }
}

// Vrai si un fichier workers.json local existe déjà (même vide après
// révocation de tous les workers) : il est alors prioritaire sur Dropbox au
// démarrage et n'est pas écrasé par une ancienne sauvegarde.
export function hasLocalWorkerStore() {
  loadWorkerStore();
  return store.workers.length > 0 || fs.existsSync(STORE_PATH);
}

// Instantané pour tkcdn-state.zip : uniquement des empreintes SHA-256, jamais
// de jeton en clair.
export function exportWorkerStoreSnapshot() {
  loadWorkerStore();
  return {
    version: 1,
    workers: store.workers.map((entry) => ({
      id: entry.id,
      name: entry.name,
      tokenHash: entry.tokenHash,
      concurrency: entry.concurrency,
      createdAt: entry.createdAt,
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.updateRequestedAt ? { updateRequestedAt: entry.updateRequestedAt } : {}),
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    })),
    priority: [...store.priority],
  };
}

// Valide un instantané workers.json avant toute écriture (restauration
// Dropbox). Lève une erreur claire si une entrée est invalide ou en double.
export function prepareWorkerStoreSnapshot(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray(raw.workers)
      ? raw.workers
      : null;
  if (!list) throw new Error("Configuration des workers illisible.");
  if (list.length > 500) throw new Error("Trop de workers dans la sauvegarde.");
  const seenIds = new Set();
  const seenNames = new Set();
  const workers = [];
  const priority = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.priority : null;
  if (priority !== null && priority !== undefined && !Array.isArray(priority)) {
    throw new Error("Ordre de priorité des workers invalide dans la sauvegarde.");
  }
  for (const entry of list) {
    if (!entry || typeof entry !== "object") throw new Error("Entrée de worker invalide.");
    const id = String(entry.id || "");
    if (!UUID_RE.test(id) || seenIds.has(id)) {
      throw new Error("Identifiant de worker invalide dans la sauvegarde.");
    }
    const tokenHash = String(entry.tokenHash || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) {
      throw new Error("Empreinte de jeton invalide dans la sauvegarde.");
    }
    const name = safeName(entry.name, "");
    if (!name || seenNames.has(name.toLowerCase())) {
      throw new Error("Nom de worker invalide ou en double dans la sauvegarde.");
    }
    seenIds.add(id);
    seenNames.add(name.toLowerCase());
    workers.push({
      id,
      name,
      tokenHash,
      concurrency: clampConcurrency(entry.concurrency),
      createdAt: Number(entry.createdAt) || Date.now(),
      version: cleanWorkerVersion(entry.version),
      updateRequestedAt: Number(entry.updateRequestedAt) || null,
      updatedAt: Number(entry.updatedAt) || null,
    });
  }
  const knownIds = new Set(workers.map((entry) => entry.id));
  const cleanPriority = normalizePriorityIds(priority).filter(
    (id) => knownIds.has(id) || ENV_WORKER_ID_RE.test(id)
  );
  return { version: 1, workers, priority: cleanPriority };
}

// Remplace la configuration locale des workers par celle de la sauvegarde
// Dropbox et l'écrit avec droits 600.
export async function restoreWorkerStore(raw) {
  const snapshot = prepareWorkerStoreSnapshot(raw);
  loadWorkerStore();
  store.workers = snapshot.workers;
  store.priority = snapshot.priority;
  await saveWorkerStore({ notify: false });
  return { workers: store.workers.length };
}

function publicWorkerRecord(record) {
  return {
    id: record.id,
    name: record.name,
    concurrency: record.concurrency,
    createdAt: record.createdAt,
  };
}

// Ordre effectif des workers externes : l'ordre enregistré, puis les workers
// créés ou connectés après (workers dédiés par date de création, workers à jeton
// partagé par date de connexion). Le worker local n'y figure jamais.
export function effectiveWorkerPriority() {
  loadWorkerStore();
  const defaults = store.workers.map((record) => record.id);
  const known = new Set(defaults);
  const envRuntime = [...runtimeWorkers.values()]
    .filter((runtime) => runtime.source === "env" && !known.has(runtime.id))
    .sort((a, b) => (a.registeredAt || 0) - (b.registeredAt || 0));
  for (const runtime of envRuntime) {
    defaults.push(runtime.id);
    known.add(runtime.id);
  }
  const ordered = [];
  const seen = new Set();
  for (const id of store.priority) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of defaults) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

// Enregistre l'ordre de priorité choisi par l'administrateur. Les workers
// inconnus ou supprimés sont ignorés, les workers absents de la liste sont
// ajoutés à la fin dans l'ordre par défaut.
export async function setWorkerPriority(rawOrder) {
  if (!Array.isArray(rawOrder)) {
    throw new WorkerError("Ordre de priorité invalide : une liste d'identifiants est attendue.", 400);
  }
  if (rawOrder.length > 500) {
    throw new WorkerError("Trop de workers dans l'ordre de priorité.", 400);
  }
  const current = effectiveWorkerPriority();
  const known = new Set(current);
  const ordered = [];
  const seen = new Set();
  for (const value of rawOrder) {
    if (value === "local") {
      throw new WorkerError("Le serveur principal ne participe pas à l'ordre de priorité.", 400);
    }
    const id = typeof value === "string" ? value.trim() : "";
    if (!id || seen.has(id) || !known.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of current) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  store.priority = ordered;
  await saveWorkerStore();
  return { ok: true, priority: [...store.priority] };
}

export async function createManagedWorker({ name, concurrency } = {}) {
  loadWorkerStore();
  const cleanName = safeName(name, "");
  if (!cleanName) throw new WorkerError("Le nom du worker est obligatoire.", 400);
  if (
    store.workers.some((entry) => entry.name.toLowerCase() === cleanName.toLowerCase())
  ) {
    throw new WorkerError("Un worker porte déjà ce nom.", 409);
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const record = {
    id: crypto.randomUUID(),
    name: cleanName,
    tokenHash: hashToken(token),
    concurrency: clampConcurrency(concurrency ?? 1),
    createdAt: Date.now(),
  };
  store.workers.push(record);
  try {
    await saveWorkerStore();
  } catch (err) {
    store.workers = store.workers.filter((entry) => entry.id !== record.id);
    throw err;
  }
  return { worker: publicWorkerRecord(record), token };
}

export async function deleteManagedWorker(id) {
  loadWorkerStore();
  if (!UUID_RE.test(String(id || ""))) throw new WorkerError("Worker introuvable.", 404);
  const index = store.workers.findIndex((entry) => entry.id === id);
  if (index < 0) throw new WorkerError("Worker introuvable.", 404);
  const [record] = store.workers.splice(index, 1);
  store.priority = store.priority.filter((entryId) => entryId !== id);
  await saveWorkerStore();
  runtimeWorkers.delete(id);
  // Les jobs en cours sur ce worker sont remis en file (ou en échec si le
  // nombre d'essais est atteint).
  for (const job of listJobs()) {
    if (job.queue !== "distributed") continue;
    if (job.workerId !== id) continue;
    if (!ACTIVE_WORK_STATUSES.includes(job.status)) continue;
    await releaseJobForRetryOrFail(
      job,
      `Worker « ${record.name} » révoqué pendant le traitement.`,
      { retryable: true }
    );
  }
  return { ok: true, id, name: record.name };
}

// ---------- Authentification des workers ----------

export function authenticateWorkerToken(rawToken, instanceName = "") {
  loadWorkerStore();
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token || token.length > 512) return null;
  const digest = hashToken(token);
  if (config.workers.token && safeEqualHex(digest, hashToken(config.workers.token))) {
    // Avec le jeton partagé, chaque instance est identifiée par son nom
    // (WORKER_NAME) pour garder une capacité et des jobs distincts.
    const cleanName = safeName(instanceName, "");
    return {
      workerId: `env-${digest.slice(0, 8)}-${hashToken(cleanName).slice(0, 8)}`,
      name: cleanName || null,
      source: "env",
      record: null,
    };
  }
  for (const record of store.workers) {
    if (safeEqualHex(digest, record.tokenHash)) {
      return {
        workerId: record.id,
        name: record.name,
        source: "ui",
        record,
      };
    }
  }
  return null;
}

export function workerAuthFromRequest(req) {
  const header = String(req.headers?.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const instanceName = String(req.headers?.["x-worker-name"] || "").slice(0, 120);
  return authenticateWorkerToken(match[1], instanceName);
}

function touchWorker(auth, { name, concurrency, version } = {}) {
  const now = Date.now();
  const declared = clampConcurrency(concurrency);
  const record = auth.record || null;
  const effective = record ? Math.min(declared, record.concurrency) : declared;
  const displayName = record
    ? record.name
    : auth.name || safeName(name, "Worker externe");
  const existing = runtimeWorkers.get(auth.workerId);
  if (!existing && runtimeWorkers.size >= 500) {
    let oldestId = null;
    let oldestSeen = Infinity;
    for (const [id, entry] of runtimeWorkers) {
      if (entry.source !== "env" || id === auth.workerId) continue;
      if (entry.lastSeen < oldestSeen) {
        oldestSeen = entry.lastSeen;
        oldestId = id;
      }
    }
    if (oldestId) runtimeWorkers.delete(oldestId);
  }
  const runtime = {
    id: auth.workerId,
    name: displayName,
    source: auth.source,
    declaredConcurrency: declared,
    concurrency: effective,
    lastSeen: now,
    registeredAt: existing?.registeredAt || now,
    version: cleanWorkerVersion(version) || existing?.version || null,
  };
  runtimeWorkers.set(auth.workerId, runtime);
  return runtime;
}

function updateHint(auth, runtime) {
  const pkg = workerPackageInfo({ root: config.root });
  const record = auth.record || null;
  const pending = record
    ? Boolean(record.updateRequestedAt)
    : envUpdateRequests.has(auth.workerId);
  const version = runtime?.version || null;
  return {
    // Un worker qui n'envoie pas encore sa version (ancien code) continue de
    // recevoir des jobs : il se met à jour avec « tk update » une première fois.
    requested: Boolean(pending && version && version !== pkg.version),
    pending,
    version: pkg.version,
    checksum: pkg.checksum,
    workerVersion: version,
  };
}

async function syncWorkerUpdateState(auth, runtime) {
  const pkg = workerPackageInfo({ root: config.root });
  const record = auth.record || null;
  const version = runtime?.version || null;
  let changed = false;
  if (record) {
    if (version && record.version !== version) {
      record.version = version;
      changed = true;
    }
    if (record.updateRequestedAt && version && version === pkg.version) {
      record.updateRequestedAt = null;
      record.updatedAt = Date.now();
      changed = true;
    }
    if (changed) await saveWorkerStore();
  } else if (envUpdateRequests.has(auth.workerId) && version && version === pkg.version) {
    envUpdateRequests.delete(auth.workerId);
  }
}

// Demande la mise à jour d'un worker (ou de tous). Le worker applique la mise à
// jour à son prochain contact (heartbeat ou claim) puis renvoie sa nouvelle version.
export async function requestWorkerUpdate({ id, all } = {}) {
  loadWorkerStore();
  const pkg = workerPackageInfo({ root: config.root });
  const now = Date.now();
  const targets = [];
  if (all === true) {
    for (const record of store.workers) {
      record.updateRequestedAt = now;
      targets.push({ id: record.id, name: record.name });
    }
    for (const runtime of runtimeWorkers.values()) {
      if (runtime.source !== "env") continue;
      envUpdateRequests.set(runtime.id, now);
      targets.push({ id: runtime.id, name: runtime.name });
    }
    if (store.workers.length > 0) await saveWorkerStore();
    return { ok: true, all: true, latestVersion: pkg.version, workers: targets };
  }
  const workerId = typeof id === "string" ? id : "";
  if (!workerId || workerId === "local") {
    throw new WorkerError("Worker introuvable ou non mis à jour par le paquet.", 404);
  }
  const record = store.workers.find((entry) => entry.id === workerId);
  if (record) {
    record.updateRequestedAt = now;
    await saveWorkerStore();
    targets.push({ id: record.id, name: record.name });
  } else if (runtimeWorkers.has(workerId) && runtimeWorkers.get(workerId).source === "env") {
    envUpdateRequests.set(workerId, now);
    targets.push({ id: workerId, name: runtimeWorkers.get(workerId).name });
  } else {
    throw new WorkerError("Worker introuvable.", 404);
  }
  return { ok: true, latestVersion: pkg.version, workers: targets, requestedAt: now };
}

export function workerTikTokConfig() {
  const adSite = config.tiktok?.adSite || {};
  const hasAdSite = Boolean(adSite.uploadUrl);
  const hasHf = Boolean(String(config.hf?.token || "").trim());
  if (!config.tiktokConfigured && !hasAdSite && !hasHf) return null;
  const payload = {
    orgId: config.tiktok.orgId || "",
    cookie: config.tiktok.cookie || "",
    csrfToken: config.tiktok.csrfToken || "",
  };
  if (hasHf) {
    // Le worker envoie les segments sur Hugging Face avec la configuration du
    // Dashboard : HF_TOKEN n'est pas obligatoire dans le .env du worker. Le
    // jeton n'est transmis qu'avec un job réclamé, jamais dans le heartbeat.
    payload.hf = {
      token: String(config.hf.token).trim(),
      repo: String(config.hf.repo || "snapttkk/tk-cdn").trim(),
    };
  }
  if (hasAdSite) {
    // Le worker envoie les bundles ad-site directement à TikTok avec la
    // configuration du Dashboard : aucune variable ad-site sur Altare.
    payload.adSite = {
      uploadUrl: adSite.uploadUrl,
      cookie: adSite.cookie || "",
      csrfToken: adSite.csrfToken || "",
      origin: adSite.origin || "",
      referer: adSite.referer || "",
      advertiserId: adSite.advertiserId || "",
      accessToken: adSite.accessToken || "",
      fileField: adSite.fileField || "Filedata",
      cdnHosts: Array.isArray(adSite.cdnHosts) ? [...adSite.cdnHosts] : [],
    };
    payload.bundle = {
      targetBytes: Number(adSite.bundleTargetBytes) || 30 * 1024 * 1024,
      maxSegments: Number(adSite.bundleMaxSegments) || 8,
    };
  }
  return payload;
}

// ---------- Mode distribué ----------

export function hasRecentExternalWorker(now = Date.now()) {
  const offlineMs = offlineWindowMs();
  for (const runtime of runtimeWorkers.values()) {
    if (runtime.source === "local") continue;
    if (now - runtime.lastSeen <= offlineMs) return true;
  }
  return false;
}

export function isDistributedMode() {
  const setting = config.workers.distributedSetting;
  if (setting === "on") return true;
  if (setting === "off") return false;
  if (!config.workers.localEnabled) return true;
  return hasRecentExternalWorker();
}

// Vrai si un envoi de fichier en mode distribué peut être relayé vers un
// worker : le worker local intégré est activé, ou un worker externe est vu en
// ligne récemment. Sinon, l'utilisateur reçoit un message clair tout de suite.
export function canAcceptDistributedUpload() {
  if (config.workers.localEnabled) return true;
  return hasRecentExternalWorker();
}

// ---------- File : bail, reprise et progression ----------

function jobSourcePath(id) {
  return path.join(config.outputsDir, id, "source");
}

async function cleanupTikTokJobArtifacts(job) {
  if (!config.tiktokConfigured) return;
  // Mode ad-site : aucun fichier de la bibliothèque Creative n'a été créé pour
  // ce job (les bundles .image ne sont pas des images Material) ; inutile de
  // parcourir la bibliothèque TikTok.
  if (
    job?.storage === "adsite" ||
    job?.storage === "hf" ||
    (Array.isArray(job?.bundles) && job.bundles.length > 0 &&
      Array.isArray(job?.segments) && job.segments.every((entry) => entry?.storage === "adsite")) ||
    (Array.isArray(job?.segments) &&
      job.segments.length > 0 &&
      job.segments.every((entry) => entry?.storage === "hf" || !entry?.webUri))
  ) {
    return;
  }
  try {
    const library = await listLibrary();
    const prefix = `${job.id}-seg_`;
    // Uniquement les images préfixées par l'identifiant de ce job : on ne
    // supprime jamais un file_id arbitraire trouvé dans job.segments.
    const ids = new Set();
    for (const image of library) {
      if (String(image.name || "").startsWith(prefix)) ids.add(String(image.fileId));
    }
    if (ids.size > 0) {
      const results = await deleteImages([...ids]);
      const failed = results.find((result) => !result.ok);
      if (failed) {
        console.warn(`[workers ${job.id}] nettoyage TikTok incomplet : ${failed.error}`);
      }
    }
  } catch (err) {
    console.warn(`[workers ${job.id}] nettoyage TikTok impossible : ${err.message}`);
  }
}

function clearDistributedRunFields() {
  return {
    error: null,
    finishedAt: null,
    retry: null,
    workerId: null,
    workerName: null,
    leaseId: null,
    leasedAt: null,
    leaseExpiresAt: null,
    segments: [],
    segmentsTotal: 0,
    segmentsGenerated: 0,
    segmentsUploaded: 0,
    convertDuration: null,
    convertOutTime: 0,
    convertSpeed: null,
    encodeMode: null,
    encodeLabel: null,
    videoAction: null,
    audioAction: null,
    duration: null,
    convertStartedAt: null,
    uploadStartedAt: null,
    finalizingStartedAt: null,
    downloadStartedAt: null,
    downloadUpdatedAt: null,
    downloadReceived: null,
    downloadTotal: null,
    downloadedAt: null,
    playerUrl: null,
    completing: false,
    waitingForWorker: false,
  };
}

// Chemins distants d'un job, segments et bundles confondus.
function collectHfPaths(job) {
  const paths = [];
  const add = (value) => {
    if (isHfPath(value) && !paths.includes(value)) paths.push(value);
  };
  for (const segment of Array.isArray(job?.segments) ? job.segments : []) {
    add(segment?.hfPath);
  }
  for (const bundle of Array.isArray(job?.bundles) ? job.bundles : []) {
    add(bundle?.hfPath);
    for (const segment of Array.isArray(bundle?.segments) ? bundle.segments : []) {
      add(segment?.hfPath);
    }
  }
  return paths;
}

// Annule définitivement un job actif : le statut passe à « cancelled » (terminal,
// jamais repris ni remis en file), le bail est libéré, la source relayée est
// coupée, les segments déjà envoyés sont supprimés du stockage et les images
// classiques du job sont retirées de la bibliothèque. Le marquage est synchrone
// avant le premier await pour qu'aucun worker ne puisse reprendre le job.
export async function cancelWorkerJob(job, { reason = "Conversion annulée." } = {}) {
  const id = job.id;
  const now = Date.now();
  const hfPaths = collectHfPaths(job);
  const snapshot = {
    ...job,
    segments: Array.isArray(job.segments) ? [...job.segments] : [],
    bundles: Array.isArray(job.bundles) ? [...job.bundles] : [],
  };
  updateJob(id, {
    status: "cancelled",
    stage: "cancelled",
    error: reason,
    finishedAt: now,
    cancelledAt: now,
    retry: null,
    leaseId: null,
    leasedAt: null,
    leaseExpiresAt: null,
    workerId: null,
    workerName: null,
    completing: false,
    waitingForWorker: false,
    segments: [],
    bundles: [],
    segmentsTotal: 0,
    segmentsGenerated: 0,
    segmentsUploaded: 0,
  });
  if (job.sourceMode === "relay") {
    try {
      cancelRelayUpload(id, reason);
    } catch {
      // session d'envoi déjà fermée
    }
  }
  await saveJob(getJob(id) || job).catch(() => {});
  let deletedRemote = 0;
  if (hfPaths.length > 0 && isHfEnabled()) {
    try {
      const result = await deleteHfSegments(hfPaths);
      deletedRemote = Number(result?.deleted) || hfPaths.length;
    } catch (err) {
      console.warn(`[workers ${id}] suppression des segments distants impossible : ${err.message}`);
    }
  }
  await cleanupTikTokJobArtifacts(snapshot);
  return { ok: true, status: "cancelled", deletedRemote };
}

function jobSourceAvailable(job) {
  const sourceMode = job.sourceMode || "file";
  if (sourceMode === "remote") {
    return typeof job.sourceRemote?.url === "string" && job.sourceRemote.url.length > 0;
  }
  // Envoi relayé : la source n'est conservée que si le worker qui l'a reçue
  // l'a gardée sur son disque (sourceRetained).
  if (sourceMode === "relay") return Boolean(job.sourceRetained?.workerId);
  return fs.existsSync(jobSourcePath(job.id));
}

// Vrai si le worker a reçu toute la vidéo relayée (l'envoi navigateur est
// terminé) : la source complète est alors sur son disque de travail.
function relaySourceDelivered(job) {
  if ((job?.sourceMode || "") !== "relay") return false;
  if (!job.workerId) return false;
  if (job.uploadComplete === true) return true;
  const size = Number(job.size);
  const received = Number(job.relayReceived);
  return Number.isFinite(size) && size > 0 && Number.isFinite(received) && received >= size;
}

// Enregistre la source complète comme conservée sur le disque du worker qui
// l'a reçue, même si ce worker n'a pas eu le temps de le signaler (coupure,
// redémarrage). Le job restera réservé à ce worker et repartira dès son retour.
function retainDeliveredRelaySource(job, now = Date.now()) {
  if (!relaySourceDelivered(job)) return false;
  if (job.sourceRetained?.workerId) return true;
  const size =
    Number(job.relayReceived) > 0
      ? Number(job.relayReceived)
      : Number(job.size) > 0
        ? Number(job.size)
        : null;
  const retained = {
    workerId: job.workerId,
    workerName: job.workerName || null,
    size,
    at: now,
  };
  updateJob(job.id, { sourceRetained: retained });
  job.sourceRetained = retained;
  return true;
}

// Remet un job distribué en file si des essais restent et que la source est
// toujours disponible ; sinon marque le job en échec avec un message clair.
// workerLost : le worker a disparu (bail expiré, redémarrage). Le job attend
// alors son retour, sans compter la perte comme un essai et sans basculer sur
// le serveur ; une source relayée complète reste référencée sur ce worker.
async function releaseJobForRetryOrFail(job, reason, { retryable = true, workerLost = false } = {}) {
  const current = getJob(job.id) || job;
  const now = Date.now();
  const attempts = Number(current.attempts) || 0;
  const sourceMode = current.sourceMode || "file";
  const lostByWorker = Boolean(workerLost);
  if (lostByWorker) notifyWorkerLost(current, reason);
  if (lostByWorker && sourceMode === "relay") {
    retainDeliveredRelaySource(current, now);
  }
  const sourceAvailable = jobSourceAvailable(current);
  const hadSegments =
    (Array.isArray(current.segments) && current.segments.length > 0) ||
    (Number(current.segmentsUploaded) || 0) > 0;
  const allSent = hasAllSegments(current);
  const sentTotal = Number(current.segmentsTotal) || (Array.isArray(current.segments) ? current.segments.length : 0);
  const sentUploaded = Math.max(
    Number(current.segmentsUploaded) || 0,
    Array.isArray(current.segments) ? current.segments.length : 0
  );
  // Tous les segments sont déjà sur TikTok avec leur image : inutile de
  // relancer une conversion complète. Le job passe en échec avec la reprise
  // possible (finalisation sans renvoyer la vidéo).
  const keepForWorker = lostByWorker && sourceAvailable && !allSent;
  if (
    (retryable && attempts < config.workers.maxAttempts && sourceAvailable && !allSent) ||
    keepForWorker
  ) {
    const previousWorker = current.workerName || null;
    const nextAttempts = lostByWorker ? Math.max(0, attempts - 1) : attempts;
    updateJob(current.id, {
      ...clearDistributedRunFields(),
      status: "queued",
      stage: "queued",
      waitingForWorker: lostByWorker,
      attempts: nextAttempts,
      needsCleanup: Boolean(current.needsCleanup) || hadSegments,
      lastWorkerName: previousWorker,
    });
    await saveJob(getJob(current.id) || current).catch(() => {});
    wakeLocalWorker();
    console.warn(
      `[workers ${current.id}] ${lostByWorker ? "en attente du worker" : `remis en file (essai ${attempts}/${config.workers.maxAttempts})`} : ${reason}`
    );
    return { requeued: true };
  }
  const retainedWorkerName =
    sourceMode === "relay" && current.sourceRetained?.workerId
      ? current.sourceRetained.workerName || "worker"
      : null;
  const message = allSent
    ? `${reason} Les ${sentUploaded}/${sentTotal} segments déjà envoyés sont conservés : utilise « Reprendre » pour finaliser sans renvoyer la vidéo.`
    : retainedWorkerName
      ? `${reason} La vidéo est conservée sur le worker « ${retainedWorkerName} » : utilise « Reprendre » pour relancer la conversion sans renvoyer la vidéo.`
      : sourceMode === "relay"
        ? `${reason} La vidéo envoyée en flux n'est pas conservée sur le serveur : renvoie-la pour recommencer.`
        : retryable && !sourceAvailable
          ? `${reason} La vidéo source est introuvable sur le serveur.`
          : retryable
            ? `${reason} Échec après ${attempts} essai(s) du worker.`
            : reason;
  updateJob(current.id, {
    status: "error",
    stage: "error",
    error: message,
    finishedAt: now,
    retry: null,
    leaseId: null,
    leasedAt: null,
    leaseExpiresAt: null,
    workerId: null,
    needsCleanup: false,
  });
  if (sourceMode === "relay") {
    cancelRelayUpload(
      current.id,
      allSent
        ? "Le traitement s'est arrêté après l'envoi des segments ; la reprise finalisera le média sans renvoyer la vidéo."
        : message
    );
  }
  await saveJob(getJob(current.id) || current).catch(() => {});
  console.error(`[workers ${current.id}] ${message}`);
  notifyJobError(getJob(current.id) || current, message);
  return { requeued: false };
}

// Un worker dont la mise à jour est demandée et qui n'a pas encore la version
// du paquet ne prend pas de nouveau job : il ne compte pas comme disponible
// dans l'ordre de priorité.
function updateBlocksClaim(workerId, version) {
  const record = store.workers.find((entry) => entry.id === workerId) || null;
  const pending = record ? Boolean(record.updateRequestedAt) : envUpdateRequests.has(workerId);
  if (!pending || !version) return false;
  const pkg = workerPackageInfo({ root: config.root });
  return version !== pkg.version;
}

// Premier worker externe disponible dans l'ordre de priorité : en ligne, sous
// sa capacité et sans mise à jour en attente.
function preferredAvailableWorkerId(jobs, now) {
  const activeByWorker = new Map();
  for (const job of jobs) {
    if (job.queue !== "distributed") continue;
    if (!ACTIVE_WORK_STATUSES.includes(job.status)) continue;
    if (!job.workerId) continue;
    activeByWorker.set(job.workerId, (activeByWorker.get(job.workerId) || 0) + 1);
  }
  const offlineMs = offlineWindowMs();
  for (const id of effectiveWorkerPriority()) {
    const runtime = runtimeWorkers.get(id);
    if (!runtime || runtime.source === "local") continue;
    if (now - runtime.lastSeen > offlineMs) continue;
    const active = activeByWorker.get(id) || 0;
    if (active >= Math.max(1, runtime.concurrency || 1)) continue;
    if (updateBlocksClaim(id, runtime.version || null)) continue;
    return id;
  }
  return null;
}

// Réclame le prochain job en attente pour un worker disponible.
// La priorité est vérifiée avant toute réservation : un worker moins prioritaire
// ne prend un job que si tous les workers mieux classés sont hors ligne, saturés
// ou en attente de mise à jour. Le worker local n'est pas concerné.
// La réservation (lease) est posée de façon synchrone avant tout await : deux
// workers ne peuvent jamais recevoir le même job.
export async function claimNextJob(runtimeWorker) {
  loadWorkerStore();
  const now = Date.now();
  // Résumés légers : la boucle du worker local appelle cette fonction en
  // continu, elle ne doit pas relire ni garder tous les job.json en mémoire.
  const summaries = listJobSummaries();
  const activeForWorker = summaries.filter(
    (job) =>
      job.queue === "distributed" &&
      ACTIVE_WORK_STATUSES.includes(job.status) &&
      job.workerId === runtimeWorker.id
  ).length;
  if (activeForWorker >= Math.max(1, runtimeWorker.concurrency || 1)) return null;
  if (runtimeWorker.source !== "local") {
    const preferred = preferredAvailableWorkerId(summaries, now);
    if (preferred && preferred !== runtimeWorker.id) return null;
  }

  const candidates = summaries
    .filter(
      (job) =>
        job.queue === "distributed" &&
        job.status === "queued" &&
        job.sourceReady !== false
    )
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  for (const summary of candidates) {
    const candidate = getJob(summary.id);
    if (!candidate) continue;
    const sourceMode = candidate.sourceMode || "file";
    const sourcePath = jobSourcePath(candidate.id);
    // Le worker local intégré (dans le Dashboard) ne prend jamais un job
    // réservé à un worker externe ni une source conservée sur un worker : le
    // Dashboard ne télécharge et ne stocke aucune vidéo dans ce cas.
    if (
      runtimeWorker.source === "local" &&
      (candidate.externalOnly ||
        candidate.externalWorker ||
        ((sourceMode === "relay" || sourceMode === "remote") &&
          (candidate.sourceRetained?.workerId || candidate.waitingForWorker)))
    ) {
      continue;
    }
    let sourceStat = null;
    if (sourceMode === "remote") {
      const sourceRemote = candidate.sourceRemote;
      if (!sourceRemote || typeof sourceRemote.url !== "string" || !sourceRemote.url) {
        await releaseJobForRetryOrFail(candidate, "Lien source introuvable dans le job.", {
          retryable: false,
        });
        continue;
      }
    } else if (sourceMode === "relay") {
      const retainedBy = candidate.sourceRetained?.workerId || null;
      if (retainedBy) {
        // La source conservée n'existe que sur le disque de ce worker précis.
        if (retainedBy !== runtimeWorker.id || runtimeWorker.source === "local") continue;
      } else if (!hasRelaySession(candidate.id)) {
        await releaseJobForRetryOrFail(
          candidate,
          "Envoi de la vidéo interrompu : le navigateur n'envoie plus de données.",
          { retryable: false }
        );
        continue;
      }
    } else {
      sourceStat = await fsp.stat(sourcePath).catch(() => null);
      if (!sourceStat?.isFile()) {
        const missingMessage =
          "Vidéo source introuvable sur le serveur : le job ne peut pas être confié à un worker.";
        updateJob(candidate.id, {
          status: "error",
          stage: "error",
          error: missingMessage,
          finishedAt: Date.now(),
          leaseId: null,
          leaseExpiresAt: null,
          workerId: null,
        });
        await saveJob(getJob(candidate.id) || candidate).catch(() => {});
        notifyJobError(getJob(candidate.id) || candidate, missingMessage);
        continue;
      }
    }

    const leaseId = crypto.randomBytes(18).toString("base64url");
    const attempts = (Number(candidate.attempts) || 0) + 1;
    updateJob(candidate.id, {
      ...clearDistributedRunFields(),
      status: "converting",
      stage: "converting",
      workerId: runtimeWorker.id,
      workerName: runtimeWorker.name,
      leaseId,
      leasedAt: now,
      leaseExpiresAt: now + leaseMs(),
      attempts,
      convertStartedAt: now,
      waitingForWorker: false,
      externalOnly: runtimeWorker.source === "local" ? Boolean(candidate.externalOnly) : true,
      externalWorker: runtimeWorker.source === "local" ? Boolean(candidate.externalWorker) : true,
    });

    const keyPath = path.join(config.outputsDir, candidate.id, "enc.key");
    let keyHex = "";
    try {
      const keyBytes = await fsp.readFile(keyPath);
      if (keyBytes.length !== 16) throw new Error("clé AES invalide");
      keyHex = keyBytes.toString("hex");
    } catch {
      await releaseJobForRetryOrFail(
        getJob(candidate.id) || candidate,
        "Clé AES (enc.key) introuvable sur le serveur.",
        { retryable: false }
      );
      continue;
    }

    let current = getJob(candidate.id) || candidate;
    if (current.needsCleanup) {
      await cleanupTikTokJobArtifacts(current);
      updateJob(candidate.id, { needsCleanup: false });
      current = getJob(candidate.id) || current;
    }
    current.leaseExpiresAt = Date.now() + leaseMs();
    await saveJob(current).catch((err) =>
      console.warn(`[workers ${candidate.id}] sauvegarde réservation :`, err.message)
    );

    const remoteSize =
      sourceMode === "remote"
        ? Number(candidate.sourceRemote?.size) || Number(candidate.size) || null
        : null;
    const payload = {
      id: candidate.id,
      name: candidate.name || `Vidéo ${String(candidate.id).slice(0, 8)}`,
      segDuration: Number(candidate.segDuration) || 6,
      // Taille connue de la source (fichier local, lien ou envoi) : le worker
      // s'en sert pour vérifier l'espace disque avant de la télécharger.
      size:
        sourceMode === "remote"
          ? remoteSize
          : sourceMode === "relay"
            ? Number(candidate.size) || null
            : sourceStat.size,
      owner: candidate.owner || null,
      sourceUrl: `/api/workers/jobs/${candidate.id}/source`,
      leaseId,
      keyHex,
      keyUri: `/key/${candidate.id}?k=${candidate.token}`,
      tiktok: workerTikTokConfig(),
    };
    if (sourceMode === "remote") {
      // Le worker télécharge directement depuis l'URL d'origine : le serveur
      // ne relaie ni ne stocke le contenu du lien.
      payload.sourceRemote = {
        url: candidate.sourceRemote.url,
        referer: candidate.sourceRemote.referer || null,
        origin: candidate.sourceRemote.origin || null,
        kind: candidate.sourceRemote.kind || "file",
        size: remoteSize,
      };
    } else if (sourceMode === "relay") {
      payload.sourceMode = "relay";
      if (candidate.sourceRetained?.workerId) payload.sourceRetained = true;
    }
    if (config.workers.rangeConnections > 0) {
      payload.rangeConnections = config.workers.rangeConnections;
    }
    return payload;
  }
  return null;
}

function leaseError(status, message) {
  return { ok: false, status, error: message };
}

export function validateWorkerLease(workerId, jobId, leaseId) {
  if (!UUID_RE.test(String(jobId || ""))) {
    return leaseError(404, "Traitement introuvable.");
  }
  const job = getJob(jobId);
  if (!job || job.queue !== "distributed") {
    return leaseError(404, "Traitement introuvable.");
  }
  if (job.status === "cancelled") {
    return leaseError(410, "Traitement annulé.");
  }
  if (!ACTIVE_WORK_STATUSES.includes(job.status)) {
    return leaseError(409, "Ce traitement n'est plus actif.");
  }
  if (job.completing) {
    return leaseError(409, "Finalisation en cours pour ce traitement.");
  }
  if (
    job.workerId !== workerId ||
    !job.leaseId ||
    !leaseId ||
    !safeEqualHex(job.leaseId, leaseId)
  ) {
    return leaseError(409, "Réservation invalide : ce traitement appartient à un autre worker ou a été repris.");
  }
  if (job.leaseExpiresAt && job.leaseExpiresAt < Date.now()) {
    return leaseError(409, "Réservation expirée.");
  }
  return { ok: true, job };
}

function extendLease(job) {
  job.leaseExpiresAt = Date.now() + leaseMs();
  return job;
}

// Jobs dont CE worker doit garder le dossier local (`outputs/<id>`) : les siens
// en cours et ceux dont il conserve la vidéo source pour « Reprendre ». Tout le
// reste (job annulé, supprimé, terminé ou pris par un autre worker) peut être
// effacé par le worker, même s'il était hors ligne au moment de la suppression.
function listWorkerKeepJobIds(workerId) {
  const ids = [];
  for (const job of listJobSummaries()) {
    if (job.queue !== "distributed") continue;
    if (job.status === "cancelled") continue;
    const activeHere =
      ACTIVE_WORK_STATUSES.includes(job.status) && job.workerId === workerId;
    const retainedHere =
      job.sourceRetainedWorkerId === workerId &&
      !["done", "cancelled", "recovered"].includes(job.status);
    if (activeHere || retainedHere) ids.push(job.id);
  }
  return ids.slice(0, 1000);
}

export async function heartbeatWorker(auth, body = {}) {
  const runtime = touchWorker(auth, {
    name: body?.name,
    concurrency: body?.concurrency,
    version: body?.version,
  });
  await syncWorkerUpdateState(auth, runtime);
  const now = Date.now();
  const invalidLeases = [];
  const running = Array.isArray(body?.running) ? body.running.slice(0, 32) : [];
  for (const entry of running) {
    const jobId = typeof entry?.jobId === "string" ? entry.jobId : "";
    const leaseId = typeof entry?.leaseId === "string" ? entry.leaseId : "";
    if (!UUID_RE.test(jobId) || !leaseId) continue;
    const job = getJob(jobId);
    if (
      job &&
      job.queue === "distributed" &&
      ACTIVE_WORK_STATUSES.includes(job.status) &&
      job.workerId === auth.workerId &&
      job.leaseId &&
      safeEqualHex(job.leaseId, leaseId) &&
      (!job.leaseExpiresAt || job.leaseExpiresAt >= now)
    ) {
      extendLease(job);
      await saveJob(job).catch(() => {});
    } else if (!invalidLeases.includes(jobId)) {
      invalidLeases.push(jobId);
    }
  }
  // Les jobs réservés à ce worker mais absents du heartbeat gardent leur bail
  // jusqu'à expiration : le worker peut être en train de démarrer un job.
  return {
    ok: true,
    worker: {
      id: runtime.id,
      name: runtime.name,
      source: runtime.source,
      concurrency: runtime.concurrency,
      version: runtime.version || null,
    },
    concurrency: runtime.concurrency,
    leaseSeconds: config.workers.leaseSeconds,
    heartbeatMs: heartbeatIntervalMs(),
    now,
    invalidLeases,
    keepJobs: listWorkerKeepJobIds(auth.workerId),
    update: updateHint(auth, runtime),
    // Les identifiants TikTok/Ads ne partent jamais dans le heartbeat tant
    // qu'aucun job n'est attribué : un jeton worker au repos ne peut pas les
    // récupérer. Ils sont transmis uniquement avec le job réclamé.
    tiktok: null,
  };
}

export async function claimWorkerJob(auth, body = {}) {
  const runtime = touchWorker(auth, {
    name: body?.name,
    concurrency: body?.concurrency,
    version: body?.version,
  });
  await syncWorkerUpdateState(auth, runtime);
  const update = updateHint(auth, runtime);
  // Un worker marqué pour mise à jour ne prend pas de nouveau job : il applique
  // d'abord le paquet puis redémarre. Un ancien worker (sans version) continue
  // de travailler normalement.
  const payload = update.requested ? null : await claimNextJob(runtime);
  return {
    ok: true,
    job: payload,
    concurrency: runtime.concurrency,
    leaseSeconds: config.workers.leaseSeconds,
    heartbeatMs: heartbeatIntervalMs(),
    update,
    keepJobs: listWorkerKeepJobIds(runtime.id),
    tiktok: payload ? workerTikTokConfig() : null,
  };
}

function sanitizeRetry(retry) {
  if (!retry || typeof retry !== "object") return null;
  return {
    attempt: Number.isFinite(Number(retry.attempt)) ? Math.max(0, Math.round(Number(retry.attempt))) : 0,
    maxAttempts: Number.isFinite(Number(retry.maxAttempts))
      ? Math.max(0, Math.round(Number(retry.maxAttempts)))
      : 0,
    delayMs: Number.isFinite(Number(retry.delayMs)) ? Math.max(0, Math.round(Number(retry.delayMs))) : 0,
    label: String(retry.label || "").slice(0, 120) || null,
    code: Number.isFinite(Number(retry.code)) ? Number(retry.code) : null,
    message: retry.message ? String(retry.message).slice(0, 300) : null,
    segment: typeof retry.segment === "string" && SEGMENT_RE.test(retry.segment) ? retry.segment : null,
    at: Date.now(),
  };
}

function numberField(value, min, max) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

export async function progressWorkerJob(workerId, jobId, leaseId, patch = {}) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const job = check.job;
  const update = {};
  if ("convertDuration" in patch) {
    const v = numberField(patch.convertDuration, 0, 1e7);
    if (v != null) update.convertDuration = v;
  }
  if ("convertOutTime" in patch) {
    const v = numberField(patch.convertOutTime, 0, 1e7);
    if (v != null) update.convertOutTime = v;
  }
  if ("convertSpeed" in patch) {
    const v = numberField(patch.convertSpeed, 0, 1e6);
    if (v != null) update.convertSpeed = v;
  }
  if ("encodeMode" in patch) {
    if (["copy", "convert"].includes(patch.encodeMode)) update.encodeMode = patch.encodeMode;
    else if (patch.encodeMode == null) update.encodeMode = null;
  }
  if ("encodeLabel" in patch) {
    const value = typeof patch.encodeLabel === "string" ? patch.encodeLabel.trim().slice(0, 160) : "";
    update.encodeLabel = value || null;
  }
  if ("videoAction" in patch) {
    if (["copy", "convert"].includes(patch.videoAction)) update.videoAction = patch.videoAction;
    else if (patch.videoAction == null) update.videoAction = null;
  }
  if ("audioAction" in patch) {
    if (["copy", "convert", "none"].includes(patch.audioAction)) update.audioAction = patch.audioAction;
    else if (patch.audioAction == null) update.audioAction = null;
  }
  if ("segmentsTotal" in patch) {
    const v = numberField(patch.segmentsTotal, 0, 1e6);
    if (v != null) update.segmentsTotal = Math.round(v);
  }
  if ("segmentsGenerated" in patch) {
    const v = numberField(patch.segmentsGenerated, 0, 1e6);
    if (v != null) update.segmentsGenerated = Math.round(v);
  }
  if ("segmentsUploaded" in patch) {
    const v = numberField(patch.segmentsUploaded, 0, 1e6);
    if (v != null) update.segmentsUploaded = Math.round(v);
  }
  if ("duration" in patch) {
    const v = numberField(patch.duration, 0, 1e7);
    if (v != null) update.duration = v;
  }
  if ("downloadReceived" in patch) {
    if (patch.downloadReceived === null || patch.downloadReceived === undefined) {
      update.downloadReceived = null;
    } else {
      const v = numberField(patch.downloadReceived, 0, 9e15);
      if (v != null) {
        update.downloadReceived = Math.round(v);
        update.downloadUpdatedAt = Date.now();
        if (!job.downloadStartedAt) update.downloadStartedAt = Date.now();
      }
    }
  }
  if ("downloadTotal" in patch) {
    const v = numberField(patch.downloadTotal, 0, 9e15);
    update.downloadTotal = v != null && v > 0 ? Math.round(v) : null;
  }
  if (["downloading", "converting", "uploading", "finalizing"].includes(patch.status)) {
    update.status = patch.status;
  }
  if (["downloading", "converting", "uploading", "retrying", "finalizing"].includes(patch.stage)) {
    update.stage = patch.stage;
  }
  if ("retry" in patch) update.retry = sanitizeRetry(patch.retry);
  extendLease(job);
  updateJob(jobId, { ...update, leaseExpiresAt: job.leaseExpiresAt });
  await saveJob(getJob(jobId) || job);
  return { ok: true };
}

// La validation vit dans lib/playlist.js ; réexport pour compatibilité.
export { validateWorkerPlaylist } from "./playlist.js";

// Enregistre un fichier .image ad-site déjà envoyé par le worker (plusieurs
// segments HLS regroupés, lus par #EXT-X-BYTERANGE). Les segments du bundle
// remplacent leurs entrées individuelles : aucun web_uri Creative n'est requis.
export async function addWorkerBundle(workerId, jobId, leaseId, entry = {}) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const job = check.job;
  const bundleId = typeof entry.id === "string" ? entry.id : "";
  if (!BUNDLE_ID_RE.test(bundleId)) {
    return leaseError(400, "Identifiant de bundle ad-site invalide.");
  }
  const expectedName = `${jobId}-${bundleId}.image`;
  if (entry.name !== expectedName) {
    return leaseError(400, "Nom de fichier ad-site invalide pour ce traitement.");
  }
  const url = typeof entry.url === "string" ? entry.url.trim() : "";
  if (!isAdSiteCdnUrl(url)) {
    return leaseError(400, "URL ad-site TikTok invalide ou hôte non autorisé.");
  }
  const expiresAt = Number(entry.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt < 0) {
    return leaseError(400, "Date d'expiration ad-site invalide.");
  }
  const bytes = Number(entry.bytes);
  if (
    !Number.isSafeInteger(bytes) ||
    bytes <= BUNDLE_BMP_HEADER_BYTES ||
    bytes > BUNDLE_BMP_MAX_FILE_BYTES ||
    bundleBmpHeightForFileSize(bytes) === null
  ) {
    return leaseError(400, "Taille de bundle ad-site invalide.");
  }
  const rawSegments = Array.isArray(entry.segments) ? entry.segments : [];
  if (rawSegments.length === 0 || rawSegments.length > 200) {
    return leaseError(400, "Segments du bundle ad-site invalides.");
  }
  const existingBundles = Array.isArray(job.bundles) ? job.bundles : [];
  if (existingBundles.some((bundle) => bundle && bundle.id === bundleId)) {
    return leaseError(400, "Bundle ad-site déjà enregistré pour ce traitement.");
  }
  // Le bundle est un BMP 24 bits valide : l'en-tête fait 54 octets et les
  // segments TS chiffrés sont concaténés à partir de l'offset 54, sans
  // séparateur. Le reste de la zone pixels est du bourrage à zéro jusqu'à la
  // taille complète du fichier (en-tête + zone pixels).
  let expectedOffset = BUNDLE_BMP_DATA_OFFSET;
  const clean = [];
  for (const raw of rawSegments) {
    const segment = typeof raw?.segment === "string" ? raw.segment : "";
    if (!SEGMENT_RE.test(segment)) {
      return leaseError(400, "Nom de segment invalide dans le bundle.");
    }
    const offset = Number(raw.offset);
    const length = Number(raw.length);
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length <= 0 ||
      offset !== expectedOffset ||
      offset + length > bytes
    ) {
      return leaseError(400, "Plages des segments du bundle ad-site invalides.");
    }
    clean.push({ segment, offset, length });
    expectedOffset = offset + length;
  }
  const list = Array.isArray(job.segments) ? [...job.segments] : [];
  const known = new Set(list.map((item) => item?.segment));
  const added = [];
  for (const segment of clean) {
    if (known.has(segment.segment)) {
      return leaseError(400, "Segment déjà envoyé pour ce traitement.");
    }
    known.add(segment.segment);
    added.push({
      segment: segment.segment,
      name: `${jobId}-${segment.segment.replace(/\.ts$/, "")}`,
      storage: "adsite",
      bundle: bundleId,
      offset: segment.offset,
      length: segment.length,
    });
  }
  if (list.length + added.length > 20_000) {
    return leaseError(400, "Trop de segments pour ce contenu.");
  }
  const bundleRecord = {
    id: bundleId,
    name: expectedName,
    url,
    expiresAt: Math.round(expiresAt),
    bytes,
    segmentCount: clean.length,
    segments: clean,
    uploadedAt: Date.now(),
    workerId,
  };
  const nextList = [...list, ...added];
  extendLease(job);
  updateJob(jobId, {
    bundles: [...existingBundles, bundleRecord],
    segments: nextList,
    segmentsUploaded: nextList.length,
    segmentsGenerated: Math.max(Number(job.segmentsGenerated) || 0, nextList.length),
    storage: "adsite",
    leaseExpiresAt: job.leaseExpiresAt,
  });
  await saveJob(getJob(jobId) || job);
  return { ok: true, segmentsUploaded: nextList.length, bundles: existingBundles.length + 1 };
}

export async function addWorkerSegment(workerId, jobId, leaseId, entry = {}) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const job = check.job;
  const segment = typeof entry.segment === "string" ? entry.segment : "";
  if (!SEGMENT_RE.test(segment)) {
    return leaseError(400, "Nom de segment invalide.");
  }
  const expectedName = `${jobId}-${segment.replace(/\.ts$/, "")}`;
  if (entry.name !== expectedName) {
    return leaseError(400, "Nom d'image invalide pour ce traitement.");
  }
  const list = Array.isArray(job.segments) ? [...job.segments] : [];
  if (entry.storage === "hf") {
    const hfPath = typeof entry.hfPath === "string" ? entry.hfPath.trim() : "";
    if (!isHfPath(hfPath)) {
      return leaseError(400, "Chemin de segment Hugging Face invalide.");
    }
    const bytes = Number(entry.bytes);
    if (!list.some((item) => item.segment === segment)) {
      if (list.length >= 20_000) {
        return leaseError(400, "Trop de segments pour ce contenu.");
      }
      list.push({
        segment,
        name: expectedName,
        storage: "hf",
        hfPath,
        ...(Number.isSafeInteger(bytes) && bytes > 0 ? { bytes } : {}),
      });
    }
    extendLease(job);
    updateJob(jobId, {
      storage: "hf",
      segments: list,
      segmentsUploaded: list.length,
      segmentsGenerated: Math.max(Number(job.segmentsGenerated) || 0, list.length),
      leaseExpiresAt: job.leaseExpiresAt,
    });
    await saveJob(getJob(jobId) || job);
    return { ok: true, segmentsUploaded: list.length };
  }
  const webUri = typeof entry.webUri === "string" ? entry.webUri.trim() : "";
  if (
    !webUri ||
    webUri.length > 1000 ||
    /[\u0000-\u0020\u007f"'<>\\]/.test(webUri)
  ) {
    return leaseError(400, "Référence d'image TikTok invalide.");
  }
  if (!list.some((item) => item.segment === segment)) {
    if (list.length >= 20_000) {
      return leaseError(400, "Trop de segments pour ce contenu.");
    }
    list.push({ segment, name: expectedName, webUri });
  }
  extendLease(job);
  updateJob(jobId, {
    segments: list,
    segmentsUploaded: list.length,
    segmentsGenerated: Math.max(Number(job.segmentsGenerated) || 0, list.length),
    leaseExpiresAt: job.leaseExpiresAt,
  });
  await saveJob(getJob(jobId) || job);
  return { ok: true, segmentsUploaded: list.length };
}

export async function failWorkerJob(workerId, jobId, leaseId, { error, retryable, sourceRetained } = {}) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const base =
    String(error || "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 1000) || "Le worker n'a pas pu terminer le traitement.";
  const job = check.job;
  // Le worker déclare s'il garde la vidéo source relayée sur son disque : elle
  // peut alors être réutilisée par « Reprendre » ou un nouvel essai automatique.
  if (job.sourceMode === "relay") {
    if (sourceRetained === true && !hasAllSegments(job)) {
      const size =
        Number(job.relayReceived) > 0
          ? Number(job.relayReceived)
          : Number(job.size) > 0
            ? Number(job.size)
            : null;
      updateJob(jobId, {
        sourceRetained: {
          workerId,
          workerName: job.workerName || null,
          size,
          at: Date.now(),
        },
      });
    } else if (sourceRetained === false || hasAllSegments(job)) {
      // Tous les segments sont déjà envoyés : la source n'est plus utile pour
      // finaliser, même si le worker l'avait conservée pour un essai précédent.
      if (job.sourceRetained) updateJob(jobId, { sourceRetained: null });
    }
  }
  const result = await releaseJobForRetryOrFail(getJob(jobId) || job, base, {
    retryable: Boolean(retryable),
  });
  return { ok: true, requeued: result.requeued };
}

export async function progressWorkerSegmentSource(workerId, jobId, leaseId) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const job = check.job;
  if (job.sourceMode === "remote") {
    return leaseError(
      400,
      "La vidéo provient d'un lien : le worker doit être à jour (tk update) pour la télécharger directement depuis la source."
    );
  }
  if (job.sourceMode === "relay") {
    if (!hasRelaySession(jobId)) {
      return leaseError(404, "Envoi de la vidéo introuvable ou déjà terminé.");
    }
    extendLease(job);
    return {
      ok: true,
      job,
      relay: true,
      size:
        Number.isFinite(Number(job.size)) && Number(job.size) > 0 ? Number(job.size) : null,
    };
  }
  const sourcePath = jobSourcePath(jobId);
  let stat;
  try {
    stat = await fsp.stat(sourcePath);
  } catch {
    return leaseError(404, "Vidéo source introuvable sur le serveur.");
  }
  extendLease(job);
  return { ok: true, job, path: sourcePath, size: stat.size };
}

// Le worker confirme que la source relayée est écrite et complète sur son
// disque : le serveur vérifie la taille annoncée puis libère la réponse 202.
export async function confirmWorkerSourceSpooled(workerId, jobId, leaseId, { bytes } = {}) {
  const check = validateWorkerLease(workerId, jobId, leaseId);
  if (!check.ok) return check;
  const job = check.job;
  if (job.sourceMode !== "relay") {
    return leaseError(400, "Ce traitement n'utilise pas d'envoi relayé.");
  }
  const count = Number(bytes);
  if (!Number.isSafeInteger(count) || count <= 0) {
    return leaseError(400, "Taille de source invalide.");
  }
  const expected =
    Number.isFinite(Number(job.size)) && Number(job.size) > 0 ? Number(job.size) : null;
  if (expected && count !== expected) {
    return leaseError(
      400,
      `Source incomplète : ${count} octets reçus sur ${expected} annoncés.`
    );
  }
  const confirmed = await confirmRelaySourceSpooled(jobId, count);
  if (!confirmed.ok) {
    return leaseError(
      confirmed.status || 409,
      confirmed.error || "Envoi de la vidéo introuvable ou déjà terminé."
    );
  }
  extendLease(job);
  return { ok: true, bytes: count };
}

// ---------- Boucle de surveillance des baux et worker local ----------

function checkExpiredLeases() {
  const now = Date.now();
  // Uniquement les jobs actifs déjà en mémoire : pas de lecture disque chaque
  // seconde quand rien ne tourne.
  for (const job of listActiveJobs()) {
    if (job.queue !== "distributed") continue;
    if (!ACTIVE_WORK_STATUSES.includes(job.status)) continue;
    if (job.completing) continue;
    if (!job.leaseId || !job.leaseExpiresAt) continue;
    if (job.leaseExpiresAt >= now) continue;
    const reason = `Le worker « ${job.workerName || "externe"} » ne répond plus (délai de ${config.workers.leaseSeconds} s dépassé).`;
    // updateJob dans releaseJobForRetryOrFail est synchrone : le bail est
    // libéré avant le premier await, donc pas de double remise en file.
    void releaseJobForRetryOrFail(job, reason, { retryable: true, workerLost: true });
  }
}

const STUCK_DOWNLOAD_MS = 10 * 60 * 1000;
// Un job « en attente d'envoi » du Dashboard est gardé en vie par le
// navigateur (heartbeat). Sans nouvelles pendant 5 minutes, la file a été
// abandonnée (onglet fermé) : le job passe en échec au lieu de bloquer la file.
const PENDING_UPLOAD_STALE_MS = 5 * 60 * 1000;

async function recoverDistributedJobs() {
  for (const job of listJobs()) {
    if (job.queue !== "distributed") continue;
    if (["done", "error", "recovered", "cancelled"].includes(job.status)) continue;
    const sourceExists = fs.existsSync(jobSourcePath(job.id));
    const sourceMode = job.sourceMode || "file";
    // Ancien job bloqué en téléchargement sur le serveur, ou envoi interrompu
    // avant la fin : la source partielle est retirée et le job échoue avec un
    // message clair qui demande de renvoyer le lien ou la vidéo.
    if (job.status === "downloading" || (job.status === "queued" && job.sourceReady === false)) {
      await fsp.rm(jobSourcePath(job.id), { force: true }).catch(() => {});
      await releaseJobForRetryOrFail(
        job,
        job.status === "downloading"
          ? "Téléchargement du lien interrompu par le redémarrage du serveur : renvoie le lien."
          : "Envoi de la vidéo interrompu par le redémarrage du serveur : renvoie la vidéo.",
        { retryable: false }
      );
      continue;
    }
    if (sourceMode === "relay") {
      // Le flux d'envoi vit en mémoire : le redémarrage l'a forcément coupé.
      await fsp.rm(jobSourcePath(job.id), { force: true }).catch(() => {});
      // Envoi navigateur terminé et source remise au worker : elle est sur son
      // disque. On la référence pour qu'elle reparte sur ce worker au retour.
      if (!job.sourceRetained?.workerId) retainDeliveredRelaySource(job);
      if (job.sourceRetained?.workerId && !hasAllSegments(job)) {
        // La source est sur le disque du worker : le job peut repartir dessus.
        if (job.status === "queued") {
          updateJob(job.id, {
            leaseId: null,
            leasedAt: null,
            leaseExpiresAt: null,
            workerId: null,
            waitingForWorker: true,
          });
          await saveJob(getJob(job.id) || job).catch(() => {});
          continue;
        }
        await releaseJobForRetryOrFail(
          job,
          "Traitement interrompu par le redémarrage du serveur.",
          { retryable: true, workerLost: true }
        );
        continue;
      }
      if (hasAllSegments(job)) {
        await releaseJobForRetryOrFail(
          job,
          "Traitement interrompu par le redémarrage du serveur pendant la finalisation.",
          { retryable: false }
        );
      } else {
        await releaseJobForRetryOrFail(
          job,
          "Envoi de la vidéo interrompu par le redémarrage du serveur : renvoie la vidéo.",
          { retryable: false }
        );
      }
      continue;
    }
    if (sourceMode === "remote") {
      if (!jobSourceAvailable(job)) {
        await releaseJobForRetryOrFail(job, "Lien source introuvable dans le job.", {
          retryable: false,
        });
        continue;
      }
      if (job.status === "queued") {
        if (job.leaseId || job.workerId) {
          updateJob(job.id, { leaseId: null, leasedAt: null, leaseExpiresAt: null, workerId: null });
          await saveJob(getJob(job.id) || job).catch(() => {});
        }
        continue;
      }
      await releaseJobForRetryOrFail(
        job,
        `Traitement interrompu par le redémarrage du serveur (worker « ${job.workerName || "local"} »).`,
        { retryable: true, workerLost: true }
      );
      continue;
    }
    if (!sourceExists) {
      await releaseJobForRetryOrFail(
        job,
        "Traitement interrompu par le redémarrage du serveur : la vidéo source est introuvable.",
        { retryable: false }
      );
      continue;
    }
    if (job.status === "queued") {
      if (job.leaseId || job.workerId) {
        updateJob(job.id, { leaseId: null, leasedAt: null, leaseExpiresAt: null, workerId: null });
        await saveJob(getJob(job.id) || job).catch(() => {});
      }
      continue;
    }
    await releaseJobForRetryOrFail(
      job,
      `Traitement interrompu par le redémarrage du serveur (worker « ${job.workerName || "local"} »).`,
      { retryable: true }
    );
  }
}

// Surveillance en cours d'exécution : un job bloqué (téléchargement sans fin,
// envoi en flux orphelin, source disparue) ne doit jamais rester coincé.
async function checkStuckDistributedJobs() {
  const now = Date.now();
  for (const job of listActiveJobs()) {
    if (job.queue !== "distributed") continue;
    const sourceMode = job.sourceMode || "file";
    if (job.status === "downloading") {
      const since =
        Number(job.downloadUpdatedAt || job.downloadStartedAt || job.leasedAt || job.createdAt) ||
        now;
      if (now - since > STUCK_DOWNLOAD_MS) {
        await fsp.rm(jobSourcePath(job.id), { force: true }).catch(() => {});
        await releaseJobForRetryOrFail(
          job,
          "Téléchargement du lien bloqué : renvoie le lien pour recommencer.",
          { retryable: false }
        );
      }
      continue;
    }
    if (job.status === "queued" && sourceMode === "pending-upload") {
      const seen = Number(job.pendingUploadSeen || job.createdAt) || now;
      if (now - seen > PENDING_UPLOAD_STALE_MS) {
        await releaseJobForRetryOrFail(
          job,
          "Vidéo en attente d'envoi abandonnée : le navigateur n'a plus envoyé de nouvelles depuis 5 minutes. Sélectionne-la de nouveau pour l'envoyer.",
          { retryable: false }
        );
      }
      continue;
    }
    if (
      job.status === "queued" &&
      sourceMode === "relay" &&
      !job.sourceRetained?.workerId &&
      !hasRelaySession(job.id)
    ) {
      await releaseJobForRetryOrFail(
        job,
        "Envoi de la vidéo interrompu : renvoie la vidéo pour recommencer.",
        { retryable: false }
      );
      continue;
    }
    if (
      job.status === "queued" &&
      sourceMode === "file" &&
      job.sourceReady !== false &&
      !fs.existsSync(jobSourcePath(job.id))
    ) {
      await releaseJobForRetryOrFail(
        job,
        "Vidéo source introuvable sur le serveur : renvoie la vidéo pour recommencer.",
        { retryable: false }
      );
    }
  }
}

export async function startWorkerManager({ runLocalJob } = {}) {
  if (managerStarted) return;
  managerStarted = true;
  loadWorkerStore();
  await recoverDistributedJobs();

  const leaseTimer = setInterval(
    checkExpiredLeases,
    Math.max(250, Math.min(1000, Math.floor(leaseMs() / 4)))
  );
  leaseTimer.unref?.();

  const stuckTimer = setInterval(() => {
    void checkStuckDistributedJobs().catch((err) =>
      console.warn("[workers] surveillance des jobs bloqués :", err.message)
    );
  }, 15_000);
  stuckTimer.unref?.();

  if (!config.workers.localEnabled || typeof runLocalJob !== "function") return;

  let localRunning = 0;
  let tickBusy = false;
  let localTimer = null;
  let localIdleDelay = 500;
  let localWakeRequested = false;
  const LOCAL_TICK_START_MS = 500;
  const LOCAL_TICK_MAX_MS = 5000;

  const localRuntime = () => ({
    id: "local",
    name: config.workers.localName,
    source: "local",
    concurrency: config.workers.localConcurrency,
    lastSeen: Date.now(),
  });

  function scheduleLocalTick(delay = LOCAL_TICK_START_MS) {
    if (localTimer) clearTimeout(localTimer);
    localTimer = setTimeout(() => {
      localTimer = null;
      void localTick();
    }, delay);
    localTimer.unref?.();
  }

  wakeLocalWorkerHandler = () => {
    if (localTimer) {
      clearTimeout(localTimer);
      localTimer = null;
    }
    if (tickBusy) {
      localWakeRequested = true;
      return;
    }
    scheduleLocalTick(0);
  };

  async function localTick() {
    if (tickBusy) return;
    tickBusy = true;
    let claimedAny = false;
    try {
      while (localRunning < config.workers.localConcurrency) {
        const runtime = localRuntime();
        const payload = await claimNextJob(runtime);
        if (!payload) break;
        claimedAny = true;
        localRunning++;
        const job = getJob(payload.id);
        if (!job) {
          localRunning--;
          continue;
        }
        const leaseId = payload.leaseId;
        const renewTimer = setInterval(() => {
          const current = getJob(job.id);
          if (
            current &&
            current.leaseId === leaseId &&
            ACTIVE_WORK_STATUSES.includes(current.status)
          ) {
            current.leaseExpiresAt = Date.now() + leaseMs();
          }
        }, Math.max(200, Math.floor(leaseMs() / 3)));
        renewTimer.unref?.();
        Promise.resolve(runLocalJob(job))
          .catch((err) => console.warn(`[workers local ${job.id}]`, err?.message || err))
          .finally(() => {
            clearInterval(renewTimer);
            const current = getJob(job.id);
            if (current && current.leaseId === leaseId) {
              updateJob(job.id, { leaseId: null, leaseExpiresAt: null, leasedAt: null });
              void saveJob(getJob(job.id) || current).catch(() => {});
            }
            localRunning--;
            scheduleLocalTick(80);
          });
      }
    } catch (err) {
      console.warn("[workers local] file indisponible :", err.message);
    } finally {
      tickBusy = false;
      // Au repos la boucle espace ses sondages (moins de lecture disque et de
      // CPU) ; unmise en file via wakeLocalWorker() relance immédiatement.
      if (claimedAny) localIdleDelay = LOCAL_TICK_START_MS;
      else localIdleDelay = Math.min(LOCAL_TICK_MAX_MS, localIdleDelay * 2);
      if (!localTimer) {
        scheduleLocalTick(
          localWakeRequested ? 0 : claimedAny ? 80 : localIdleDelay
        );
      }
      localWakeRequested = false;
    }
  }

  // Premier passage immédiat au démarrage (jobs en file après redémarrage).
  void localTick();
}

// ---------- Vue pour l'interface d'administration ----------

function activeJobsByWorker(jobs, now) {
  const map = new Map();
  for (const job of jobs) {
    if (job.queue !== "distributed") continue;
    if (!ACTIVE_WORK_STATUSES.includes(job.status) && job.status !== "queued") continue;
    if (!job.workerId) continue;
    if (!map.has(job.workerId)) map.set(job.workerId, []);
    const pub = publicJob(job, now);
    map.get(job.workerId).push({
      id: job.id,
      name: pub.name,
      status: job.status,
      stage: pub.stage,
      stageLabel: pub.stageLabel,
      percent: pub.percent,
    });
  }
  return map;
}

export function listWorkersView(now = Date.now()) {
  loadWorkerStore();
  const offlineMs = offlineWindowMs();
  const pkg = workerPackageInfo({ root: config.root });
  const jobs = listJobs();
  const activeByWorker = activeJobsByWorker(jobs, now);
  const workers = [];

  const localJobs = activeByWorker.get("local") || [];
  workers.push({
    id: "local",
    name: config.workers.localName,
    source: "local",
    managed: false,
    online: config.workers.localEnabled,
    status: !config.workers.localEnabled
      ? "disabled"
      : localJobs.length > 0
        ? "busy"
        : "idle",
    concurrency: config.workers.localConcurrency,
    activeJobs: localJobs,
    lastSeen: config.workers.localEnabled ? now : null,
    createdAt: null,
    version: null,
    updateRequested: false,
    updateAvailable: false,
  });

  for (const record of store.workers) {
    const runtime = runtimeWorkers.get(record.id);
    const online = Boolean(runtime && now - runtime.lastSeen <= offlineMs);
    const activeJobs = activeByWorker.get(record.id) || [];
    const version = runtime?.version || record.version || null;
    workers.push({
      id: record.id,
      name: record.name,
      source: "ui",
      managed: true,
      online,
      status: online ? (activeJobs.length > 0 ? "busy" : "idle") : "offline",
      concurrency: runtime?.concurrency || record.concurrency,
      maxConcurrency: record.concurrency,
      activeJobs,
      lastSeen: runtime?.lastSeen || null,
      createdAt: record.createdAt,
      version,
      updateRequested: Boolean(record.updateRequestedAt),
      updateAvailable: Boolean(version && version !== pkg.version),
    });
  }

  const knownIds = new Set(store.workers.map((record) => record.id));
  for (const runtime of runtimeWorkers.values()) {
    if (knownIds.has(runtime.id)) continue;
    const online = now - runtime.lastSeen <= offlineMs;
    const activeJobs = activeByWorker.get(runtime.id) || [];
    const version = runtime.version || null;
    workers.push({
      id: runtime.id,
      name: runtime.name,
      source: runtime.source,
      managed: false,
      online,
      status: online ? (activeJobs.length > 0 ? "busy" : "idle") : "offline",
      concurrency: runtime.concurrency,
      maxConcurrency: config.workers.maxConcurrency,
      activeJobs,
      lastSeen: runtime.lastSeen,
      createdAt: runtime.registeredAt,
      version,
      updateRequested: envUpdateRequests.has(runtime.id),
      updateAvailable: Boolean(version && version !== pkg.version),
    });
  }

  // Ordre de priorité effectif : le worker local reste en tête de liste mais
  // n'entre pas dans l'ordre ; les workers externes sont triés par priorité.
  const priority = effectiveWorkerPriority();
  const rankById = new Map(priority.map((id, index) => [id, index + 1]));
  for (const worker of workers) {
    if (worker.source === "local") {
      worker.priorityRank = null;
      worker.preferred = false;
      continue;
    }
    const rank = rankById.get(worker.id) || null;
    worker.priorityRank = rank;
    worker.preferred = rank === 1;
  }
  workers.sort((a, b) => {
    if (a.source === "local") return b.source === "local" ? 0 : -1;
    if (b.source === "local") return 1;
    return (a.priorityRank || 9999) - (b.priorityRank || 9999);
  });

  const distributedJobs = jobs.filter((job) => job.queue === "distributed");
  const queued = distributedJobs.filter((job) => job.status === "queued").length;
  const active = distributedJobs.filter((job) => ACTIVE_WORK_STATUSES.includes(job.status)).length;

  return {
    now,
    mode: isDistributedMode() ? "distributed" : "direct",
    distributedSetting: config.workers.distributedSetting,
    localEnabled: config.workers.localEnabled,
    envTokenConfigured: Boolean(config.workers.token),
    leaseSeconds: config.workers.leaseSeconds,
    heartbeatMs: heartbeatIntervalMs(),
    offlineWindowMs: offlineMs,
    maxAttempts: config.workers.maxAttempts,
    maxConcurrency: config.workers.maxConcurrency,
    workerPackage: { version: pkg.version, checksum: pkg.checksum, size: pkg.size },
    backupConfigured: config.dropboxConfigured,
    publisherConfigured: config.tiktokConfigured,
    queue: { queued, active },
    priority,
    preferredWorkerId: priority[0] || null,
    workers,
  };
}

