// Nettoyage des archives restantes (médias « Archive » de la bibliothèque
// TikTok ou jobs sans fichiers locaux) et purge Dropbox des anciens médias
// absents du tableau de bord.
//
// Sécurité :
//  - les jobs actifs, les contenus ad-site et tous les jobs encore présents
//    dans le tableau de bord sont protégés ;
//  - sur Dropbox, seule la racine /tk-cdn est lue, et seules les entrées
//    rattachées à un identifiant de média absent du tableau de bord sont
//    supprimées ; tkcdn-state.zip et tout fichier non reconnu restent intacts ;
//  - après le nettoyage, la sauvegarde d'état tkcdn-state.zip est reconstruite
//    à partir de l'état local pour que la restauration ne fasse pas réapparaître
//    les médias supprimés.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { deleteRemoteEntry, listRemoteTree, sendStateToDropbox } from "./dropbox.js";
import { getJob, listJobs, removeJob, UUID_RE } from "./jobs.js";
import { exportMediaStore, removeMediaItemEverywhere } from "./media.js";
import { isBundleJob } from "./playlist.js";
import {
  deleteImages,
  getLibrarySnapshot,
  invalidateImageUrls,
  invalidateLibraryCache,
  listLibrary,
  MAX_LOOKUP_PAGES,
  refreshLibraryInBackground,
} from "./tiktok.js";

const STATE_FILE = path.join(config.dataDir, "data", "archive-cleanup.json");
// Lecture complète de la bibliothèque TikTok (toutes les pages, jusqu'à
// MAX_LOOKUP_PAGES) : la lecture normale ne voit que les 1 000 premières
// images, or les archives anciennes sont plus loin dans la bibliothèque.
const DEEP_LIBRARY_TTL_MS = 90_000;
const DEEP_LIBRARY_RETRY_MS = 15_000;
const DEEP_LIBRARY_TIMEOUT_FALLBACK_MS = 180_000;
const DEEP_LIBRARY_POLL_TTL_FALLBACK_MS = 600_000;
// Les images supprimées par ce nettoyage restent masquées quelques minutes
// dans l'inventaire local si un ancien instantané TikTok les contient encore.
const RECENT_PURGE_TTL_MS = 5 * 60_000;
const FINISHED_JOB_STATUSES = new Set(["done", "error", "recovered", "cancelled"]);
const SEGMENT_IMAGE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-seg_\d+$/i;
const MEDIA_ROOT_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(.*)$/i;
const REMOTE_ROOT = "/tk-cdn";
const STATE_REMOTE_LOWER = `${REMOTE_ROOT}/tkcdn-state.zip`.toLowerCase();
const MAX_LOG_LINES = 500;
const MAX_FAILURES = 300;
const MAX_LIST = 300;
const IMAGE_DELETE_CHUNK = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

function sanitizeErrorText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

// ---------- Bibliothèques TikTok : instantané mémoire et lecture complète ----------

const deepLibrary = {
  images: null,
  fetchedAt: 0,
  lastAttemptAt: 0,
  lastFailureAt: 0,
  startedAt: 0,
  finishedAt: 0,
  pages: 0,
  imagesRead: 0,
  pending: null,
  error: null,
  timedOut: false,
  reason: null,
};
const recentlyPurged = {
  fileIds: new Map(),
  prefixes: new Map(),
};

function pruneRecentlyPurged(now = Date.now()) {
  for (const [fileId, expiresAt] of recentlyPurged.fileIds) {
    if (expiresAt <= now) recentlyPurged.fileIds.delete(fileId);
  }
  for (const [prefix, expiresAt] of recentlyPurged.prefixes) {
    if (expiresAt <= now) recentlyPurged.prefixes.delete(prefix);
  }
}

function rememberPurgedImages(fileIds = [], prefix = null) {
  const now = Date.now();
  pruneRecentlyPurged(now);
  const expiresAt = now + RECENT_PURGE_TTL_MS;
  for (const fileId of fileIds) {
    if (fileId != null) recentlyPurged.fileIds.set(String(fileId), expiresAt);
  }
  if (prefix) recentlyPurged.prefixes.set(String(prefix), expiresAt);
}

function filterRecentlyPurged(images) {
  pruneRecentlyPurged();
  if (recentlyPurged.fileIds.size === 0 && recentlyPurged.prefixes.size === 0) return images;
  return images.filter((image) => {
    if (image?.fileId != null && recentlyPurged.fileIds.has(String(image.fileId))) return false;
    const name = String(image?.name || "");
    for (const prefix of recentlyPurged.prefixes.keys()) {
      if (prefix && name.startsWith(prefix)) return false;
    }
    return true;
  });
}

function imageKey(image) {
  if (image?.fileId != null) return `id:${image.fileId}`;
  if (image?.webUri) return `uri:${image.webUri}`;
  return `name:${image?.name || ""}`;
}

function mergeLibraryImages(base, extra) {
  const byKey = new Map();
  for (const image of Array.isArray(base) ? base : []) {
    if (image) byKey.set(imageKey(image), image);
  }
  for (const image of Array.isArray(extra) ? extra : []) {
    if (image) byKey.set(imageKey(image), image);
  }
  return [...byKey.values()];
}

export function getArchiveLibraryState() {
  return {
    full: Boolean(deepLibrary.images),
    pending: Boolean(deepLibrary.pending),
    error: deepLibrary.error || null,
    timedOut: Boolean(deepLibrary.timedOut),
    reason: deepLibrary.reason || null,
    updatedAt: deepLibrary.fetchedAt || null,
    startedAt: deepLibrary.startedAt || null,
    elapsedMs:
      deepLibrary.startedAt && (deepLibrary.pending || deepLibrary.finishedAt)
        ? Math.max(0, (deepLibrary.pending ? Date.now() : deepLibrary.finishedAt) - deepLibrary.startedAt)
        : 0,
    pages: deepLibrary.pages || 0,
    images: deepLibrary.images ? deepLibrary.images.length : 0,
  };
}

function deepLibraryPollTtlMs() {
  const value = Number(config.archiveDeepLibraryPollTtlMs);
  return Number.isFinite(value) && value > 0
    ? Math.max(200, value)
    : DEEP_LIBRARY_POLL_TTL_FALLBACK_MS;
}

// Démarre (ou rejoint) la lecture complète de la bibliothèque TikTok, sans
// bloquer l'appelant. Renvoie la promesse en cours, ou null si un résultat
// complet assez récent est déjà disponible ou si une erreur vient d'être vue.
function startFullLibraryRead({
  force = false,
  retry = false,
  ttlMs = DEEP_LIBRARY_TTL_MS,
} = {}) {
  if (!config.tiktokConfigured) return null;
  if (deepLibrary.pending) return deepLibrary.pending;
  const now = Date.now();
  const effectiveTtl = Number.isFinite(Number(ttlMs))
    ? Math.max(0, Number(ttlMs))
    : DEEP_LIBRARY_TTL_MS;
  // Un résultat complet récent est toujours réutilisé (le sondage de la
  // fenêtre utilise 10 min) ; seule une demande explicite (retry) force une
  // nouvelle lecture, ou un résultat plus vieux que le TTL.
  if (!force && !retry && deepLibrary.images && now - deepLibrary.fetchedAt < effectiveTtl) {
    return null;
  }
  // Après un échec, seule une demande explicite (retry) relance la lecture :
  // le sondage automatique du Dashboard ne doit jamais relancer en boucle une
  // lecture qui vient d'échouer ou de dépasser son délai.
  if (!force && !retry && deepLibrary.error) {
    return null;
  }
  const timeoutMs = Math.max(
    500,
    Number(config.archiveDeepLibraryTimeoutMs) || DEEP_LIBRARY_TIMEOUT_FALLBACK_MS
  );
  const concurrency = Math.max(
    1,
    Math.min(8, Math.floor(Number(config.archiveDeepLibraryConcurrency) || 2))
  );
  const pageDelayMs = Number.isFinite(Number(config.archiveDeepLibraryPageDelayMs))
    ? Math.max(0, Math.floor(Number(config.archiveDeepLibraryPageDelayMs)))
    : 250;
  const task = (async () => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    const startedAt = Date.now();
    deepLibrary.startedAt = startedAt;
    deepLibrary.lastAttemptAt = startedAt;
    deepLibrary.finishedAt = 0;
    deepLibrary.pages = 0;
    deepLibrary.imagesRead = 0;
    deepLibrary.error = null;
    deepLibrary.timedOut = false;
    deepLibrary.reason = null;
    let lastLogAt = startedAt;
    let scan = null;
    console.log(
      `[archive-cleanup] lecture complète de la bibliothèque TikTok démarrée : ${MAX_LOOKUP_PAGES} page(s) maximum, ${concurrency} page(s) en parallèle, pause ${pageDelayMs} ms, budget ${Math.round(timeoutMs / 1000)} s.`
    );
    try {
      const images = await listLibrary({
        maxPages: MAX_LOOKUP_PAGES,
        signal: controller.signal,
        concurrency,
        pageDelayMs,
        onScanDone: (result) => {
          scan = result;
        },
        onProgress: (info) => {
          if (Number.isFinite(info?.pages)) deepLibrary.pages = info.pages;
          if (Number.isFinite(info?.images)) deepLibrary.imagesRead = info.images;
          const nowMs = Date.now();
          const pages = deepLibrary.pages;
          if (pages === 1 || pages % 25 === 0 || nowMs - lastLogAt >= 10_000) {
            lastLogAt = nowMs;
            console.log(
              `[archive-cleanup] lecture complète TikTok : ${pages} page(s) lue(s), ${deepLibrary.imagesRead} image(s), ${Math.round((nowMs - startedAt) / 1000)} s écoulées (budget ${Math.round(timeoutMs / 1000)} s).`
            );
          }
        },
      });
      if (timedOut || controller.signal.aborted) {
        const error = new Error(
          `Lecture complète du stockage interrompue au bout de ${Math.round(timeoutMs / 1000)} s.`
        );
        error.timedOut = true;
        error.userMessage = error.message;
        throw error;
      }
      deepLibrary.images = Array.isArray(images) ? images : [];
      deepLibrary.fetchedAt = Date.now();
      deepLibrary.error = null;
      deepLibrary.timedOut = false;
      const elapsedMs = deepLibrary.fetchedAt - startedAt;
      const reason = scan?.stoppedByTotal
        ? `total TikTok atteint (${scan.total} image(s))`
        : scan?.duplicatePage
          ? `page répétée (page ${scan.duplicatePage} identique à la page ${scan.duplicateOfPage})`
          : scan?.endOfLibrary
            ? `fin de bibliothèque (page ${scan.endOfLibrary})`
            : scan?.truncated
              ? `plafond de ${MAX_LOOKUP_PAGES} page(s) atteint`
              : "parcours terminé";
      deepLibrary.reason = reason;
      console.log(
        `[archive-cleanup] lecture complète TikTok terminée : ${deepLibrary.pages} page(s), ${deepLibrary.images.length} image(s), ${Math.round(elapsedMs / 1000)} s — ${reason}.`
      );
      return deepLibrary.images;
    } catch (err) {
      const elapsedMs = Date.now() - startedAt;
      const aborted = timedOut || controller.signal.aborted || Boolean(err?.timedOut);
      deepLibrary.timedOut = aborted;
      const message = aborted
        ? `Lecture complète du stockage interrompue au bout de ${Math.round(timeoutMs / 1000)} s.`
        : "Le service de stockage n'a pas répondu pour le moment.";
      deepLibrary.error = message;
      deepLibrary.lastFailureAt = Date.now();
      deepLibrary.reason = aborted ? "délai dépassé" : "erreur";
      console.error(
        `[archive-cleanup] lecture complète TikTok échouée après ${Math.round(elapsedMs / 1000)} s (${deepLibrary.pages} page(s) lue(s), ${deepLibrary.imagesRead} image(s)) : ${message}`
      );
      if (err && typeof err === "object" && !err.userMessage) err.userMessage = message;
      throw err;
    } finally {
      clearTimeout(timer);
      deepLibrary.finishedAt = Date.now();
      deepLibrary.pending = null;
    }
  })();
  deepLibrary.pending = task;
  // Évite un rejet non géré quand la lecture tourne en arrière-plan.
  task.catch(() => {});
  return task;
}

async function loadFullLibrary({ force = false, retry = false, ttlMs } = {}) {
  if (config.tiktokConfigured) {
    const task = startFullLibraryRead(
      ttlMs == null ? { force, retry } : { force, retry, ttlMs }
    );
    if (task) {
      try {
        await task;
      } catch {
        // l'erreur est exposée dans libraryData.error
      }
    }
  }
  return getLibraryData({ full: true });
}

// Choisit la meilleure liste d'images disponible sans jamais attendre TikTok :
// lecture complète si elle existe, sinon instantané mémoire (1 000 premières
// images). Une lecture d'instantané en arrière-plan est lancée au besoin.
function getLibraryData({ full = false } = {}) {
  if (!config.tiktokConfigured) {
    return {
      images: [],
      source: "none",
      full: false,
      loaded: false,
      pending: false,
      error: "Le service de stockage n'est pas disponible pour le moment.",
      updatedAt: null,
      pages: 0,
      timedOut: false,
      startedAt: null,
      elapsedMs: 0,
      reason: null,
    };
  }
  const snapshot = getLibrarySnapshot();
  let images = [];
  let source = "none";
  if (deepLibrary.images) {
    images = deepLibrary.images;
    source = "full";
  }
  if (snapshot.loaded) {
    if (source === "full") images = mergeLibraryImages(images, snapshot.images);
    else {
      images = Array.isArray(snapshot.images) ? snapshot.images : [];
      source = "snapshot";
    }
  }
  const deepPending = Boolean(deepLibrary.pending);
  const deepError = deepLibrary.error || null;
  const snapshotError =
    snapshot.error && !snapshot.fresh && !deepLibrary.images
      ? sanitizeErrorText(snapshot.error)
      : null;
  let pending;
  let error;
  if (full) {
    // Mode lecture complète (fenêtre de confirmation, nettoyage) : seul l'état
    // de la lecture complète décide de l'attente et de l'erreur. Une lecture
    // courte en arrière-plan ne doit ni masquer un échec ni prolonger l'attente.
    pending = deepPending;
    error = deepPending ? null : deepError;
    if (source === "none") {
      if (!error && !pending) pending = true;
    }
  } else {
    // Mode instantané court : l'erreur de la lecture complète ne bloque pas
    // l'usage des 1 000 premières images (plan B).
    pending = deepPending;
    error = snapshotError || (source === "none" ? deepError : null);
    if (source !== "full" && !snapshot.fresh && !deepPending && !snapshotError) {
      // Rafraîchit l'instantané court sans bloquer l'inventaire.
      const refresh = refreshLibraryInBackground();
      if (refresh) pending = true;
    }
    if (snapshot.pending || deepPending) pending = true;
    if (source === "none") {
      if (!error && snapshotError) error = snapshotError;
      // Première lecture en cours ou en attente (scan catalogue) : l'interface
      // attend sans afficher d'erreur définitive.
      if (!error && !pending) pending = true;
    } else if (snapshotError && !error) {
      error = snapshotError;
    }
  }
  const visible = filterRecentlyPurged(images);
  const elapsedMs =
    deepLibrary.startedAt && (deepPending || deepLibrary.finishedAt)
      ? Math.max(0, (deepPending ? Date.now() : deepLibrary.finishedAt) - deepLibrary.startedAt)
      : 0;
  return {
    images: visible,
    source,
    full: Boolean(deepLibrary.images),
    loaded: source !== "none",
    pending,
    error,
    updatedAt: deepLibrary.fetchedAt || snapshot.fetchedAt || null,
    pages: deepLibrary.pages || 0,
    timedOut: Boolean(deepLibrary.timedOut),
    startedAt: deepLibrary.startedAt || null,
    elapsedMs,
    reason: deepLibrary.reason || null,
  };
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${Math.round(value)} o`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} Ko`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} Mo`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} Go`;
}

function isActiveJob(job) {
  if (!job) return false;
  if (job.completing) return true;
  return !FINISHED_JOB_STATUSES.has(String(job.status || ""));
}

function isAdSiteJob(job) {
  if (!job) return false;
  if (job.storage === "adsite" || job.storage === "hf" || isBundleJob(job)) return true;
  if (Array.isArray(job.bundles) && job.bundles.length > 0) return true;
  return (
    Array.isArray(job.segments) &&
    job.segments.some((segment) => segment?.bundle || segment?.storage === "adsite")
  );
}

function hasLocalPlayableFiles(job) {
  if (!job?.id) return false;
  const dir = path.join(config.outputsDir, job.id);
  return (
    fs.existsSync(path.join(dir, "master.m3u8")) && fs.existsSync(path.join(dir, "enc.key"))
  );
}

// Un job « archive » est un ancien média non ad-site qui n'a plus de lecture
// locale complète (archive TikTok seule ou playlist/clé absentes). Les jobs
// actifs, ad-site et les vidéos encore lisibles localement sont protégés.
function isArchiveJob(job) {
  if (!job?.id) return false;
  if (isActiveJob(job) || isAdSiteJob(job)) return false;
  if (job.status === "recovered" || job.origin === "library") return true;
  return job.status === "done" && !hasLocalPlayableFiles(job);
}

function mediaTitle(entry, id) {
  if (typeof entry?.title === "string" && entry.title.trim()) return entry.title.trim();
  return `Vidéo ${id.slice(0, 8)}`;
}

function listOutputIds() {
  const ids = new Set();
  try {
    for (const entry of fs.readdirSync(config.outputsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && UUID_RE.test(entry.name)) ids.add(entry.name.toLowerCase());
    }
  } catch {
    // outputs absent ou illisible
  }
  return ids;
}

function mediaEntryCounts() {
  const counts = new Map();
  const titles = new Map();
  try {
    const store = exportMediaStore();
    for (const space of Object.values(store?.users || {})) {
      if (!space || typeof space !== "object") continue;
      for (const [rawId, entry] of Object.entries(space.items || {})) {
        const id = String(rawId).toLowerCase();
        if (!UUID_RE.test(id) || !entry || typeof entry !== "object") continue;
        counts.set(id, (counts.get(id) || 0) + 1);
        if (!titles.has(id)) titles.set(id, mediaTitle(entry, id));
      }
    }
  } catch {
    // media.json absent ou illisible
  }
  return { counts, titles };
}

function parseMediaRoot(name) {
  const match = MEDIA_ROOT_RE.exec(String(name || ""));
  if (!match) return null;
  const id = match[1].toLowerCase();
  const rest = match[2] || "";
  if (rest === "" || /^\.zip$/i.test(rest) || /^[._-]/.test(rest)) return id;
  return null;
}

// Regroupe les entrées Dropbox par entrée de premier niveau sous /tk-cdn.
function aggregateRemoteEntries(entries) {
  const top = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const rawPath = String(entry?.path || "").replace(/\/+$/, "");
    const lower = rawPath.toLowerCase();
    if (!lower.startsWith(`${REMOTE_ROOT.toLowerCase()}/`)) continue;
    const rel = rawPath.slice(REMOTE_ROOT.length + 1);
    if (!rel) continue;
    const parts = rel.split("/");
    const first = parts[0];
    if (!first) continue;
    const topPath = `${REMOTE_ROOT}/${first}`;
    const key = topPath.toLowerCase();
    let record = top.get(key);
    if (!record) {
      record = {
        path: topPath,
        type: parts.length > 1 ? "folder" : entry.tag === "folder" ? "folder" : "file",
        files: 0,
        bytes: 0,
        modifiedAt: null,
      };
      top.set(key, record);
    }
    if (parts.length > 1 || entry.tag === "folder") record.type = "folder";
    if (entry.tag !== "folder") {
      record.files += 1;
      record.bytes += Math.max(0, Number(entry.size) || 0);
      if (entry.modifiedAt && entry.modifiedAt > (record.modifiedAt || 0)) {
        record.modifiedAt = entry.modifiedAt;
      }
    }
  }
  return top;
}

function classifyRemote(top, protectedJobIds) {
  const targets = [];
  const protectedEntries = [];
  const ignored = [];
  let stateBackup = null;
  for (const [key, entry] of top) {
    if (key === STATE_REMOTE_LOWER) {
      stateBackup = {
        present: true,
        path: entry.path,
        size: entry.files ? entry.bytes : null,
        modifiedAt: entry.modifiedAt || null,
      };
      protectedEntries.push({
        path: entry.path,
        type: entry.type,
        files: entry.files,
        bytes: entry.bytes,
        reason: "sauvegarde d'état pour la restauration",
      });
      continue;
    }
    const id = parseMediaRoot(entry.path.slice(REMOTE_ROOT.length + 1));
    if (!id) {
      ignored.push({
        path: entry.path,
        type: entry.type,
        files: entry.files,
        bytes: entry.bytes,
        reason: "nom non reconnu : conservé par précaution",
      });
      continue;
    }
    if (protectedJobIds.has(id)) {
      protectedEntries.push({
        ...entry,
        id,
        reason: "média encore présent dans le tableau de bord",
      });
      continue;
    }
    targets.push({ ...entry, id });
  }
  targets.sort((a, b) => a.path.localeCompare(b.path));
  protectedEntries.sort((a, b) => a.path.localeCompare(b.path));
  ignored.sort((a, b) => a.path.localeCompare(b.path));
  const sum = (list, field) => list.reduce((total, item) => total + (Number(item[field]) || 0), 0);
  return {
    targets,
    protected: protectedEntries,
    ignored,
    stateBackup,
    targetCount: targets.length,
    targetFiles: sum(targets, "files"),
    targetBytes: sum(targets, "bytes"),
    protectedCount: protectedEntries.length,
    protectedFiles: sum(protectedEntries, "files"),
    protectedBytes: sum(protectedEntries, "bytes"),
    ignoredCount: ignored.length,
    ignoredFiles: sum(ignored, "files"),
    ignoredBytes: sum(ignored, "bytes"),
  };
}

const TARGET_KINDS = {
  dropbox: "backup",
  "archive-tiktok": "archive-online",
};

function sanitizeTarget(target) {
  return {
    id: target.id,
    name: target.name,
    kinds: [...target.kinds].map((kind) => TARGET_KINDS[kind] || kind),
    imageCount: target.imageCount,
    hasJob: target.hasJob,
    hasOutputs: target.hasOutputs,
    mediaEntryCount: target.mediaEntryCount,
    backupPaths: target.backupPaths,
    backupFiles: target.backupFiles,
    backupBytes: target.backupBytes,
  };
}

function sanitizeInventory(raw) {
  return {
    ok: true,
    generatedAt: raw.generatedAt,
    config: {
      publisherConfigured: Boolean(raw.config?.publisherConfigured),
      backupConfigured: Boolean(raw.config?.backupConfigured),
    },
    catalog: raw.libraryInfo,
    catalogError: raw.libraryError ? "Le service de stockage est temporairement indisponible." : null,
    warnings: raw.warnings,
    media: raw.targets.slice(0, MAX_LIST).map(sanitizeTarget),
    mediaTotal: raw.targets.length,
    imagesTotal: raw.imageCount,
    protectedJobs: raw.protectedJobs.slice(0, MAX_LIST).map((job) => ({
      id: job.id,
      name: job.name,
      status: job.status,
    })),
    protectedJobCount: raw.protectedJobs.length,
    backup: {
      ...raw.dropboxInfo,
      targets: (raw.dropboxInfo.targets || []).slice(0, MAX_LIST),
      protected: (raw.dropboxInfo.protected || []).slice(0, 50),
      ignored: (raw.dropboxInfo.ignored || []).slice(0, 50),
    },
    counts: {
      media: raw.counts.media,
      images: raw.counts.images,
      backupEntries: raw.counts.dropboxEntries,
      backupFiles: raw.counts.backupFiles,
      backupBytes: raw.counts.backupBytes,
      protectedJobs: raw.counts.protectedJobs,
      protectedBackupEntries: raw.counts.protectedDropboxEntries,
      protectedBackupFiles: raw.counts.protectedDropboxFiles,
      ignoredBackupEntries: raw.counts.ignoredDropboxEntries,
    },
  };
}

async function computeInventory({
  includeRemote = true,
  libraryData = null,
  ignoreDeleted = null,
  deferRemoteWhilePending = false,
} = {}) {
  const generatedAt = Date.now();
  const warnings = [];
  const lib = libraryData || getLibraryData({ full: false });
  let libraryImages = Array.isArray(lib.images) ? lib.images : [];
  const libraryError = lib.error ? sanitizeErrorText(lib.error) : null;
  if (libraryError) {
    warnings.push("Le service de stockage est temporairement indisponible.");
  } else if (lib.pending) {
    warnings.push("Lecture du stockage en cours : les archives au-delà des 1 000 premiers fichiers sont comptées à l'ouverture de la confirmation.");
  }

  const ignoreFileIds = ignoreDeleted?.fileIds || new Set();
  const ignorePrefixes = Array.isArray(ignoreDeleted?.prefixes) ? ignoreDeleted.prefixes : [];
  const visibleImages = libraryImages.filter((image) => {
    if (image?.fileId != null && ignoreFileIds.has(String(image.fileId))) return false;
    const name = String(image?.name || "");
    return !ignorePrefixes.some((prefix) => prefix && name.startsWith(prefix));
  });

  const allImagesById = new Map();
  const segmentIds = new Set();
  for (const image of visibleImages) {
    const name = String(image?.name || "");
    const match = MEDIA_ROOT_RE.exec(name);
    if (!match) continue;
    const id = match[1].toLowerCase();
    if (!allImagesById.has(id)) allImagesById.set(id, []);
    allImagesById.get(id).push(image);
    if (SEGMENT_IMAGE_RE.test(name)) segmentIds.add(id);
  }

  const jobs = listJobs().filter((job) => job?.id && UUID_RE.test(String(job.id)));
  const jobsById = new Map(jobs.map((job) => [String(job.id).toLowerCase(), job]));
  const outputIds = listOutputIds();
  const { counts: entryCounts, titles } = mediaEntryCounts();

  const targets = new Map();
  const addTarget = (id, fields = {}) => {
    const key = String(id).toLowerCase();
    if (!UUID_RE.test(key)) return null;
    let target = targets.get(key);
    if (!target) {
      target = {
        id: key,
        name: titles.get(key) || fields.name || `Vidéo ${key.slice(0, 8)}`,
        kinds: [],
        imageFileIds: [],
        imageWebUris: [],
        imageCount: 0,
        hasJob: false,
        hasOutputs: false,
        mediaEntryCount: 0,
        backupPaths: [],
        backupFiles: 0,
        backupBytes: 0,
      };
      targets.set(key, target);
    }
    if (fields.kind && !target.kinds.includes(fields.kind)) target.kinds.push(fields.kind);
    if (fields.name && target.name.startsWith("Vidéo ")) target.name = fields.name;
    return target;
  };

  // 1. Archives présentes uniquement dans la bibliothèque TikTok (aucun job).
  for (const id of segmentIds) {
    if (jobsById.has(id)) continue;
    addTarget(id, { kind: "archive-tiktok" });
  }

  // 2. Jobs « archive » (sans lecture locale complète), jamais ad-site ni actifs.
  const targetJobIds = new Set();
  const protectedJobs = [];
  for (const job of jobs) {
    const id = String(job.id).toLowerCase();
    if (isArchiveJob(job)) {
      targetJobIds.add(id);
      addTarget(id, {
        kind: "job-archive",
        name: job.name || null,
      });
    } else {
      protectedJobs.push({
        id,
        name: job.name || `Vidéo ${id.slice(0, 8)}`,
        status: job.status || null,
      });
    }
  }
  const protectedJobIds = new Set(protectedJobs.map((job) => job.id));

  // 3. Fiches Médias orphelines (aucun job ni image) : uniquement avec une
  // lecture complète de la bibliothèque, pour ne jamais classer en orpheline
  // une archive ancienne située au-delà des 1 000 premières images.
  if (!libraryError && lib.full && lib.loaded && !lib.pending) {
    for (const id of entryCounts.keys()) {
      if (jobsById.has(id) || allImagesById.has(id)) continue;
      addTarget(id, { kind: "media-orpheline" });
    }
  }

  // 4. Inventaire Dropbox : tout média sous /tk-cdn dont l'identifiant n'est
  // pas un job encore protégé (donc absent du tableau de bord après nettoyage).
  const dropboxInfo = {
    configured: Boolean(config.dropboxConfigured),
    available: false,
    folderMissing: false,
    error: null,
    stateBackup: null,
    targets: [],
    protected: [],
    ignored: [],
    targetCount: 0,
    targetFiles: 0,
    targetBytes: 0,
    protectedCount: 0,
    protectedFiles: 0,
    protectedBytes: 0,
    ignoredCount: 0,
    ignoredFiles: 0,
    ignoredBytes: 0,
  };
  if (!includeRemote || (deferRemoteWhilePending && lib.pending)) {
    dropboxInfo.error = null;
    dropboxInfo.pending = true;
  } else if (!config.dropboxConfigured) {
    dropboxInfo.error =
      "Le service de sauvegarde n'est pas configuré : seule la suppression locale peut être lancée.";
  } else {
    try {
      const listed = await listRemoteTree();
      const top = aggregateRemoteEntries(listed.entries);
      const classified = classifyRemote(top, protectedJobIds);
      dropboxInfo.available = true;
      dropboxInfo.folderMissing = Boolean(listed.folderMissing);
      dropboxInfo.stateBackup = classified.stateBackup;
      dropboxInfo.targets = classified.targets;
      dropboxInfo.protected = classified.protected;
      dropboxInfo.ignored = classified.ignored;
      dropboxInfo.targetCount = classified.targetCount;
      dropboxInfo.targetFiles = classified.targetFiles;
      dropboxInfo.targetBytes = classified.targetBytes;
      dropboxInfo.protectedCount = classified.protectedCount;
      dropboxInfo.protectedFiles = classified.protectedFiles;
      dropboxInfo.protectedBytes = classified.protectedBytes;
      dropboxInfo.ignoredCount = classified.ignoredCount;
      dropboxInfo.ignoredFiles = classified.ignoredFiles;
      dropboxInfo.ignoredBytes = classified.ignoredBytes;
      for (const entry of classified.targets) {
        const target = addTarget(entry.id, { kind: "backup" });
        if (!target) continue;
        target.backupPaths.push(entry.path);
        target.backupFiles += entry.files;
        target.backupBytes += entry.bytes;
      }
    } catch (err) {
      dropboxInfo.error = "Le service de sauvegarde est temporairement indisponible.";
      warnings.push("Le service de sauvegarde est temporairement indisponible.");
    }
  }

  // Complète chaque cible (y compris celles ajoutées par Dropbox) avec ses
  // images TikTok et ses restes locaux.
  for (const target of targets.values()) {
    const images = allImagesById.get(target.id) || [];
    target.imageFileIds = images
      .map((image) => (image?.fileId != null ? String(image.fileId) : ""))
      .filter(Boolean);
    target.imageWebUris = images
      .map((image) => (typeof image?.webUri === "string" ? image.webUri : ""))
      .filter(Boolean);
    target.imageCount = images.length;
    target.hasJob = jobsById.has(target.id);
    target.hasOutputs = outputIds.has(target.id);
    target.mediaEntryCount = entryCounts.get(target.id) || 0;
  }

  const targetList = [...targets.values()].sort((a, b) =>
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  const imageCount = targetList.reduce((total, target) => total + target.imageCount, 0);
  const counts = {
    media: targetList.length,
    images: imageCount,
    dropboxEntries: dropboxInfo.targetCount,
    backupFiles: dropboxInfo.targetFiles,
    backupBytes: dropboxInfo.targetBytes,
    protectedJobs: protectedJobCount(protectedJobs),
    protectedDropboxEntries: dropboxInfo.protectedCount,
    protectedDropboxFiles: dropboxInfo.protectedFiles,
    ignoredDropboxEntries: dropboxInfo.ignoredCount,
  };

  const libraryInfo = {
    source: lib.source,
    full: Boolean(lib.full),
    loaded: Boolean(lib.loaded),
    pending: Boolean(lib.pending),
    error: libraryError ? "Le service de stockage est temporairement indisponible." : null,
    timedOut: Boolean(lib.timedOut),
    startedAt: lib.startedAt || null,
    elapsedMs: Number(lib.elapsedMs) || 0,
    reason: lib.reason || null,
    updatedAt: lib.updatedAt || null,
    pages: Number(lib.pages) || 0,
    images: visibleImages.length,
  };
  return {
    ok: true,
    generatedAt,
    config: {
      publisherConfigured: Boolean(config.tiktokConfigured),
      backupConfigured: Boolean(config.dropboxConfigured),
    },
    libraryInfo,
    libraryError,
    warnings,
    targets: targetList,
    imageCount,
    protectedJobs,
    protectedJobIds,
    dropboxInfo,
    counts,
  };
}

function protectedJobCount(list) {
  return list.length;
}

// Modes de lecture TikTok de l'inventaire :
//  - "snapshot" : réponse immédiate depuis l'instantané mémoire (jamais TikTok) ;
//  - "start-full" : démarre la lecture complète en arrière-plan et répond tout
//    de suite (pending=true) ; l'interface interroge à nouveau ;
//  - "await-full" : attend la lecture complète (API directe et nettoyage).
export async function buildArchiveCleanupInventory(options = {}) {
  const {
    includeRemote = true,
    libraryMode = "await-full",
    freshLibrary = false,
    retryFull = false,
  } = options;
  let libraryData;
  if (!config.tiktokConfigured) {
    libraryData = getLibraryData({ full: true });
  } else if (freshLibrary || libraryMode === "await-full") {
    libraryData = await loadFullLibrary({
      retry: retryFull,
      ttlMs: retryFull ? 0 : deepLibraryPollTtlMs(),
    });
  } else if (libraryMode === "start-full") {
    // Sondage de la fenêtre : une lecture complète réussie est réutilisée
    // (10 min par défaut) et n'est jamais relancée par le sondage répété ;
    // seul ?retry=1 ou une lecture vraiment ancienne en démarre une nouvelle.
    startFullLibraryRead({
      retry: retryFull,
      ttlMs: retryFull ? 0 : deepLibraryPollTtlMs(),
    });
    libraryData = getLibraryData({ full: true });
  } else {
    libraryData = getLibraryData({ full: false });
  }
  const raw = await computeInventory({
    includeRemote,
    libraryData,
    deferRemoteWhilePending: libraryMode === "start-full" || freshLibrary,
  });
  return sanitizeInventory(raw);
}

// ---------- État, progression et journal ----------

function emptyProgress() {
  return {
    mediaTotal: 0,
    mediaDone: 0,
    mediaFailed: 0,
    imagesTotal: 0,
    imagesDone: 0,
    imagesFailed: 0,
    backupEntriesTotal: 0,
    backupEntriesDone: 0,
    backupEntriesFailed: 0,
    backupFilesTotal: 0,
    backupFilesDeleted: 0,
    backupBytesDeleted: 0,
  };
}

function emptyState() {
  return {
    running: false,
    mode: null,
    planB: false,
    phase: "idle",
    startedAt: null,
    finishedAt: null,
    progress: emptyProgress(),
    inventoryBefore: null,
    inventoryAfter: null,
    log: [],
    result: null,
    error: null,
  };
}

let state = null;
let stateLoaded = false;

function loadStateFromDisk() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!raw || typeof raw !== "object") throw new Error("état illisible");
    state = {
      ...emptyState(),
      ...raw,
      progress: { ...emptyProgress(), ...(raw.progress || {}) },
      log: Array.isArray(raw.log) ? raw.log.slice(-MAX_LOG_LINES) : [],
      running: false,
      phase: raw.running ? "error" : raw.phase || "idle",
    };
    if (raw.running) {
      state.error = "Nettoyage interrompu par un redémarrage du serveur.";
    }
  } catch {
    state = emptyState();
  }
}

function snapshot() {
  loadStateFromDisk();
  return JSON.parse(JSON.stringify(state));
}

async function persistState() {
  try {
    await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmp, STATE_FILE);
  } catch (err) {
    console.warn(`[archive-cleanup] écriture du journal impossible : ${err.message}`);
  }
}

function addLog(level, text) {
  loadStateFromDisk();
  const message = String(text || "").trim();
  if (!message) return;
  state.log.push({ at: Date.now(), level, text: message });
  if (state.log.length > MAX_LOG_LINES) {
    state.log.splice(0, state.log.length - MAX_LOG_LINES);
  }
  if (level === "error") console.error(`[archive-cleanup] ${message}`);
  else if (level === "warn") console.warn(`[archive-cleanup] ${message}`);
  else console.log(`[archive-cleanup] ${message}`);
}

export function getArchiveCleanupState() {
  return snapshot();
}

function makeRunError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export async function startArchiveCleanup({ hooks = {}, libraryMode = "full" } = {}) {
  loadStateFromDisk();
  if (state.running) {
    throw makeRunError(
      "Un nettoyage est déjà en cours. Attendez la fin avant de relancer.",
      409
    );
  }
  const planB = libraryMode === "snapshot";
  state = {
    ...emptyState(),
    running: true,
    mode: "archives",
    planB,
    phase: "preparing",
    startedAt: Date.now(),
  };
  addLog(
    "info",
    planB
      ? "Nettoyage des archives restantes et purge Dropbox demandé en plan B (cibles confirmées par la lecture courte TikTok, sans lecture complète ; médias du tableau de bord protégés)."
      : "Nettoyage des archives restantes et purge Dropbox demandé (médias archivés absents du tableau de bord uniquement)."
  );
  setTimeout(() => {
    runTask(hooks, { planB }).catch(async (err) => {
      loadStateFromDisk();
      state.running = false;
      state.finishedAt = Date.now();
      state.phase = "error";
      state.error = sanitizeErrorText(err?.message || "Nettoyage interrompu.");
      addLog("error", `Nettoyage interrompu : ${state.error}`);
      state.result = {
        mode: "archives",
        error: state.error,
        progress: { ...state.progress },
      };
      await persistState();
      hooks.onFinished?.(snapshot());
    });
  }, 0);
  return snapshot();
}

function logInventoryBefore(raw) {
  const targets = raw.targets;
  const dropTargets = raw.dropboxInfo.targets || [];
  addLog(
    "info",
    `Inventaire avant : ${targets.length} média(s) ciblé(s), ${raw.imageCount} image(s) TikTok, ${dropTargets.length} entrée(s) Dropbox (${raw.dropboxInfo.targetFiles} fichier(s), ${formatBytes(raw.dropboxInfo.targetBytes)}) ; ${raw.protectedJobIds.size} média(s) du tableau de bord protégé(s).`
  );
  for (const target of targets.slice(0, MAX_LIST)) {
    const parts = [];
    if (target.imageCount) parts.push(`${target.imageCount} image(s) TikTok`);
    if (target.hasJob) parts.push("job local");
    if (target.hasOutputs) parts.push("dossier local");
    if (target.mediaEntryCount) parts.push("fiche Médias");
    if (target.backupPaths.length) {
      parts.push(`Dropbox : ${target.backupPaths.join(", ")}`);
    }
    addLog(
      "info",
      `Cible « ${target.name} » (${target.id.slice(0, 8)}) : ${parts.join(", ") || "aucun reste local"}.`
    );
  }
  if (targets.length > MAX_LIST) addLog("info", `… et ${targets.length - MAX_LIST} autre(s) média(s).`);
  for (const entry of dropTargets.slice(0, MAX_LIST)) {
    addLog(
      "info",
      `Dropbox avant : ${entry.path} (${entry.type === "folder" ? "dossier" : "fichier"}, ${entry.files} fichier(s), ${formatBytes(entry.bytes)}) à supprimer.`
    );
  }
  if (dropTargets.length > MAX_LIST) {
    addLog("info", `… et ${dropTargets.length - MAX_LIST} autre(s) entrée(s) Dropbox.`);
  }
  const stateInfo = raw.dropboxInfo.stateBackup;
  if (raw.dropboxInfo.available) {
    addLog(
      "info",
      `Dropbox protégé : ${raw.dropboxInfo.protectedCount} entrée(s) conservée(s), dont tkcdn-state.zip ${stateInfo?.present ? "présent" : "absent"}. ${raw.dropboxInfo.ignoredCount} entrée(s) non reconnue(s) ignorée(s).`
    );
  }
}

async function deleteTargetImages(target) {
  const fileIds = target.imageFileIds;
  if (fileIds.length === 0) {
    return { deletedIds: [], failed: [], deletedWebUris: [] };
  }
  const deletedIds = [];
  const failed = [];
  const deletedFileIdSet = new Set();
  for (let start = 0; start < fileIds.length; start += IMAGE_DELETE_CHUNK) {
    const chunk = fileIds.slice(start, start + IMAGE_DELETE_CHUNK);
    const results = await deleteImages(chunk);
    for (const result of Array.isArray(results) ? results : []) {
      if (result?.ok) {
        deletedIds.push(String(result.fileId));
        deletedFileIdSet.add(String(result.fileId));
      } else {
        failed.push({
          fileId: result?.fileId != null ? String(result.fileId) : null,
          error: sanitizeErrorText(result?.error || "suppression refusée"),
        });
      }
    }
    if (start + IMAGE_DELETE_CHUNK < fileIds.length) await sleep(100);
  }
  // Les URLs sont invalidées globalement pour toutes les images de la cible :
  // les images supprimées ne doivent plus être servies depuis le cache.
  return { deletedIds, failed, deletedWebUris: target.imageWebUris };
}

async function runTask(hooks, { planB = false } = {}) {
  loadStateFromDisk();
  const failures = [];
  const addFailure = (failure) => {
    if (failures.length < MAX_FAILURES) failures.push(failure);
  };
  const removedMedia = [];
  const removedById = new Map();
  const backupRemoved = [];
  const deletedFileIds = new Set();
  const deletedPrefixes = [];
  const failedMediaIds = new Set();
  const deletedWebUris = [];

  state.phase = "inventory";
  let beforeLibrary;
  if (!config.tiktokConfigured) {
    beforeLibrary = getLibraryData({ full: true });
  } else if (planB) {
    // Plan B : aucune lecture complète TikTok. On nettoie uniquement les
    // cibles confirmées par la lecture courte (1 000 premières images), les
    // médias du tableau de bord restant protégés par leur job local.
    addLog(
      "warn",
      "Plan B : nettoyage sur les cibles confirmées par la lecture courte de la bibliothèque TikTok (1 000 premières images). La lecture complète n'est pas relancée : les archives situées au-delà des 1 000 premières images ne sont pas traitées dans ce passage."
    );
    await persistState();
    beforeLibrary = getLibraryData({ full: false });
  } else {
    addLog(
      "info",
      "Lecture complète de la bibliothèque TikTok (toutes les pages, budget borné) pour l'inventaire avant le nettoyage…"
    );
    await persistState();
    beforeLibrary = await loadFullLibrary({ ttlMs: deepLibraryPollTtlMs() });
  }
  const rawBefore = await computeInventory({
    includeRemote: true,
    libraryData: beforeLibrary,
  });
  state.inventoryBefore = sanitizeInventory(rawBefore);
  state.progress.mediaTotal = rawBefore.targets.length;
  state.progress.imagesTotal = rawBefore.imageCount;
  state.progress.backupEntriesTotal = rawBefore.dropboxInfo.targetCount || 0;
  state.progress.backupFilesTotal = rawBefore.dropboxInfo.targetFiles || 0;
  logInventoryBefore(rawBefore);
  await persistState();

  if (
    config.tiktokConfigured &&
    (rawBefore.libraryError || (planB && (!beforeLibrary.loaded || beforeLibrary.source === "none")))
  ) {
    throw new Error(
      `Lecture de la bibliothèque TikTok impossible : ${rawBefore.libraryError || "aucune cible confirmée par la lecture courte"}. Aucune suppression n'a été lancée.`
    );
  }
  if (config.dropboxConfigured && rawBefore.dropboxInfo.error) {
    throw new Error(
      `Lecture de Dropbox impossible : ${rawBefore.dropboxInfo.error}. Aucune suppression n'a été lancée.`
    );
  }

  // ---- Phase 1 : archives TikTok, jobs/état, liens publics et restes locaux ----
  state.phase = "media-delete";
  for (const target of rawBefore.targets) {
    const id = target.id;
    const label = target.name || `Vidéo ${id.slice(0, 8)}`;
    try {
      const currentJob = getJob(id);
      if (
        currentJob &&
        (isActiveJob(currentJob) || isAdSiteJob(currentJob) || !isArchiveJob(currentJob))
      ) {
        failedMediaIds.add(id);
        state.progress.mediaFailed += 1;
        addFailure({
          stage: "local",
          id,
          name: label,
          error: "Ce média n'est plus une archive : conservé.",
        });
        addLog(
          "warn",
          `Média « ${label} » conservé : il n'est plus considéré comme une archive (actif, ad-site ou lisible localement).`
        );
        continue;
      }

      // Images TikTok : suppression contrôlée avant de retirer la fiche et
      // les fichiers locaux, pour ne pas laisser réapparaître l'archive.
      let imagesDeleted = 0;
      let imagesFailed = 0;
      if (config.tiktokConfigured && target.imageFileIds.length > 0) {
        const result = await deleteTargetImages(target);
        imagesDeleted = result.deletedIds.length;
        imagesFailed = result.failed.length;
        state.progress.imagesDone += imagesDeleted;
        state.progress.imagesFailed += imagesFailed;
        for (const fileId of result.deletedIds) deletedFileIds.add(fileId);
        deletedWebUris.push(...result.deletedWebUris);
        if (imagesFailed > 0) {
          failedMediaIds.add(id);
          state.progress.mediaFailed += 1;
          const firstError = result.failed[0]?.error || "suppression refusée";
          addFailure({
            stage: "tiktok",
            id,
            name: label,
            error: `${imagesFailed} image(s) non supprimée(s) : ${firstError}`,
          });
          addLog(
            "error",
            `Archive « ${label} » conservée : ${imagesFailed} image(s) TikTok non supprimée(s) (${firstError}). Sa sauvegarde Dropbox est conservée.`
          );
          if (imagesDeleted > 0) {
            // Seules les images réellement supprimées sont masquées : les
            // images en échec restent visibles pour un prochain passage.
            rememberPurgedImages(result.deletedIds, null);
            hooks.rememberDeleted?.({ fileIds: result.deletedIds });
          }
          continue;
        }
        if (imagesDeleted > 0) {
          deletedPrefixes.push(`${id}-`);
          rememberPurgedImages(result.deletedIds, `${id}-`);
          hooks.rememberDeleted?.({ fileIds: result.deletedIds, prefix: `${id}-seg_` });
        }
      }

      const hadLocalJob = Boolean(currentJob);
      const hadOutputs = fs.existsSync(path.join(config.outputsDir, id));
      const hadMediaEntry = (() => {
        try {
          const store = exportMediaStore();
          for (const space of Object.values(store?.users || {})) {
            if (space?.items && Object.prototype.hasOwnProperty.call(space.items, id)) return true;
          }
        } catch {
          // media.json illisible
        }
        return false;
      })();

      if (hadLocalJob) removeJob(id);
      removeMediaItemEverywhere(id);
      await fsp.rm(path.join(config.outputsDir, id), { recursive: true, force: true });

      const localTouched =
        hadLocalJob || hadOutputs || hadMediaEntry || imagesDeleted > 0;

      let record = removedById.get(id);
      if (!record) {
        record = {
          id,
          name: label,
          kinds: [...target.kinds],
          imagesDeleted,
          jobRemoved: hadLocalJob,
          mediaEntryRemoved: hadMediaEntry,
          outputDirRemoved: hadOutputs,
          backupPaths: [],
        };
        removedById.set(id, record);
        removedMedia.push(record);
      } else {
        record.imagesDeleted += imagesDeleted;
      }

      if (localTouched) {
        state.progress.mediaDone += 1;
        const details = [];
        if (imagesDeleted > 0) details.push(`${imagesDeleted} image(s) TikTok`);
        if (hadLocalJob) details.push("job local");
        if (hadOutputs) details.push("dossier local (playlist, segments, clé, jeton public)");
        if (hadMediaEntry) details.push("fiche Médias et lien public");
        addLog(
          "info",
          `Archive « ${label} » (${id.slice(0, 8)}) supprimée de tk-cdn : ${details.join(", ") || "entrée locale"}.`
        );
      } else if (target.backupPaths.length > 0) {
        state.progress.mediaDone += 1;
        addLog(
          "info",
          `Ancien média « ${label} » (${id.slice(0, 8)}) : aucun reste local sur tk-cdn, purge Dropbox uniquement.`
        );
      } else {
        addLog(
          "warn",
          `Média « ${label} » (${id.slice(0, 8)}) : aucun élément local, TikTok ou Dropbox à supprimer.`
        );
      }
    } catch (err) {
      failedMediaIds.add(id);
      state.progress.mediaFailed += 1;
      const message = sanitizeErrorText(err?.userMessage || err?.message || "suppression impossible");
      addFailure({ stage: "local", id, name: label, error: message });
      addLog("error", `Média « ${label} » non supprimé : ${message}`);
    }
    await persistState();
  }
  if (deletedWebUris.length > 0) {
    try {
      invalidateImageUrls(deletedWebUris);
    } catch {
      // invalidation facultative
    }
  }

  // ---- Phase 2 : purge des entrées Dropbox des anciens médias ----
  if (config.dropboxConfigured) {
    state.phase = "backup-delete";
    const dropTargets = rawBefore.dropboxInfo.targets || [];
    addLog(
      "info",
      `Dropbox : suppression de ${dropTargets.length} entrée(s) sous /tk-cdn (${rawBefore.dropboxInfo.targetFiles} fichier(s), ${formatBytes(rawBefore.dropboxInfo.targetBytes)}).`
    );
    for (const entry of dropTargets) {
      if (failedMediaIds.has(entry.id)) {
        addLog(
          "warn",
          `Dropbox : ${entry.path} conservée car la suppression locale de l'archive ${entry.id.slice(0, 8)} a échoué.`
        );
        continue;
      }
      const currentJob = getJob(entry.id);
      if (currentJob && (isActiveJob(currentJob) || isAdSiteJob(currentJob) || !isArchiveJob(currentJob))) {
        addLog(
          "warn",
          `Dropbox : ${entry.path} conservée car un média protégé utilise de nouveau cet identifiant.`
        );
        continue;
      }
      try {
        const result = await deleteRemoteEntry(entry.path);
        state.progress.backupEntriesDone += 1;
        state.progress.backupFilesDeleted += entry.files;
        state.progress.backupBytesDeleted += entry.bytes;
        backupRemoved.push({
          path: entry.path,
          id: entry.id,
          type: entry.type,
          files: entry.files,
          bytes: entry.bytes,
          alreadyMissing: Boolean(result?.missing),
        });
        const record = removedById.get(entry.id);
        if (record) record.backupPaths.push(entry.path);
        addLog(
          "info",
          `Dropbox : ${entry.path} supprimé${result?.missing ? " (déjà absent)" : ""} (${entry.type === "folder" ? "dossier" : "fichier"}, ${entry.files} fichier(s), ${formatBytes(entry.bytes)}).`
        );
      } catch (err) {
        state.progress.backupEntriesFailed += 1;
        const message = sanitizeErrorText(err?.userMessage || err?.message || "suppression refusée");
        addFailure({ stage: "backup", path: entry.path, id: entry.id, error: message });
        addLog("error", `Dropbox : ${entry.path} non supprimé : ${message}`);
      }
      await persistState();
    }
    const stillProtected = rawBefore.dropboxInfo.protected || [];
    if (stillProtected.length > 0) {
      addLog(
        "info",
        `Dropbox : ${stillProtected.length} entrée(s) protégée(s) conservée(s) (${stillProtected.map((entry) => entry.path).slice(0, 20).join(", ")}${stillProtected.length > 20 ? "…" : ""}).`
      );
    }
    if ((rawBefore.dropboxInfo.ignored || []).length > 0) {
      addLog(
        "info",
        `Dropbox : ${rawBefore.dropboxInfo.ignored.length} entrée(s) non reconnue(s) ignorée(s) (${rawBefore.dropboxInfo.ignored.map((entry) => entry.path).slice(0, 20).join(", ")}${rawBefore.dropboxInfo.ignored.length > 20 ? "…" : ""}).`
      );
    }

    // Reconstruit tkcdn-state.zip sans les médias supprimés : la restauration
    // garde les comptes, dossiers, réglages et médias protégés, sans résurrection.
    state.phase = "state-backup";
    try {
      const sent = await sendStateToDropbox({ automatic: false, force: true });
      state.stateBackup = {
        updated: true,
        skipped: Boolean(sent?.skipped),
        path: sent?.path || `${REMOTE_ROOT}/tkcdn-state.zip`,
        filename: sent?.filename || "tkcdn-state.zip",
        size: Number.isFinite(sent?.size) ? sent.size : null,
        uploadedAt: sent?.uploadedAt || Date.now(),
        summary: sent?.summary || null,
        warnings: Array.isArray(sent?.warnings) ? sent.warnings.slice(0, 30) : [],
      };
      addLog(
        "info",
        `Sauvegarde d'état tkcdn-state.zip reconstruite après nettoyage (${sent?.summary?.users ?? "?"} compte(s), ${sent?.summary?.jobs ?? "?"} contenu(s), ${sent?.summary?.items ?? "?"} fiche(s) Médias, ${sent?.summary?.covers ?? "?"} couverture(s)) : la restauration Dropbox reste saine.`
      );
    } catch (err) {
      const message = sanitizeErrorText(err?.userMessage || err?.message || "envoi impossible");
      state.stateBackup = { updated: false, error: message };
      addFailure({ stage: "state-backup", error: message });
      addLog(
        "error",
        `Sauvegarde d'état tkcdn-state.zip non reconstruite : ${message}. Les archives supprimées ne réapparaîtront pas, mais relance « Tout envoyer » dans Workers ou ce nettoyage après correction.`
      );
    }
  } else {
    addLog(
      "warn",
      "Dropbox n'est pas configuré : aucune archive distante n'a été lue ni supprimée, et tkcdn-state.zip n'a pas été mis à jour."
    );
  }

  // ---- Inventaire après et fin ----
  state.phase = "after-inventory";
  try {
    // Retire localement les images supprimées de la lecture complète déjà
    // faite : inutile de relire toutes les pages TikTok après le nettoyage.
    if (deepLibrary.images) {
      deepLibrary.images = filterRecentlyPurged(deepLibrary.images);
      deepLibrary.fetchedAt = Date.now();
    }
    let afterLibrary;
    if (planB) {
      // Plan B : inventaire après depuis la lecture courte, sans nouvelle
      // lecture complète TikTok.
      afterLibrary = getLibraryData({ full: false });
    } else {
      afterLibrary = getLibraryData({ full: true });
      if (config.tiktokConfigured && !afterLibrary.full && !afterLibrary.error) {
        afterLibrary = await loadFullLibrary({ ttlMs: deepLibraryPollTtlMs() });
      }
    }
    const rawAfter = await computeInventory({
      includeRemote: true,
      libraryData: afterLibrary,
      ignoreDeleted: { fileIds: deletedFileIds, prefixes: deletedPrefixes },
    });
    state.inventoryAfter = sanitizeInventory(rawAfter);
    const statePresent = rawAfter.dropboxInfo.stateBackup?.present;
    addLog(
      "info",
      `Inventaire après : ${rawAfter.targets.length} média(s) ciblé(s) restant(s), ${rawAfter.imageCount} image(s) TikTok restante(s), ${rawAfter.dropboxInfo.targetCount} entrée(s) Dropbox restante(s) à purger ; tkcdn-state.zip ${rawAfter.config.dropboxConfigured ? (statePresent ? "présent" : "absent") : "non configuré"}.`
    );
    for (const target of rawAfter.targets.slice(0, MAX_LIST)) {
      addLog(
        "warn",
        `Cible restante « ${target.name} » (${target.id.slice(0, 8)}) : ${target.imageCount} image(s) TikTok, ${target.hasJob ? "job local, " : ""}${target.hasOutputs ? "dossier local, " : ""}${target.mediaEntryCount ? "fiche Médias, " : ""}${target.backupPaths.length ? `Dropbox ${target.backupPaths.join(", ")}` : "aucun reste Dropbox"}. Relance le nettoyage pour la traiter.`
      );
    }
  } catch (err) {
    const message = sanitizeErrorText(err?.message || "inventaire après impossible");
    addLog("warn", `Inventaire après incomplet : ${message}`);
    state.inventoryAfter = null;
  }

  if (config.tiktokConfigured && deletedFileIds.size > 0) {
    try {
      invalidateLibraryCache();
      void refreshLibraryInBackground();
    } catch {
      // rafraîchissement facultatif
    }
  }

  state.phase = "done";
  state.running = false;
  state.finishedAt = Date.now();
  state.error = null;
  const summaryParts = [];
  summaryParts.push(`${state.progress.mediaDone} média(s)/archive(s) nettoyé(s)`);
  if (state.progress.mediaFailed) summaryParts.push(`${state.progress.mediaFailed} échec(s)`);
  summaryParts.push(
    `${state.progress.backupEntriesDone} entrée(s) Dropbox supprimée(s) (${state.progress.backupFilesDeleted} fichier(s), ${formatBytes(state.progress.backupBytesDeleted)})`
  );
  if (state.progress.backupEntriesFailed) {
    summaryParts.push(`${state.progress.backupEntriesFailed} échec(s) Dropbox`);
  }
  if (state.stateBackup?.updated) summaryParts.push("sauvegarde d'état reconstruite");
  else if (state.stateBackup && !state.stateBackup.updated) {
    summaryParts.push("sauvegarde d'état non mise à jour");
  }
  const remainingAfter = state.inventoryAfter?.counts?.media || 0;
  if (remainingAfter > 0) {
    summaryParts.push(`${remainingAfter} cible(s) restante(s) à relancer`);
  }
  const summary = `${summaryParts.join(" ; ")}.`;
  state.result = {
    mode: "archives",
    planB: Boolean(state.planB),
    mediaDeleted: state.progress.mediaDone,
    mediaFailed: state.progress.mediaFailed,
    imagesDeleted: state.progress.imagesDone,
    imagesFailed: state.progress.imagesFailed,
    backupEntriesDeleted: state.progress.backupEntriesDone,
    backupEntriesFailed: state.progress.backupEntriesFailed,
    backupFilesDeleted: state.progress.backupFilesDeleted,
    backupBytesDeleted: state.progress.backupBytesDeleted,
    stateBackup: state.stateBackup || null,
    inventoryBefore: state.inventoryBefore,
    inventoryAfter: state.inventoryAfter,
    removed: removedMedia.slice(0, MAX_LIST),
    backupRemoved: backupRemoved.slice(0, MAX_LIST),
    failures: failures.slice(0, MAX_FAILURES),
    failuresTotal: failures.length,
    progress: { ...state.progress },
    summary,
  };
  addLog("info", `Nettoyage terminé : ${summary}`);
  await persistState();
  hooks.onFinished?.(snapshot());
}
