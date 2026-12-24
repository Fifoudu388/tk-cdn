// Contrôle de l'espace disque pour le pipeline en flux : la vidéo source n'est
// pas stockée, seuls un ou deux segments de travail et une marge sont nécessaires.
import fsp from "node:fs/promises";
import { config } from "./config.js";

const MO = 1024 * 1024;

// Taille estimée d'un segment HLS (6 s, H.264 CRF 21 + AAC). La surveillance
// pendant la conversion tient aussi compte de la taille réelle des segments.
export const SEGMENT_ESTIMATE_BYTES = 32 * MO;
export const MAX_LOCAL_SEGMENTS = 2;
export const MARGIN_MIN_BYTES = 64 * MO;
export const MARGIN_RATIO = 0.2;

// Espace libre minimal à ne jamais entamer pendant une conversion : il garde
// les fichiers des vidéos déjà prêtes lisibles.
export const RUNTIME_RESERVE_BYTES = 32 * MO;

export function formatMo(bytes, { round = "round" } = {}) {
  const value = Number(bytes) / MO;
  if (!Number.isFinite(value) || value < 1) return "< 1 Mo";
  const rounded =
    round === "floor" ? Math.floor(value) : round === "ceil" ? Math.ceil(value) : Math.round(value);
  return `${rounded} Mo`;
}

// Espace de travail : segments locaux (un ou deux) + marge (20 %, au moins 64 Mo).
export function estimateRequiredBytes({
  segmentBytes = SEGMENT_ESTIMATE_BYTES,
  localSegments = MAX_LOCAL_SEGMENTS,
} = {}) {
  const segment =
    Number.isFinite(segmentBytes) && segmentBytes > 0 ? segmentBytes : SEGMENT_ESTIMATE_BYTES;
  const count =
    Number.isFinite(localSegments) && localSegments > 0 ? localSegments : MAX_LOCAL_SEGMENTS;
  const working = Math.ceil(segment * count);
  const margin = Math.max(MARGIN_MIN_BYTES, Math.ceil(working * MARGIN_RATIO));
  return working + margin;
}

// Espace à garder libre pendant FFmpeg (segments en cours + réserve). Le
// nombre de segments en attente peut être relevé côté worker (WORKER_LOCAL_SEGMENTS).
export function runtimeNeededBytes(
  observedSegmentBytes = 0,
  localSegments = MAX_LOCAL_SEGMENTS
) {
  const observed = Number.isFinite(observedSegmentBytes) ? observedSegmentBytes : 0;
  const count =
    Number.isFinite(localSegments) && localSegments > 0 ? localSegments : MAX_LOCAL_SEGMENTS;
  const segment = Math.max(SEGMENT_ESTIMATE_BYTES, observed);
  return Math.ceil(segment * count) + RUNTIME_RESERVE_BYTES;
}

// Repli pour un MP4 dont l'index (moov) est à la fin : le fichier complet est
// stocké temporairement, en plus de l'espace de travail des segments.
export function estimateSpoolBytes(fileBytes, options = {}) {
  const size = Number.isFinite(fileBytes) && fileBytes > 0 ? Math.ceil(fileBytes) : 0;
  return size + estimateRequiredBytes(options);
}

export async function getFreeBytes(dir = config.outputsDir) {
  const info = await getDiskInfo(dir);
  return info ? info.freeBytes : null;
}

// Espace total et espace libre du disque qui contient `dir` (octets), ou null
// si le système ne fournit pas l'information.
export async function getDiskInfo(dir = config.outputsDir) {
  try {
    const stats = await fsp.statfs(dir);
    const blockSize = Number(stats.bsize ?? stats.frsize ?? 4096);
    const blocks = Number(stats.blocks ?? 0);
    const available = Number(stats.bavail ?? stats.bfree ?? 0);
    const free = blockSize * available;
    const total = blockSize * blocks;
    if (!Number.isFinite(free) || free < 0) return null;
    return {
      freeBytes: free,
      totalBytes: Number.isFinite(total) && total > 0 ? total : free,
    };
  } catch {
    return null;
  }
}

export function formatDiskSpaceError({
  freeBytes,
  neededBytes,
  phase = "before",
  spool = false,
}) {
  const free = formatMo(freeBytes ?? 0, { round: "floor" });
  const needed = formatMo(neededBytes ?? 0, { round: "ceil" });
  if (spool) {
    return `Vidéo MP4 avec index à la fin : elle doit être stockée temporairement pour être lue, mais l'espace disque est insuffisant (${free} libres, ${needed} nécessaires). Réexporte-la avec l'option « Fast Start » (index au début), puis renvoie-la.`;
  }
  if (phase === "during") {
    return `Espace disque insuffisant pendant la conversion : ${free} libres, ${needed} nécessaires pour les segments en cours. La conversion a été arrêtée. Libère de l'espace sur le serveur puis reprends le contenu.`;
  }
  return `Espace disque insuffisant : ${free} libres, ${needed} nécessaires pour le travail en cours (segments et marge). Libère de l'espace sur le serveur puis réessaie.`;
}

export class DiskSpaceError extends Error {
  constructor(message, { freeBytes = null, neededBytes = null, phase = "before" } = {}) {
    super(message);
    this.name = "DiskSpaceError";
    this.code = "DISK_FULL";
    this.userMessage = message;
    this.statusCode = 507;
    this.freeBytes = freeBytes;
    this.neededBytes = neededBytes;
    this.phase = phase;
  }
}

// Refuse le traitement si l'espace libre ne couvre pas l'espace de travail
// (un ou deux segments + marge). Renvoie les valeurs mesurées ou lève une
// DiskSpaceError avec un message clair.
export async function checkDiskSpace({
  dir = config.outputsDir,
  phase = "before",
  segmentBytes,
  localSegments,
} = {}) {
  const neededBytes = estimateRequiredBytes({ segmentBytes, localSegments });
  const freeBytes = await getFreeBytes(dir);
  if (freeBytes != null && freeBytes < neededBytes) {
    const message = formatDiskSpaceError({ freeBytes, neededBytes, phase });
    throw new DiskSpaceError(message, { freeBytes, neededBytes, phase });
  }
  return { freeBytes, neededBytes };
}

// Vérifie qu'il y a la place de stocker temporairement un MP4 à index final
// (fichier complet + espace de travail des segments).
export async function checkSpoolDiskSpace(
  fileBytes,
  { dir = config.outputsDir, phase = "before", localSegments } = {}
) {
  const neededBytes = estimateSpoolBytes(
    fileBytes,
    Number.isFinite(localSegments) && localSegments > 0 ? { localSegments } : {}
  );
  const freeBytes = await getFreeBytes(dir);
  if (freeBytes != null && freeBytes < neededBytes) {
    const message = formatDiskSpaceError({ freeBytes, neededBytes, phase, spool: true });
    throw new DiskSpaceError(message, { freeBytes, neededBytes, phase });
  }
  return { freeBytes, neededBytes };
}
