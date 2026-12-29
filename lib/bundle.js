// Regroupement des segments HLS chiffrés dans de gros fichiers .image hébergés
// sur le stockage ad-site de TikTok : la playlist finale utilise
// #EXT-X-BYTERANGE pour lire chaque segment dans son fichier, comme le fait le
// lecteur de movix.cash (une poignée de fichiers par film au lieu d'une image
// par segment, et des liens signés pour environ un an).
//
// Module sans dépendance au serveur ni à FFmpeg : utilisé par le worker
// externe, le pipeline local et les tests.
export const SEGMENT_FILE_RE = /^seg_\d{5}\.ts$/;
export const BUNDLE_ID_RE = /^bundle_\d{5}$/;

// Nom interne (jamais une URL) écrit dans la playlist stockée : la vraie URL
// signée du bundle est ajoutée à la volée par rewritePlaylist à la lecture.
export function bundleFileName(jobId, bundleId) {
  return `${jobId}-${bundleId}.image`;
}

export function isBundleNameForJob(jobId, line) {
  const id = String(jobId || "");
  if (!id) return null;
  const prefix = `${id}-`;
  if (!String(line || "").startsWith(prefix) || !String(line).endsWith(".image")) return null;
  const bundleId = String(line).slice(prefix.length, -".image".length);
  return BUNDLE_ID_RE.test(bundleId) ? bundleId : null;
}

// Accumulateur de segments : ajoute les octets bruts (TS déjà chiffrés AES-128)
// et rend un bundle quand la taille ou le nombre de segments est atteint.
// Les offsets sont contigus dans le fichier : le premier segment commence à 0.
export class SegmentBundler {
  constructor({ jobId, maxBytes = 30 * 1024 * 1024, maxSegments = 8, startIndex = 0 } = {}) {
    if (!jobId) throw new Error("Identifiant du contenu manquant pour le regroupement.");
    this.jobId = String(jobId);
    this.maxBytes = Math.max(1, Math.floor(Number(maxBytes) || 30 * 1024 * 1024));
    this.maxSegments = Math.max(1, Math.floor(Number(maxSegments) || 8));
    this.index = Math.max(0, Math.floor(Number(startIndex) || 0));
    this.reset();
  }

  reset() {
    this.parts = [];
    this.segments = [];
    this.bytes = 0;
  }

  get count() {
    return this.segments.length;
  }

  get currentBytes() {
    return this.bytes;
  }

  // Vrai si le segment suivant ne tiendrait pas dans le bundle en cours (taille
  // ou nombre de segments) : il faut d'abord envoyer le bundle courant.
  wouldOverflow(nextBytes) {
    const size = Math.max(0, Number(nextBytes) || 0);
    return (
      this.segments.length > 0 &&
      (this.bytes + size > this.maxBytes || this.segments.length >= this.maxSegments)
    );
  }

  push(segment, buffer) {
    if (!SEGMENT_FILE_RE.test(String(segment || ""))) {
      throw new Error(`Nom de segment invalide pour le regroupement : ${segment}`);
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error(`Segment vide impossible à regrouper : ${segment}`);
    }
    const offset = this.bytes;
    this.parts.push(buffer);
    this.bytes += buffer.length;
    this.segments.push({ segment: String(segment), offset, length: buffer.length });
  }

  shouldFlush() {
    return this.segments.length >= this.maxSegments || this.bytes >= this.maxBytes;
  }

  take() {
    if (this.segments.length === 0) return null;
    const id = `bundle_${String(this.index++).padStart(5, "0")}`;
    const bundle = {
      id,
      name: bundleFileName(this.jobId, id),
      bytes: this.bytes,
      buffer: Buffer.concat(this.parts, this.bytes),
      segments: this.segments.map((entry) => ({ ...entry })),
    };
    this.reset();
    return bundle;
  }
}

// Transforme la playlist produite par FFmpeg (noms seg_XXXXX.ts) en playlist
// BYTERANGE : chaque EXTINF est suivi de #EXT-X-BYTERANGE:longueur@offset puis
// du nom interne du bundle. La clé et les autres balises sont conservées.
// Les segments d'initialisation fMP4 (#EXT-X-MAP) ne sont pas utiles en
// MPEG-TS (chaque segment TS est autonome) : une éventuelle ligne MAP est
// retirée.
export function buildBundlePlaylist(playlistText, { jobId, segments } = {}) {
  if (!jobId) throw new Error("Identifiant du contenu manquant pour la playlist.");
  const bySegment = new Map();
  for (const entry of Array.isArray(segments) ? segments : []) {
    if (entry && typeof entry.segment === "string") bySegment.set(entry.segment, entry);
  }
  const raw = String(playlistText || "").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const out = [];
  let hasVersion = false;
  for (const line of lines) {
    if (/^#EXT-X-VERSION:/.test(line)) {
      if (!hasVersion) out.push("#EXT-X-VERSION:7");
      hasVersion = true;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) continue;
    if (!line || line.startsWith("#")) {
      out.push(line);
      continue;
    }
    const info = bySegment.get(line);
    if (!info) throw new Error(`Segment absent du regroupement : ${line}`);
    if (
      typeof info.bundle !== "string" ||
      !BUNDLE_ID_RE.test(info.bundle) ||
      !Number.isInteger(info.offset) ||
      info.offset < 0 ||
      !Number.isInteger(info.length) ||
      info.length <= 0
    ) {
      throw new Error(`Position du segment inconnue dans son bundle : ${line}`);
    }
    out.push(`#EXT-X-BYTERANGE:${info.length}@${info.offset}`);
    out.push(bundleFileName(jobId, info.bundle));
  }
  if (!hasVersion) {
    const header = out.findIndex((line) => line === "#EXTM3U");
    out.splice(header >= 0 ? header + 1 : 0, 0, "#EXT-X-VERSION:7");
  }
  return `${out.join("\n")}\n`;
}

// Ajoute un bundle déjà envoyé à un job (pipeline local / worker intégré) :
// garde les bundles et crée une entrée de segment par segment du fichier.
export function applyBundleToJob(job, bundleRecord) {
  const bundles = Array.isArray(job?.bundles) ? [...job.bundles] : [];
  bundles.push({ ...bundleRecord, segments: (bundleRecord.segments || []).map((s) => ({ ...s })) });
  const list = Array.isArray(job?.segments) ? [...job.segments] : [];
  const existing = new Set(list.map((entry) => entry?.segment));
  for (const entry of bundleRecord.segments || []) {
    if (existing.has(entry.segment)) continue;
    existing.add(entry.segment);
    list.push({
      segment: entry.segment,
      name: `${job.id}-${String(entry.segment).replace(/\.ts$/, "")}`,
      storage: "adsite",
      bundle: bundleRecord.id,
      offset: entry.offset,
      length: entry.length,
    });
  }
  return {
    bundles,
    segments: list,
    segmentsUploaded: list.length,
    storage: "adsite",
  };
}
