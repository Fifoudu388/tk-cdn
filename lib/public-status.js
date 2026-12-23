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
  downloading: "Téléchargement de la vidéo",
  converting: "Conversion de la vidéo",
  uploading_segments: "Envoi des segments",
  finalizing: "Finalisation",
  preparing: "Préparation",
  done: "Prêt",
  error: "Échec",
};

function isReadyJob(job) {
  return (
    job?.status === "done" &&
    Array.isArray(job.segments) &&
    job.segments.length > 0
  );
}

function isRelayUploading(job) {
  return (
    job?.status === "queued" &&
    job.sourceMode === "relay" &&
    job.uploadComplete === false
  );
}

function publicStageForJob(job, progress) {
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
    const startedAt = Number(job.createdAt) || null;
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
  return {
    ok: true,
    status,
    stage,
    stageLabel: STAGE_LABELS[stage] || STAGE_LABELS.preparing,
    percent,
    etaSeconds,
    ready: false,
    message: null,
  };
}
