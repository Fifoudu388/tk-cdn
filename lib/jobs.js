// Suivi des traitements : en mémoire pendant le traitement, puis relu depuis
// outputs/<id>/job.json pour que les vidéos restent lisibles après un redémarrage.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

const jobs = new Map();
// Jobs terminés gardés en mémoire : au-delà, les plus anciens sont relus depuis
// le disque à la demande. Les jobs actifs ne sont jamais retirés.
const MAX_RETAINED_JOBS = 64;
// Cache de lecture des job.json : le contenu n'est relu et reparsé que si le
// fichier a changé (date ou taille). Limité pour ne pas tout garder en mémoire.
const STORED_CACHE_LIMIT = 256;
const SUMMARY_CACHE_LIMIT = 2000;
const FINISHED_STATUSES = new Set(["done", "error", "recovered", "cancelled"]);
const storedJobsCache = new Map(); // id -> { mtimeMs, size, raw }
const jobSummariesCache = new Map(); // id -> { mtimeMs, size, summary }
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Statuts d'un traitement encore en cours.
export const ACTIVE_STATUSES = new Set([
  "downloading",
  "queued",
  "converting",
  "uploading",
  "finalizing",
]);
export const INTERRUPTED_MESSAGE =
  "Traitement interrompu : le serveur a redémarré pendant la conversion.";

const STAGE_LABELS = {
  downloading: "Téléchargement du lien",
  queued: "Préparation",
  converting: "Conversion de la vidéo",
  uploading: "Enregistrement du média",
  finalizing: "Finalisation",
  retrying: "Nouvelle tentative",
  done: "Terminé",
  error: "Échec",
  cancelled: "Conversion annulée",
  recovered: "Archive",
};

const STAGE_HINTS = {
  downloading: "Le serveur télécharge la vidéo depuis le lien source",
  queued: "Préparation du dossier de travail",
  converting: "Conversion de la vidéo et préparation des fichiers de lecture",
  uploading: "Enregistrement du média",
  finalizing: "Préparation des liens de lecture",
  retrying: "Erreur temporaire : nouvel essai en cours",
  done: "Conversion terminée, vidéo prête à lire",
  error: "La conversion n'a pas abouti",
  cancelled: "La conversion a été annulée.",
  recovered: "Fichiers locaux absents : média retrouvé dans l'hébergement",
};
const VISITOR_FORBIDDEN_RE =
  /tiktok|hugging\s*face|\bhf\b|hf_|dropbox|ad[-_\s]?site|\bpng\b|\bbmp\b|biblioth[eè]que|library|ffmpeg|\bhls\b|aes(?:-128)?|enc\.key|\.m3u8|playlist|segments?|cl[eé]\s*(?:aes|de chiffrement)|chiffr|tiktok_|dropbox_/i;

function safeVisitorError(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (VISITOR_FORBIDDEN_RE.test(text)) return "Traitement impossible pour le moment. Réessaie plus tard.";
  return text;
}

const SEGMENT_FILE_RE = /^seg_\d{5}\.ts$/;

// Nom de segment d'une entrée de job.json, quel que soit son ancien format :
// `{ segment: "seg_00001.ts" }` ou `{ name: "<id>-seg_00001" }` (sans image).
export function segmentNameForJob(jobId, entry) {
  if (!entry) return null;
  if (typeof entry.segment === "string" && SEGMENT_FILE_RE.test(entry.segment)) {
    return entry.segment;
  }
  if (typeof entry.name === "string") {
    const id = String(jobId || "");
    let base = id && entry.name.startsWith(`${id}-`) ? entry.name.slice(id.length + 1) : entry.name;
    if (/^seg_\d{5}$/.test(base)) base = `${base}.ts`;
    if (SEGMENT_FILE_RE.test(base)) return base;
  }
  return null;
}

// Nombre total de segments attendu pour un job. Le total confirmé par le worker
// (segmentsTotal) fait foi ; sinon on estime depuis la durée vidéo et la durée
// d'un segment. Sans cette estimation, un job interrompu pendant la conversion
// avec 100 segments déjà envoyés sur 1550 pouvait être cru « complet » et
// « Reprendre » finalisait une vidéo tronquée.
export function expectedSegmentTotal(job) {
  const declared = Number(job?.segmentsTotal) || 0;
  const uploaded = Math.max(
    Number(job?.segmentsUploaded) || 0,
    Array.isArray(job?.segments) ? job.segments.length : 0
  );
  if (declared > 0) return Math.max(declared, uploaded);
  const duration = Number(job?.convertDuration) || Number(job?.duration) || 0;
  const segDuration = Number(job?.segDuration) || 6;
  if (duration > 0 && segDuration > 0) {
    return Math.max(Math.ceil(duration / segDuration), uploaded);
  }
  return uploaded;
}

// Nombre de segments minimal pour considérer que tous les segments sont là.
// Quand le total n'a jamais été confirmé (conversion encore en cours), on
// tolère un segment d'écart sur l'estimation par la durée.
export function requiredSegmentTotal(job) {
  const declared = Number(job?.segmentsTotal) || 0;
  const expected = expectedSegmentTotal(job);
  if (declared > 0) return expected;
  const uploaded = Math.max(
    Number(job?.segmentsUploaded) || 0,
    Array.isArray(job?.segments) ? job.segments.length : 0
  );
  const duration = Number(job?.convertDuration) || Number(job?.duration) || 0;
  const segDuration = Number(job?.segDuration) || 6;
  if (duration > 0 && segDuration > 0) {
    return Math.max(uploaded, Math.max(1, Math.ceil(duration / segDuration) - 1));
  }
  return expected;
}

// Rassemble les segments d'un job depuis job.json et, si besoin, depuis les
// images TikTok de sa bibliothèque (anciens jobs dont la liste est incomplète
// ou sans webUri). L'image n'est pas obligatoire pour finaliser : elle peut
// être retrouvée plus tard par nom/file_id lors de la lecture.
export function collectJobSegments(job, { libraryImages = [] } = {}) {
  const jobId = String(job?.id || "");
  const bySegment = new Map();
  const merge = (segment, fields = {}) => {
    if (!segment || !SEGMENT_FILE_RE.test(segment)) return;
    const current = bySegment.get(segment) || {
      segment,
      name: `${jobId}-${segment.replace(/\.ts$/, "")}`,
    };
    const next = { ...current };
    for (const [key, value] of Object.entries(fields)) {
      if (value != null && value !== "") next[key] = value;
    }
    bySegment.set(segment, next);
  };
  const entries = Array.isArray(job?.segments) ? job.segments : [];
  for (const entry of entries) {
    const segment = segmentNameForJob(jobId, entry);
    if (!segment) continue;
    merge(segment, {
      name: typeof entry.name === "string" && entry.name ? entry.name : undefined,
      webUri:
        typeof entry.webUri === "string" && entry.webUri.trim() ? entry.webUri : undefined,
      fileId: entry.fileId != null && String(entry.fileId) ? String(entry.fileId) : undefined,
      // Stockage Hugging Face : chemin neutre du segment chiffré (jamais d'URL
      // ni de jeton) et stockage ad-site (bundle/offset/length) conservés pour
      // la reprise et la reconstruction de playlist.
      storage:
        typeof entry.storage === "string" && entry.storage ? entry.storage : undefined,
      hfPath:
        typeof entry.hfPath === "string" && entry.hfPath.trim() ? entry.hfPath.trim() : undefined,
      bundle: typeof entry.bundle === "string" && entry.bundle ? entry.bundle : undefined,
      offset: Number.isInteger(entry.offset) ? entry.offset : undefined,
      length: Number.isInteger(entry.length) ? entry.length : undefined,
    });
  }
  let libraryCount = 0;
  const escapedId = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const imageRe = new RegExp(`^${escapedId}-(seg_\\d{5})(?:\\.ts)?$`);
  for (const image of Array.isArray(libraryImages) ? libraryImages : []) {
    const name = typeof image?.name === "string" ? image.name : "";
    const match = imageRe.exec(name);
    if (!match) continue;
    libraryCount++;
    const segment = `${match[1]}.ts`;
    merge(segment, {
      name,
      webUri:
        typeof image.webUri === "string" && image.webUri.trim() ? image.webUri : undefined,
      fileId: image.fileId != null && String(image.fileId) ? String(image.fileId) : undefined,
    });
  }
  const segments = [...bySegment.values()].sort((a, b) =>
    a.segment.localeCompare(b.segment)
  );
  const expected = Math.max(expectedSegmentTotal(job), libraryCount);
  const required = Math.max(requiredSegmentTotal(job), Math.min(libraryCount, expected));
  return {
    expected,
    required,
    segments,
    missing: Math.max(0, required - segments.length),
    hasAll: required > 0 && segments.length >= required,
    estimated: (Number(job?.segmentsTotal) || 0) <= 0 && expected > 0,
  };
}

// Vrai si tous les segments du job ont été envoyés et sont retrouvables : la
// finalisation peut alors aboutir sans la vidéo source.
export function hasAllSegments(job) {
  return collectJobSegments(job).hasAll;
}

// Position des jobs en attente dans la file (ordre de création, celui que les
// workers réclament). Les vidéos sélectionnées dans le Dashboard mais pas
// encore envoyées comptent aussi : elles occupent déjà leur place.
export function queuePositions(jobs) {
  const positions = new Map();
  const queued = (Array.isArray(jobs) ? jobs : [])
    .filter(
      (job) =>
        job &&
        job.queue === "distributed" &&
        job.status === "queued" &&
        (job.sourceMode === "pending-upload" || job.sourceReady !== false)
    )
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const total = queued.length;
  queued.forEach((job, index) => {
    positions.set(job.id, { position: index + 1, total });
  });
  return positions;
}

// Détecte un échec survenu après l'envoi de tous les segments, y compris pour
// un ancien job dont le message stocké accusait à tort le téléchargement.
export function isLateFailure(job, libraryImages = []) {
  if (job?.status !== "error") return false;
  const state = collectJobSegments(job, { libraryImages });
  if (state.hasAll) return true;
  const uploaded = Number(job.segmentsUploaded) || 0;
  // L'ancien message ne suffit pas quand le total est estimé par la durée :
  // un job interrompu à 100 / 1550 segments porte aussi ce texte et ne doit
  // jamais être pris pour un échec en finalisation.
  return (
    uploaded > 0 &&
    !state.estimated &&
    /interrompu le téléchargement de la vidéo|renvoie la vidéo pour recommencer/i.test(
      String(job.error || "")
    )
  );
}

export function createJob(id, token) {
  const job = {
    id,
    token,
    status: "queued",
    stage: "queued",
    segmentsTotal: 0,
    segmentsUploaded: 0,
    segmentsGenerated: 0,
    error: null,
    playerUrl: null,
    createdAt: Date.now(),
    finishedAt: null,
    name: null,
    size: null,
    duration: null,
    convertDuration: null,
    convertOutTime: 0,
    convertSpeed: null,
    encodeMode: null,
    encodeLabel: null,
    videoAction: null,
    audioAction: null,
    convertStartedAt: null,
    uploadStartedAt: null,
    finalizingStartedAt: null,
    segDuration: null,
    owner: null,
    segments: [],
    retry: null,
    queue: null,
    workerId: null,
    workerName: null,
  };
  jobs.set(id, job);
  return job;
}

// Un traitement non terminé relu du disque après un redémarrage est interrompu.
// L'heure de fin est stable : dernière modification de job.json, ou date de création.
function normalizeStoredJob(job, fallbackTime = null) {
  if (!job || typeof job !== "object") return null;
  const copy = { ...job };
  // Les contenus créés avant les comptes appartiennent à l'admin.
  if (!copy.owner) copy.owner = config.admin?.user || null;
  if (!copy.stage) copy.stage = copy.status;
  // Les jobs de la file distribuée restent actifs : le gestionnaire de
  // workers les reprend au démarrage (ou les remet en file si le worker a
  // disparu). Le mode direct garde l'ancien comportement (échec lisible).
  const distributed = copy.queue === "distributed";
  if (!["done", "error", "recovered", "cancelled"].includes(copy.status) && !distributed) {
    copy.status = "error";
    copy.stage = "error";
    copy.error = copy.error || INTERRUPTED_MESSAGE;
    copy.finishedAt =
      copy.finishedAt || fallbackTime || copy.createdAt || Date.now();
  }
  // Un envoi Dropbox en cours au moment du redémarrage ne reprend pas seul.
  if (copy.dropbox && typeof copy.dropbox === "object" && copy.dropbox.status === "sending") {
    copy.dropbox = {
      ...copy.dropbox,
      status: "error",
      error:
        "Envoi de la sauvegarde interrompu par le redémarrage du serveur. La sauvegarde automatique réessaiera ; tu peux aussi relancer l'envoi.",
      failedAt: fallbackTime || Date.now(),
    };
  }
  return copy;
}

function statJobFile(metaPath) {
  try {
    const stat = fs.statSync(metaPath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

function jobSummary(job) {
  return {
    id: job.id,
    queue: job.queue || null,
    status: job.status,
    stage: job.stage,
    workerId: job.workerId || null,
    workerName: job.workerName || null,
    leaseId: job.leaseId || null,
    leaseExpiresAt: job.leaseExpiresAt || null,
    completing: Boolean(job.completing),
    attempts: Number(job.attempts) || 0,
    sourceReady: job.sourceReady,
    sourceRetainedWorkerId: job.sourceRetained?.workerId || null,
    createdAt: job.createdAt || null,
  };
}

function readStoredJob(id, metaPath, stamp) {
  const cached = storedJobsCache.get(id);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    storedJobsCache.delete(id);
    storedJobsCache.set(id, cached);
    return cached.raw;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    storedJobsCache.delete(id);
    jobSummariesCache.delete(id);
    return null;
  }
  if (!raw || raw.id !== id) {
    storedJobsCache.delete(id);
    jobSummariesCache.delete(id);
    return null;
  }
  storedJobsCache.delete(id);
  storedJobsCache.set(id, { mtimeMs: stamp.mtimeMs, size: stamp.size, raw });
  while (storedJobsCache.size > STORED_CACHE_LIMIT) {
    storedJobsCache.delete(storedJobsCache.keys().next().value);
  }
  jobSummariesCache.delete(id);
  return raw;
}

function pruneJobsCache() {
  if (jobs.size <= MAX_RETAINED_JOBS) return;
  const finished = [];
  for (const job of jobs.values()) {
    if (job.completing) continue;
    if (!FINISHED_STATUSES.has(job.status)) continue;
    finished.push(job);
  }
  finished.sort((a, b) => (a.finishedAt || a.createdAt || 0) - (b.finishedAt || b.createdAt || 0));
  let excess = jobs.size - MAX_RETAINED_JOBS;
  for (const job of finished) {
    if (excess <= 0) break;
    jobs.delete(job.id);
    excess--;
  }
}

export function getJob(id) {
  if (!UUID_RE.test(id)) return null;
  if (jobs.has(id)) return jobs.get(id);

  const metaPath = path.join(config.outputsDir, id, "job.json");
  const stamp = statJobFile(metaPath);
  if (!stamp) return null;
  const raw = readStoredJob(id, metaPath, stamp);
  if (raw) {
    const job = normalizeStoredJob(raw, stamp.mtimeMs);
    jobs.set(id, job);
    pruneJobsCache();
    return job;
  }
  return null;
}

export function updateJob(id, patch) {
  const job = jobs.get(id) || getJob(id);
  if (job) Object.assign(job, patch);
  return job;
}

// Jobs non terminés actuellement en mémoire (surveillance des baux, sans relire
// le disque à chaque passage).
export function listActiveJobs() {
  const list = [];
  for (const job of jobs.values()) {
    if (job.completing) continue;
    if (!FINISHED_STATUSES.has(job.status)) list.push(job);
  }
  return list;
}

// Résumés légers de tous les contenus : sert aux boucles qui ne consultent que
// la file (worker local, priorité) sans relire ni garder les job.json complets.
export function listJobSummaries() {
  const found = new Map();
  for (const job of jobs.values()) found.set(job.id, jobSummary(job));
  let entries = [];
  try {
    entries = fs.readdirSync(config.outputsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    seen.add(entry.name);
    if (found.has(entry.name)) continue;
    const metaPath = path.join(config.outputsDir, entry.name, "job.json");
    const stamp = statJobFile(metaPath);
    if (!stamp) continue;
    const cached = jobSummariesCache.get(entry.name);
    if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
      found.set(entry.name, cached.summary);
      continue;
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      jobSummariesCache.delete(entry.name);
      continue;
    }
    if (!raw || raw.id !== entry.name) continue;
    const summary = jobSummary(raw);
    jobSummariesCache.delete(entry.name);
    jobSummariesCache.set(entry.name, { mtimeMs: stamp.mtimeMs, size: stamp.size, summary });
    while (jobSummariesCache.size > SUMMARY_CACHE_LIMIT) {
      jobSummariesCache.delete(jobSummariesCache.keys().next().value);
    }
    found.set(entry.name, summary);
  }
  if (jobSummariesCache.size > 0) {
    for (const id of jobSummariesCache.keys()) {
      if (!seen.has(id) && !jobs.has(id)) jobSummariesCache.delete(id);
    }
  }
  return [...found.values()];
}

// Rattache une seule fois les contenus déjà présents sur le disque (job.json
// sans propriétaire) au compte admin.
export async function migrateLegacyJobOwners(adminUsername) {
  if (!adminUsername) return 0;
  let entries = [];
  try {
    entries = fs.readdirSync(config.outputsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let changed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    const metaPath = path.join(config.outputsDir, entry.name, "job.json");
    try {
      const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!raw || raw.id !== entry.name || raw.owner) continue;
      raw.owner = adminUsername;
      await saveJob(raw);
      const inMemory = jobs.get(entry.name);
      if (inMemory) inMemory.owner = adminUsername;
      changed++;
    } catch {
      // Dossier sans job.json lisible : ignoré.
    }
  }
  return changed;
}

export function removeJob(id) {
  jobs.delete(id);
  storedJobsCache.delete(id);
  jobSummariesCache.delete(id);
}

// Écrit l'état courant du traitement dans outputs/<id>/job.json (écriture atomique).
export async function saveJob(job) {
  if (!job?.id || !UUID_RE.test(job.id)) return;
  const jobDir = path.join(config.outputsDir, job.id);
  await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
  const target = path.join(jobDir, "job.json");
  const tmp = path.join(
    jobDir,
    `.job.json.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    // JSON compact : job.json contient la liste des segments et peut être relu
    // souvent ; sans indentation il est nettement plus léger.
    await fsp.writeFile(tmp, JSON.stringify(job), { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  pruneJobsCache();
}

// Liste tous les contenus : mémoire (traitements en cours) + fichiers de suivi
// présents dans outputs/*/job.json (anciens contenus compris).
export function listJobs() {
  const found = new Map();

  for (const job of jobs.values()) found.set(job.id, job);

  let entries = [];
  try {
    entries = fs.readdirSync(config.outputsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name) || found.has(entry.name)) continue;
    const metaPath = path.join(config.outputsDir, entry.name, "job.json");
    const stamp = statJobFile(metaPath);
    if (!stamp) continue;
    const raw = readStoredJob(entry.name, metaPath, stamp);
    if (!raw) continue;
    found.set(entry.name, normalizeStoredJob(raw, stamp.mtimeMs));
  }

  return [...found.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function numberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

// Calcule l'avancement réel à partir de la durée traitée par FFmpeg et des
// segments envoyés à TikTok. Barème global : 0-10 préparation, 10-50 conversion,
// 50-95 envoi TikTok, 98 réécriture de la playlist, 100 terminé.
export function computeProgress(job, now = Date.now()) {
  const stage = job.stage || job.status;
  const active = ACTIVE_STATUSES.has(job.status);
  const duration = numberOrNull(job.duration) ?? numberOrNull(job.convertDuration);
  const convertDuration = numberOrNull(job.convertDuration) ?? duration;
  const convertOut = Math.max(0, Number(job.convertOutTime) || 0);
  const uploadedList = Array.isArray(job.segments) ? job.segments.length : 0;
  const declaredSegmentsTotal = Number(job.segmentsTotal) || 0;
  const convertingNow =
    stage === "converting" || (stage === "retrying" && job.status === "converting");
  // Pendant la conversion, la liste `segments` ne contient que les segments
  // déjà envoyés : elle ne doit jamais servir de total (sinon le Dashboard
  // affiche « 17 / 17 » et un temps restant à 0 s dès le premier segment).
  const segmentsTotal = declaredSegmentsTotal || (convertingNow ? 0 : uploadedList);
  const segmentsUploaded = job.segmentsUploaded || 0;
  const downloadReceived = Number.isFinite(job.downloadReceived)
    ? Math.max(0, Number(job.downloadReceived))
    : null;
  const downloadTotal = Number.isFinite(job.downloadTotal) && job.downloadTotal > 0
    ? Number(job.downloadTotal)
    : null;
  const downloadPercent =
    downloadTotal != null && downloadReceived != null
      ? Math.min(100, Math.floor((downloadReceived / downloadTotal) * 100))
      : null;
  let downloadSpeed = null;
  let downloadEtaSeconds = null;
  if (downloadReceived != null) {
    const downloadStartedAt = Number(job.downloadStartedAt) || Number(job.createdAt) || null;
    if (downloadStartedAt) {
      const elapsed = Math.max(0, (now - downloadStartedAt) / 1000);
      if (elapsed > 0.2 && downloadReceived > 0) {
        downloadSpeed = downloadReceived / elapsed;
      }
      if (downloadTotal != null && downloadSpeed) {
        downloadEtaSeconds = Math.max(
          0,
          Math.round((downloadTotal - downloadReceived) / downloadSpeed)
        );
      }
    }
  }

  let percent = null;
  let etaSeconds = null;
  let speed = null;
  let segmentsEstimated = null;

  if (stage === "downloading") {
    percent = downloadPercent;
    etaSeconds = downloadEtaSeconds;
  } else if (stage === "queued") {
    percent = 0;
  } else if (stage === "converting") {
    if (convertDuration && convertDuration > 0) {
      segmentsEstimated = job.segDuration
        ? Math.max(1, Math.ceil(convertDuration / job.segDuration))
        : null;
    }
    if (convertDuration && convertDuration > 0 && convertOut > 0) {
      const ratio = Math.min(1, convertOut / convertDuration);
      percent = Math.min(50, Math.round(10 + ratio * 40));
      const ffSpeed = Number(job.convertSpeed);
      if (Number.isFinite(ffSpeed) && ffSpeed > 0) {
        speed = ffSpeed;
      } else if (job.convertStartedAt) {
        const elapsed = (now - job.convertStartedAt) / 1000;
        if (elapsed > 0.2) speed = convertOut / elapsed;
      }
      if (speed && speed > 0) {
        etaSeconds = Math.max(0, Math.round((convertDuration - convertOut) / speed));
      }
    } else if (
      !(convertDuration && convertDuration > 0) &&
      downloadTotal != null &&
      downloadReceived != null &&
      downloadTotal > 0
    ) {
      // Durée totale inconnue (MP4 fragmenté sans durée dans l'en-tête, lu en
      // flux) : la progression vient des octets de la source déjà reçus, et
      // non d'une durée FFmpeg qui ne couvrirait que le premier fragment.
      const ratio = Math.min(1, Math.max(0, downloadReceived / downloadTotal));
      if (ratio > 0) percent = Math.min(50, Math.round(10 + ratio * 40));
      else percent = 10;
      const ffSpeed = Number(job.convertSpeed);
      if (Number.isFinite(ffSpeed) && ffSpeed > 0) speed = ffSpeed;
      if (ratio > 0 && ratio < 1) {
        const startedAt =
          Number(job.convertStartedAt) ||
          Number(job.downloadStartedAt) ||
          Number(job.createdAt) ||
          null;
        const elapsed = startedAt ? (now - startedAt) / 1000 : 0;
        if (elapsed >= 2 && ratio >= 0.01) {
          etaSeconds = Math.max(1, Math.round(elapsed * ((1 - ratio) / ratio)));
        }
      }
    } else {
      percent = 10;
    }
  } else if (stage === "uploading" || stage === "retrying") {
    // Pendant la conversion, une nouvelle tentative d'envoi garde la
    // progression de conversion (le total des segments n'est pas encore connu).
    if (stage === "retrying" && job.status === "converting" && convertDuration && convertOut > 0) {
      const ratio = Math.min(1, convertOut / convertDuration);
      percent = Math.min(50, Math.round(10 + ratio * 40));
      const ffSpeed = Number(job.convertSpeed);
      if (Number.isFinite(ffSpeed) && ffSpeed > 0) speed = ffSpeed;
      if (speed && speed > 0) {
        etaSeconds = Math.max(0, Math.round((convertDuration - convertOut) / speed));
      }
    } else {
      const total = segmentsTotal || 1;
      const ratio = Math.min(1, segmentsUploaded / total);
      percent = Math.min(95, Math.round(50 + ratio * 45));
      if (segmentsTotal && segmentsUploaded > 0 && job.uploadStartedAt) {
        const elapsed = Math.max(0.1, (now - job.uploadStartedAt) / 1000);
        const remaining = Math.max(0, segmentsTotal - segmentsUploaded);
        etaSeconds = remaining > 0 ? Math.max(0, Math.round((elapsed / segmentsUploaded) * remaining)) : 0;
      }
    }
  } else if (stage === "finalizing") {
    percent = 98;
    etaSeconds = 2;
  } else if (stage === "done" || stage === "recovered") {
    percent = 100;
    etaSeconds = 0;
  } else if (stage === "cancelled") {
    percent = null;
    etaSeconds = null;
    speed = null;
  } else if (stage === "error") {
    // Dernier avancement connu avant l'échec (téléchargement, conversion ou envoi).
    if (job.downloadStartedAt && downloadPercent != null) {
      percent = downloadPercent;
    }
    if (convertDuration && convertDuration > 0 && convertOut > 0) {
      percent = Math.min(50, Math.round(10 + Math.min(1, convertOut / convertDuration) * 40));
    }
    if (segmentsTotal > 0) {
      percent = Math.min(95, Math.round(50 + Math.min(1, segmentsUploaded / segmentsTotal) * 45));
    }
  }

  let segmentsGenerated = numberOrNull(job.segmentsGenerated);
  if (segmentsGenerated == null) {
    if (stage === "converting") segmentsGenerated = 0;
    else if (["uploading", "retrying", "finalizing", "done", "recovered"].includes(stage)) {
      segmentsGenerated = segmentsTotal;
    }
  }

  let elapsedSeconds = null;
  if (Number.isFinite(job.createdAt)) {
    const end = active ? now : Number.isFinite(job.finishedAt) ? job.finishedAt : null;
    if (end != null) elapsedSeconds = Math.max(0, Math.round((end - job.createdAt) / 1000));
  }

  return {
    stage,
    active,
    percent,
    etaSeconds,
    elapsedSeconds,
    speed,
    duration,
    segmentsTotal: segmentsTotal || null,
    segmentsEstimated,
    segmentsGenerated,
    segmentsUploaded: Number.isFinite(job.segmentsUploaded) ? segmentsUploaded : null,
    downloadReceived,
    downloadTotal,
    downloadPercent,
    downloadSpeed,
    downloadEtaSeconds,
  };
}

// Vue publique d'un traitement (sans le jeton AES ni les URLs internes).
export function publicJob(job, now = Date.now()) {
  const progress = computeProgress(job, now);
  const retry = job.retry && typeof job.retry === "object" ? job.retry : null;
  const pendingUpload = job.status === "queued" && job.sourceMode === "pending-upload";
  const waitingWorker =
    progress.stage === "queued" &&
    job.queue === "distributed" &&
    job.sourceReady !== false &&
    !pendingUpload;
  const lateFinalize = isLateFailure(job);
  const lateTotal = Math.max(
    Number(job.segmentsTotal) || 0,
    Number(job.segmentsUploaded) || 0,
    Array.isArray(job.segments) ? job.segments.length : 0
  );
  const rawError = job.error || null;
  const lateError = safeVisitorError(
    lateFinalize
      ? `Le traitement s'est arrêté pendant la finalisation. Le média est conservé : utilise « Reprendre » pour finaliser sans renvoyer la vidéo.`
      : rawError
  );
  const distributed = job.queue === "distributed";
  const distributedDownload = progress.stage === "downloading" && distributed;
  const stageLabel = lateFinalize
    ? "Échec en finalisation"
    : progress.stage === "retrying" && retry?.label
      ? safeVisitorError(retry.label) || "Nouvelle tentative"
      : pendingUpload
        ? "En attente d'envoi"
        : waitingWorker
          ? "En attente de traitement"
          : distributedDownload
            ? "Téléchargement de la source"
            : STAGE_LABELS[progress.stage] || progress.stage;
  const stageHint = lateFinalize
    ? "Le média est prêt à être finalisé — Reprendre termine le traitement sans renvoyer la vidéo"
    : progress.stage === "retrying" && retry
      ? `Le service a renvoyé une erreur temporaire. Nouvel essai ${retry.attempt}/${retry.maxAttempts} dans ${Math.round((retry.delayMs || 0) / 1000)} s.`
      : pendingUpload
        ? "Vidéo en attente : elle part automatiquement dès que possible"
        : waitingWorker
          ? job.sourceRetained?.workerId
            ? `La vidéo est conservée sur le serveur de traitement « ${job.sourceRetained.workerName || "traitement"} » : elle reprendra automatiquement à son retour.`
            : job.waitingForWorker
              ? "La vidéo reste en file : elle reprendra automatiquement dès que possible."
              : "La vidéo est en file : elle va être prise en charge automatiquement"
          : distributedDownload
            ? job.workerName
              ? job.sourceMode === "remote"
                ? `Le traitement « ${job.workerName} » télécharge la vidéo depuis le lien source.`
                : `Le traitement « ${job.workerName} » reçoit la vidéo source.`
              : "En attente de traitement pour récupérer la vidéo."
            : STAGE_HINTS[progress.stage] || "";
  return {
    id: job.id,
    name: job.name || `Vidéo ${String(job.id).slice(0, 8)}`,
    origin: job.origin === "library" ? "online" : job.origin || "local",
    status: job.status,
    stage: progress.stage,
    stageLabel,
    stageHint,
    queue: job.queue || null,
    workerName: job.workerName || null,
    retry: retry
      ? {
          attempt: retry.attempt,
          maxAttempts: retry.maxAttempts,
          delayMs: retry.delayMs,
          label: retry.label || null,
          segment: retry.segment || null,
        }
      : null,
    active: progress.active,
    percent: progress.percent,
    etaSeconds: progress.etaSeconds,
    elapsedSeconds: progress.elapsedSeconds,
    speed: progress.speed,
    encodeMode: ["copy", "convert"].includes(job.encodeMode) ? job.encodeMode : null,
    encodeLabel: typeof job.encodeLabel === "string" && job.encodeLabel ? job.encodeLabel : null,
    videoAction: ["copy", "convert"].includes(job.videoAction) ? job.videoAction : null,
    audioAction: ["copy", "convert", "none"].includes(job.audioAction) ? job.audioAction : null,
    duration: progress.duration,
    size: numberOrNull(job.size),
    segDuration: numberOrNull(job.segDuration),
    segmentsTotal: progress.segmentsTotal,
    segmentsEstimated: progress.segmentsEstimated,
    segmentsGenerated: progress.segmentsGenerated,
    segmentsUploaded: progress.segmentsUploaded,
    downloadReceived: progress.downloadReceived,
    downloadTotal: progress.downloadTotal,
    downloadPercent: progress.downloadPercent,
    downloadSpeed: progress.downloadSpeed,
    downloadEtaSeconds: progress.downloadEtaSeconds,
    error: lateError,
    playerUrl: job.status === "done" ? job.playerUrl || `/player.html?job=${job.id}` : null,
    createdAt: job.createdAt || null,
    finishedAt: job.finishedAt || null,
    incomplete: (job.origin || "local") === "library" ? true : !job.name || job.duration == null,
  };
}
