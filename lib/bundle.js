// Regroupement des segments HLS chiffrés dans de gros fichiers .image hébergés
// sur le stockage ad-site de TikTok : la playlist finale utilise
// #EXT-X-BYTERANGE pour lire chaque segment dans son fichier, comme Vodix.
//
// TikTok réencode les PNG envoyés en JPEG : un PNG (même valide) perd son
// bloc privé `tkTs`. Vodix stocke donc les segments dans des commentaires JPEG
// (`FF FE`) placés avant l'EOI d'une vraie image JPEG : TikTok conserve alors
// le fichier JPEG tel quel, commentaires compris.
//
// Format (identique à Vodix / HostVideos `api/internal/tiktok`) :
//   - un segment est découpé en tranches de CHUNK = 65 236 octets (188 × 347) ;
//   - chaque tranche est précédée d'un bloc de BLOCK = 188 octets :
//     `FF FE` (marqueur COM), longueur sur 2 octets (tranche + 186), puis 184
//     octets à zéro. La tranche suit immédiatement dans le commentaire ;
//   - la plage #EXT-X-BYTERANGE d'un segment commence APRÈS son premier bloc
//     (donc sur la première tranche) et contient les blocs suivants : un
//     lecteur doit retirer ces blocs (public/js/jpeg-blocks.js, service worker).
//   - tous les commentaires sont placés avant l'EOI final `FF D9`.
//
// Module sans dépendance au serveur ni à FFmpeg : utilisé par le worker
// externe, le pipeline local et les tests.

export const SEGMENT_FILE_RE = /^seg_\d{5}\.ts$/;
export const BUNDLE_ID_RE = /^bundle_\d{5}$/;

export const BUNDLE_BLOCK_BYTES = 188;
export const BUNDLE_CHUNK_BYTES = 188 * 347; // 65 236 octets
export const BUNDLE_EOI_BYTES = 2;
export const BUNDLE_JPEG_WIDTH = 640;
export const BUNDLE_JPEG_HEIGHT = 640;

// Vraie image JPEG 640×640 (fond uni, qualité 8) : elle rend le fichier valide
// pour un décodeur d'image et sert d'enveloppe aux commentaires. On retire
// l'EOI final pour pouvoir insérer les commentaires avant lui.
const BUNDLE_JPEG_BASE = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYxLjMuMTAwAP/bAEMACBAQExATFhYWFhYWGhgaGxsbGhoaGhsbGx0dHSIiIh0dHRsbHR0gICIiJSYlIyMiIyYmKCgoMDAuLjg4OkVFU//EAEsAAQEAAAAAAAAAAAAAAAAAAAAHAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgCgAKAAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/Z", "base64");
const BUNDLE_JPEG_BODY = BUNDLE_JPEG_BASE.subarray(0, BUNDLE_JPEG_BASE.length - BUNDLE_EOI_BYTES);

export function bundleJpegHeaderLength() {
  return BUNDLE_JPEG_BODY.length;
}

export function bundleJpegHeader() {
  return BUNDLE_JPEG_BODY;
}

// Taille d'un segment une fois les blocs retirés, pour une plage de `range`
// octets (formule Vodix : premiere tranche sans bloc, puis BLOCK + CHUNK).
export function bundlePayloadLengthForRange(rangeLength) {
  const range = Math.max(0, Math.floor(Number(rangeLength) || 0));
  if (range === 0) return 0;
  return range - BUNDLE_BLOCK_BYTES * Math.floor((range - 1) / (BUNDLE_CHUNK_BYTES + BUNDLE_BLOCK_BYTES));
}

// Taille de la plage HLS (blocs internes compris) pour une charge utile TS.
export function bundleRangeLength(payloadLength) {
  const size = Math.max(0, Math.floor(Number(payloadLength) || 0));
  if (size === 0) return 0;
  const chunks = Math.ceil(size / BUNDLE_CHUNK_BYTES);
  return size + (chunks - 1) * BUNDLE_BLOCK_BYTES;
}

// Taille d'un segment encodé dans l'image : un bloc devant chaque tranche.
export function bundleEncodedLength(payloadLength) {
  const size = Math.max(0, Math.floor(Number(payloadLength) || 0));
  if (size === 0) return 0;
  return size + Math.ceil(size / BUNDLE_CHUNK_BYTES) * BUNDLE_BLOCK_BYTES;
}

// Bloc COM de 188 octets : marqueur FF FE, longueur (tranche + 186), zéros.
export function bundleBlock(chunkLength) {
  const block = Buffer.alloc(BUNDLE_BLOCK_BYTES);
  block[0] = 0xff;
  block[1] = 0xfe;
  block.writeUInt16BE(chunkLength + BUNDLE_BLOCK_BYTES - 2, 2);
  return block;
}

// Encode la charge utile d'un segment en suite de commentaires JPEG valides
// (bloc + tranche). Renvoie les octets et le nombre de tranches.
export function encodeSegmentBlocks(payload) {
  if (!Buffer.isBuffer(payload) || payload.length === 0) {
    throw new Error("Contenu TS vide impossible à placer dans l'image du bundle.");
  }
  const parts = [];
  let chunkCount = 0;
  for (let offset = 0; offset < payload.length; offset += BUNDLE_CHUNK_BYTES) {
    const chunk = payload.subarray(offset, Math.min(payload.length, offset + BUNDLE_CHUNK_BYTES));
    parts.push(bundleBlock(chunk.length), chunk);
    chunkCount++;
  }
  return { buffer: Buffer.concat(parts), chunkCount };
}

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
// Les offsets/lengths rendus sont les plages #EXT-X-BYTERANGE dans l'image
// JPEG (offset = première tranche après le bloc d'en-tête, length = tranches +
// blocs internes).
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
    this.encodedBytes = 0;
  }

  get count() {
    return this.segments.length;
  }

  get currentBytes() {
    return this.bytes;
  }

  // Taille totale qu'aurait l'image JPEG si on ajoutait ce segment.
  projectedFileBytes(nextBytes) {
    const size = Math.max(0, Math.floor(Number(nextBytes) || 0));
    return (
      BUNDLE_JPEG_BODY.length +
      this.encodedBytes +
      bundleEncodedLength(size) +
      BUNDLE_EOI_BYTES
    );
  }

  // Vrai si le segment suivant ne tiendrait pas dans l'image en cours (taille
  // réelle du fichier JPEG ou nombre de segments) : il faut d'abord l'envoyer.
  wouldOverflow(nextBytes) {
    const size = Math.max(0, Math.floor(Number(nextBytes) || 0));
    return (
      this.segments.length > 0 &&
      (this.segments.length >= this.maxSegments || this.projectedFileBytes(size) > this.maxBytes)
    );
  }

  push(segment, buffer) {
    if (!SEGMENT_FILE_RE.test(String(segment || ""))) {
      throw new Error(`Nom de segment invalide pour le regroupement : ${segment}`);
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error(`Segment vide impossible à regrouper : ${segment}`);
    }
    const encoded = encodeSegmentBlocks(buffer);
    const segmentStart = BUNDLE_JPEG_BODY.length + this.encodedBytes;
    const rangeOffset = segmentStart + BUNDLE_BLOCK_BYTES;
    const rangeLength = bundleRangeLength(buffer.length);
    this.parts.push(encoded.buffer);
    this.encodedBytes += encoded.buffer.length;
    this.bytes += buffer.length;
    this.segments.push({ segment: String(segment), offset: rangeOffset, length: rangeLength });
  }

  shouldFlush() {
    return (
      this.segments.length >= this.maxSegments ||
      BUNDLE_JPEG_BODY.length + this.encodedBytes + BUNDLE_EOI_BYTES >= this.maxBytes
    );
  }

  take() {
    if (this.segments.length === 0) return null;
    const id = `bundle_${String(this.index++).padStart(5, "0")}`;
    const buffer = Buffer.concat([
      BUNDLE_JPEG_BODY,
      ...this.parts,
      Buffer.from([0xff, 0xd9]),
    ]);
    const bundle = {
      id,
      name: bundleFileName(this.jobId, id),
      bytes: buffer.length,
      buffer,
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
