// Contrôle de l'espace disque avant et pendant une conversion.
// L'estimation se base sur la taille de la vidéo d'origine, avec une marge.
import fsp from "node:fs/promises";
import { config } from "./config.js";

const MO = 1024 * 1024;

// Les segments HLS (H.264 CRF 21 + AAC 128k) pèsent en général moins que la
// vidéo d'origine ; on prévoit 15 % de plus, puis une marge de sécurité.
export const ESTIMATE_FACTOR = 1.15;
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

// Partie « segments » de l'estimation, sans la marge fixe.
export function estimateVideoBytes(inputBytes) {
  const size = Number.isFinite(inputBytes) && inputBytes > 0 ? inputBytes : 0;
  return Math.ceil(size * ESTIMATE_FACTOR);
}

// Espace total à prévoir : segments estimés + marge (20 %, au moins 64 Mo).
export function estimateRequiredBytes(inputBytes) {
  const video = estimateVideoBytes(inputBytes);
  const margin = Math.max(MARGIN_MIN_BYTES, Math.ceil(video * MARGIN_RATIO));
  return video + margin;
}

export async function getFreeBytes(dir = config.outputsDir) {
  try {
    const stats = await fsp.statfs(dir);
    const blockSize = Number(stats.bsize ?? stats.frsize ?? 4096);
    const available = Number(stats.bavail ?? stats.bfree ?? 0);
    const free = blockSize * available;
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

export function formatDiskSpaceError({ freeBytes, neededBytes, phase = "before" }) {
  const free = formatMo(freeBytes ?? 0, { round: "floor" });
  const needed = formatMo(neededBytes ?? 0, { round: "ceil" });
  if (phase === "during") {
    return `Espace disque insuffisant pendant la conversion : ${free} libres, ${needed} nécessaires. La conversion a été arrêtée. Libère de l'espace sur le serveur puis reprends le contenu.`;
  }
  return `Espace disque insuffisant : ${free} libres, ${needed} nécessaires pour cette vidéo. Libère de l'espace sur le serveur puis réessaie.`;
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

// Refuse la conversion si l'espace libre ne couvre pas le besoin estimé.
// Renvoie les valeurs mesurées, ou lève DiskSpaceError avec un message clair.
export async function checkDiskSpace(inputBytes, { dir = config.outputsDir, phase = "before" } = {}) {
  const neededBytes = estimateRequiredBytes(inputBytes);
  const freeBytes = await getFreeBytes(dir);
  if (freeBytes != null && freeBytes < neededBytes) {
    const message = formatDiskSpaceError({ freeBytes, neededBytes, phase });
    throw new DiskSpaceError(message, { freeBytes, neededBytes, phase });
  }
  return { freeBytes, neededBytes };
}
