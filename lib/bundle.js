// Regroupement des segments HLS chiffrés dans de gros fichiers BMP hébergés
// sur le stockage ad-site de TikTok : la playlist finale utilise
// #EXT-X-BYTERANGE pour lire chaque segment dans son fichier, comme Vodix.
//
// TikTok recompresse les PNG et les JPEG envoyés sur l'ad-site (format
// `jpeg2jpeg`) : un JPEG même valide perd ses commentaires et ses octets
// d'origine. Les BMP 24 bits sont servis intacts (`bmp2bmp`) tant qu'ils sont
// dans le cache CDN ; depuis le 31/12/2026, une requête qui atteint l'origine
// les convertit en JPEG (`bmp2jpeg`). L'upload réchauffe donc immédiatement le
// cache CDN (voir lib/tiktok.js) pour garder le BMP d'origine. Vodix range les
// segments dans la zone pixels d'un vrai BMP 3128×3124 (29 315 616 octets de
// pixels, 29 315 670 octets au total) :
//
//   - en-tête BMP 24 bits valide de 54 octets (`BM`, taille du fichier,
//     offset données 54, DIB 40 octets, largeur 3128, hauteur adaptée,
//     1 plan, 24 bits/pixel, compression 0, résolution 3780 px/m comme le BMP
//     Vodix actuel) ;
//   - à partir de l'offset 54 : les segments TS chiffrés concaténés, sans
//     séparateur ni en-tête intermédiaire ;
//   - le reste de la zone pixels est complété par du bourrage à zéro jusqu'à
//     remplir exactement toute la zone pixels.
//
// Chaque segment garde son `bundle/offset/length` en offsets absolus dans le
// fichier : aucun retrait de bloc n'est nécessaire à la lecture, hls.js lit
// directement la plage Range sur l'URL TikTok signée.
//
// Module sans dépendance au serveur ni à FFmpeg : utilisé par le worker
// externe, le pipeline local et les tests.

export const SEGMENT_FILE_RE = /^seg_\d{5}\.ts$/;
export const BUNDLE_ID_RE = /^bundle_\d{5}$/;

export const BUNDLE_BMP_HEADER_BYTES = 54;
export const BUNDLE_BMP_DATA_OFFSET = 54;
export const BUNDLE_BMP_WIDTH = 3128;
// Résolution du BMP Vodix actuel : 96 DPI (3780 pixels par mètre).
export const BUNDLE_BMP_PIXELS_PER_METER = 3780;
// 3128 × 3 = 9384 octets par ligne, déjà multiple de 4 (pas de bourrage de
// ligne BMP supplémentaire).
export const BUNDLE_BMP_ROW_BYTES = BUNDLE_BMP_WIDTH * 3;
export const BUNDLE_BMP_MAX_HEIGHT = 3124;
export const BUNDLE_BMP_MAX_PIXEL_BYTES = BUNDLE_BMP_ROW_BYTES * BUNDLE_BMP_MAX_HEIGHT; // 29 315 616
export const BUNDLE_BMP_MAX_FILE_BYTES = BUNDLE_BMP_HEADER_BYTES + BUNDLE_BMP_MAX_PIXEL_BYTES; // 29 315 670

// Dimensions du BMP pour une limite de taille de fichier (par défaut le BMP
// Vodix exact 3128×3124, 29 315 670 octets). Une limite plus petite réduit la
// hauteur pour rester sous la limite de l'API.
export function bundleBmpLayout(maxBytes = 30 * 1024 * 1024) {
  const requested = Number(maxBytes);
  const budget =
    Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), BUNDLE_BMP_MAX_FILE_BYTES)
      : BUNDLE_BMP_MAX_FILE_BYTES;
  const rows = Math.floor((budget - BUNDLE_BMP_HEADER_BYTES) / BUNDLE_BMP_ROW_BYTES);
  const height = Math.max(1, Math.min(BUNDLE_BMP_MAX_HEIGHT, rows));
  const pixelBytes = BUNDLE_BMP_ROW_BYTES * height;
  return {
    width: BUNDLE_BMP_WIDTH,
    height,
    rowBytes: BUNDLE_BMP_ROW_BYTES,
    dataOffset: BUNDLE_BMP_DATA_OFFSET,
    pixelBytes,
    fileBytes: BUNDLE_BMP_HEADER_BYTES + pixelBytes,
  };
}

// Hauteur BMP correspondant à une taille de fichier complète valide, ou null.
export function bundleBmpHeightForFileSize(fileBytes) {
  const bytes = Number(fileBytes);
  if (!Number.isSafeInteger(bytes) || bytes <= BUNDLE_BMP_HEADER_BYTES) return null;
  const pixelBytes = bytes - BUNDLE_BMP_HEADER_BYTES;
  if (pixelBytes % BUNDLE_BMP_ROW_BYTES !== 0) return null;
  const height = pixelBytes / BUNDLE_BMP_ROW_BYTES;
  return height >= 1 && height <= BUNDLE_BMP_MAX_HEIGHT ? height : null;
}

// En-tête BMP 24 bits valide (BITMAPINFOHEADER de 40 octets, offset données
// 54). L'image est complétée par du bourrage jusqu'à la taille déclarée.
export function bundleBmpHeader(layout = bundleBmpLayout()) {
  const { width, height, pixelBytes, fileBytes, dataOffset } = layout;
  const header = Buffer.alloc(BUNDLE_BMP_HEADER_BYTES);
  header.write("BM", 0, "ascii");
  header.writeUInt32LE(fileBytes, 2);
  header.writeUInt32LE(0, 6);
  header.writeUInt32LE(dataOffset, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(0, 30);
  header.writeUInt32LE(pixelBytes, 34);
  header.writeInt32LE(BUNDLE_BMP_PIXELS_PER_METER, 38);
  header.writeInt32LE(BUNDLE_BMP_PIXELS_PER_METER, 42);
  header.writeUInt32LE(0, 46);
  header.writeUInt32LE(0, 50);
  return header;
}

export function bundleBmpHeaderLength() {
  return BUNDLE_BMP_HEADER_BYTES;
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
// et rend un bundle BMP quand la taille ou le nombre de segments est atteint.
// Les offsets/lengths rendus sont les plages #EXT-X-BYTERANGE dans le BMP
// (offsets absolus à partir du début du fichier).
export class SegmentBundler {
  constructor({ jobId, maxBytes = 30 * 1024 * 1024, maxSegments = 8, startIndex = 0 } = {}) {
    if (!jobId) throw new Error("Identifiant du contenu manquant pour le regroupement.");
    this.jobId = String(jobId);
    this.maxBytes = Math.max(1, Math.floor(Number(maxBytes) || 30 * 1024 * 1024));
    this.maxSegments = Math.max(1, Math.floor(Number(maxSegments) || 8));
    this.index = Math.max(0, Math.floor(Number(startIndex) || 0));
    this.layout = bundleBmpLayout(this.maxBytes);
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

  get capacityBytes() {
    return this.layout.pixelBytes;
  }

  // Taille du fichier BMP complet (en-tête + zone pixels bourrée) si on
  // ajoutait ce segment : constante pour un bundler, seule la place pixels
  // limitée par capacityBytes décide du débordement.
  projectedFileBytes(nextBytes) {
    const size = Math.max(0, Math.floor(Number(nextBytes) || 0));
    return this.bytes + size <= this.layout.pixelBytes
      ? this.layout.fileBytes
      : this.layout.fileBytes + (this.bytes + size - this.layout.pixelBytes);
  }

  // Vrai si le segment suivant ne tiendrait pas dans le BMP en cours (zone
  // pixels ou nombre de segments) : il faut d'abord l'envoyer.
  wouldOverflow(nextBytes) {
    const size = Math.max(0, Math.floor(Number(nextBytes) || 0));
    return (
      this.segments.length > 0 &&
      (this.segments.length >= this.maxSegments || this.bytes + size > this.layout.pixelBytes)
    );
  }

  push(segment, buffer) {
    if (!SEGMENT_FILE_RE.test(String(segment || ""))) {
      throw new Error(`Nom de segment invalide pour le regroupement : ${segment}`);
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error(`Segment vide impossible à regrouper : ${segment}`);
    }
    if (this.bytes + buffer.length > this.layout.pixelBytes) {
      throw new Error(
        `Segment trop grand pour le BMP du bundle : ${buffer.length} octets, place restante ${Math.max(0, this.layout.pixelBytes - this.bytes)}.`
      );
    }
    const offset = BUNDLE_BMP_DATA_OFFSET + this.bytes;
    this.parts.push(buffer);
    this.bytes += buffer.length;
    this.segments.push({ segment: String(segment), offset, length: buffer.length });
  }

  shouldFlush() {
    return (
      this.segments.length >= this.maxSegments ||
      this.bytes >= this.layout.pixelBytes
    );
  }

  take() {
    if (this.segments.length === 0) return null;
    const id = `bundle_${String(this.index++).padStart(5, "0")}`;
    const buffer = Buffer.alloc(this.layout.fileBytes);
    bundleBmpHeader(this.layout).copy(buffer, 0);
    let position = BUNDLE_BMP_DATA_OFFSET;
    for (const part of this.parts) {
      part.copy(buffer, position);
      position += part.length;
    }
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
