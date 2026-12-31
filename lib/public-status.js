// Vue publique et assainie de l'avancement d'un média (page /status.html et
// API /api/public/status/:jobId). Ce module ne renvoie JAMAIS le nom du fichier
// source, l'URL distante, un chemin, un jeton, un message d'erreur interne ou
// le nom du worker : uniquement un état, une étape lisible, un pourcentage et
// un temps estimé.
import { computeProgress } from "./jobs.js";

export const PUBLIC_ERROR_MESSAGE =
  "Le traitement de ce média a échoué. Contacte la personne qui t'a partagé ce lien pour renvoyer la vidéo.";

const STAGE_LABELS = {
  queued: "En file d'attente",
  uploading_source: "Envoi de la vidéo",
  downloading: "Téléchargement de la source",
  converting: "Conversion de la vidéo",
  uploading_segments: "Enregistrement du média",
  finalizing: "Finalisation",
  preparing: "Préparation",
  done: "Prêt",
  error: "Échec",
  cancelled: "Conversion annulée",
};

function isReadyJob(job) {
  return (
    job?.status === "done" &&
    Array.isArray(job.segments) &&
    job.segments.length > 0
  );
}

function isWaitingForWorker(job) {
  return job?.waitingForWorker === true && job?.status === "queued";
}

function isRelayUploading(job) {
  return (
    job?.status === "queued" &&
    job.sourceMode === "relay" &&
    job.uploadComplete === false &&
    job.waitingForWorker !== true
  );
}

function publicStageForJob(job, progress) {
  if (isWaitingForWorker(job)) return "queued";
  if (isRelayUploading(job)) return "uploading_source";
  const stage = progress.stage || job?.stage || job?.status;
  if (stage === "queued") return "queued";
  if (stage === "downloading") return "downloading";
  if (stage === "converting") return "converting";
  if (stage === "uploading" || stage === "retrying") return "uploading_segments";
  if (stage === "finalizing") return "finalizing";
  return "preparing";
}

// Pourcentage global indicatif : le barème de computeProgress (0-10
// préparation, 10-50 conversion, 50-95 envoi, 98 finalisation) est conservé,
// avec la progression propre à l'envoi relayé quand elle est connue.
function publicPercent(job, progress, stage, now) {
  if (isReadyJob(job)) return 100;
  if (job?.status === "error") {
    const last = Number.isFinite(progress.percent) ? progress.percent : 0;
    return Math.max(0, Math.min(99, Math.round(last)));
  }
  if (stage === "uploading_source") {
    const total = Number(job.size) || 0;
    const received = Number(job.relayReceived) || 0;
    if (total > 0 && received > 0) {
      return Math.max(0, Math.min(9, Math.floor((received / total) * 10)));
    }
    return 0;
  }
  if (stage === "queued") return 0;
  if (progress.stage === "retrying" && job?.status === "error") return 0;
  const value = Number.isFinite(progress.percent) ? progress.percent : 0;
  return Math.max(0, Math.min(99, Math.round(value)));
}

function publicEta(job, progress, status, stage, percent, now) {
  if (status === "ready") return 0;
  if (status === "error" || status === "queued") return null;
  if (stage === "uploading_source") {
    const total = Number(job.size) || 0;
    const received = Number(job.relayReceived) || 0;
    const startedAt = Number(job.uploadStartedAt) || Number(job.createdAt) || null;
    if (total > received && received > 0 && startedAt) {
      const elapsed = Math.max(0, (now - startedAt) / 1000);
      if (elapsed > 0.2) {
        return Math.max(0, Math.round(((total - received) / received) * elapsed));
      }
    }
    return null;
  }
  if (Number.isFinite(progress.etaSeconds)) {
    return Math.max(0, Math.round(progress.etaSeconds));
  }
  // Pendant une conversion en flux, le téléchargement de la source peut
  // encore être en cours : son temps restant donne une estimation utile.
  if (
    stage === "converting" &&
    Number.isFinite(progress.downloadEtaSeconds) &&
    Number.isFinite(progress.downloadPercent) &&
    progress.downloadPercent < 100
  ) {
    return Math.max(0, Math.round(progress.downloadEtaSeconds));
  }
  // Dernier recours : extrapoler le temps écoulé à partir du pourcentage
  // global, seulement après quelques secondes pour éviter les valeurs fausses.
  if (
    progress.active &&
    percent > 0 &&
    Number.isFinite(progress.elapsedSeconds) &&
    progress.elapsedSeconds >= 3
  ) {
    return Math.max(1, Math.round(progress.elapsedSeconds * ((100 - percent) / percent)));
  }
  return null;
}

// Retourne uniquement des champs publics et sûrs. `message` est toujours null
// sauf en cas d'échec, où il contient un texte générique (jamais job.error).
export const PUBLIC_STATUS_KEYS = [
  "ok",
  "status",
  "stage",
  "stageLabel",
  "percent",
  "etaSeconds",
  "ready",
  "message",
];

// Champs d'un élément de la liste publique : les huit champs assainis d'un
// média, plus les deux URL publiques qui permettent d'ouvrir le player ou le
// suivi de ce média (elles contiennent son jeton de partage stable).
export const PUBLIC_MEDIA_ITEM_KEYS = [
  ...PUBLIC_STATUS_KEYS,
  "publicPlayerUrl",
  "publicStatusUrl",
];

const STATUS_ORDER = { processing: 0, queued: 1, ready: 2, error: 3 };

// Liste publique assainie de tous les médias : les médias actifs d'abord,
// puis les plus récents. `resolveUrls(job)` doit renvoyer les deux URL
// publiques du média ; aucune autre donnée du job n'est recopiée.
export function buildPublicMediaList(
  jobs,
  { now = Date.now(), resolveUrls = null } = {}
) {
  const list = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && typeof job === "object" && job.id)
    .map((job, index) => {
      const status = buildPublicStatus(job, now);
      const urls = typeof resolveUrls === "function" ? resolveUrls(job) || {} : {};
      return {
        item: {
          ...status,
          publicPlayerUrl:
            typeof urls.publicPlayerUrl === "string" ? urls.publicPlayerUrl : null,
          publicStatusUrl:
            typeof urls.publicStatusUrl === "string" ? urls.publicStatusUrl : null,
        },
        createdAt: Number(job.createdAt) || 0,
        index,
      };
    });
  list.sort((a, b) => {
    const rankA = STATUS_ORDER[a.item.status] ?? 9;
    const rankB = STATUS_ORDER[b.item.status] ?? 9;
    if (rankA !== rankB) return rankA - rankB;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.index - b.index;
  });
  const media = list.map((entry) => entry.item);
  return {
    ok: true,
    updatedAt: now,
    count: media.length,
    media,
  };
}

export function buildPublicStatus(job, now = Date.now()) {
  const safeJob = job && typeof job === "object" ? job : {};
  const progress = computeProgress(safeJob, now);
  if (isReadyJob(safeJob)) {
    return {
      ok: true,
      status: "ready",
      stage: "done",
      stageLabel: STAGE_LABELS.done,
      percent: 100,
      etaSeconds: 0,
      ready: true,
      message: null,
    };
  }
  if (safeJob.status === "cancelled") {
    return {
      ok: true,
      status: "error",
      stage: "cancelled",
      stageLabel: STAGE_LABELS.cancelled,
      percent: 0,
      etaSeconds: null,
      ready: false,
      message: "La conversion de ce média a été annulée.",
    };
  }
  if (safeJob.status === "error" || safeJob.status === "done" || safeJob.status === "recovered") {
    const last = Number.isFinite(progress.percent) ? progress.percent : 0;
    return {
      ok: true,
      status: "error",
      stage: "error",
      stageLabel: STAGE_LABELS.error,
      percent: Math.max(0, Math.min(99, Math.round(last))),
      etaSeconds: null,
      ready: false,
      message: PUBLIC_ERROR_MESSAGE,
    };
  }
  const stage = publicStageForJob(safeJob, progress);
  const status = stage === "queued" ? "queued" : "processing";
  const percent = publicPercent(safeJob, progress, stage, now);
  const etaSeconds = publicEta(safeJob, progress, status, stage, percent, now);
  const stageLabel = isWaitingForWorker(safeJob)
    ? "En attente de traitement"
    : STAGE_LABELS[stage] || STAGE_LABELS.preparing;
  return {
    ok: true,
    status,
    stage,
    stageLabel,
    percent,
    etaSeconds,
    ready: false,
    message: null,
  };
}
