// Suivi des traitements : en mémoire pendant le traitement, puis relu depuis
// outputs/<id>/job.json pour que les vidéos restent lisibles après un redémarrage.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

const jobs = new Map();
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
  converting: "Conversion FFmpeg",
  uploading: "Envoi TikTok",
  finalizing: "Réécriture de la playlist",
  retrying: "Nouvelle tentative",
  done: "Terminé",
  error: "Échec",
  recovered: "Archive TikTok",
};

const STAGE_HINTS = {
  downloading: "Le serveur télécharge la vidéo depuis le lien source (aucun worker nécessaire)",
  queued: "Préparation du dossier de travail",
  converting: "Encodage H.264/AAC, chiffrement AES-128 et génération des segments",
  uploading: "Camouflage en PNG et envoi des segments sur TikTok",
  finalizing: "Association des images TikTok et liens de lecture",
  retrying: "Erreur TikTok temporaire : nouvel essai en cours",
  done: "Conversion terminée, vidéo prête à lire",
  error: "La conversion n'a pas abouti",
  recovered: "Fichiers locaux absents : segments retrouvés dans la bibliothèque TikTok",
};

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
  if (!["done", "error", "recovered"].includes(copy.status) && !distributed) {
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
        "Envoi sur Dropbox interrompu par le redémarrage du serveur. La sauvegarde automatique réessaiera ; tu peux aussi cliquer sur « Envoyer sur Dropbox ».",
      failedAt: fallbackTime || Date.now(),
    };
  }
  return copy;
}

function fileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export function getJob(id) {
  if (!UUID_RE.test(id)) return null;
  if (jobs.has(id)) return jobs.get(id);

  const metaPath = path.join(config.outputsDir, id, "job.json");
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (raw?.id === id) {
      const job = normalizeStoredJob(raw, fileMtimeMs(metaPath));
      jobs.set(id, job);
      return job;
    }
  } catch {
    // Travail inconnu ou incomplet
  }
  return null;
}

export function updateJob(id, patch) {
  const job = jobs.get(id);
  if (job) Object.assign(job, patch);
  return job;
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
    await fsp.writeFile(tmp, JSON.stringify(job, null, 2), { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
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
    try {
      const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!raw || raw.id !== entry.name) continue;
      found.set(entry.name, normalizeStoredJob(raw, fileMtimeMs(metaPath)));
    } catch {
      // job.json absent ou illisible : on ignore ce dossier.
    }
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
  const segmentsTotal = job.segmentsTotal || (job.segments?.length || 0);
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

  let percent = null;
  let etaSeconds = null;
  let speed = null;
  let segmentsEstimated = null;

  if (stage === "downloading") {
    percent = downloadPercent;
    const downloadStartedAt = Number(job.downloadStartedAt) || Number(job.createdAt) || null;
    if (downloadStartedAt && downloadReceived != null) {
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
  const waitingWorker =
    progress.stage === "queued" && job.queue === "distributed" && job.sourceReady !== false;
  const stageLabel =
    progress.stage === "retrying" && retry?.label
      ? retry.label
      : waitingWorker
        ? "En attente d'un worker"
        : STAGE_LABELS[progress.stage] || progress.stage;
  const stageHint =
    progress.stage === "retrying" && retry
      ? `TikTok a renvoyé une erreur temporaire. Nouvel essai ${retry.attempt}/${retry.maxAttempts} dans ${Math.round((retry.delayMs || 0) / 1000)} s.`
      : waitingWorker
        ? "La vidéo est en file : un worker FFmpeg disponible va la prendre en charge"
        : STAGE_HINTS[progress.stage] || "";
  return {
    id: job.id,
    name: job.name || `Vidéo ${String(job.id).slice(0, 8)}`,
    origin: job.origin || "local",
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
    error: job.error || null,
    playerUrl: job.status === "done" ? job.playerUrl || `/player.html?job=${job.id}` : null,
    createdAt: job.createdAt || null,
    finishedAt: job.finishedAt || null,
    incomplete: (job.origin || "local") === "library" ? true : !job.name || job.duration == null,
  };
}
