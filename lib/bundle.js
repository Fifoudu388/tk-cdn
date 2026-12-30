// Regroupement des segments HLS chiffrés dans de gros fichiers .image hébergés
// sur le stockage ad-site de TikTok : la playlist finale utilise
// #EXT-X-BYTERANGE pour lire chaque segment dans son fichier, comme le fait le
// lecteur de movix.cash (une poignée de fichiers par film au lieu d'une image
// par segment, et des liens signés pour environ un an).
//
// L'endpoint ad-site de TikTok n'accepte que de vraies images (un fichier
// d'octets TS bruts est refusé : HTTP 200, code 50002 « Le tableau est
// incomplet. »). Chaque bundle est donc un PNG valide (RGBA 8 bits, 640×640,
// pixels réels) dont le contenu TS est placé dans un bloc ancillaire privé
// `tkTs` (longueur + type + données + CRC) juste avant IEND. Les octets TS
// restent contigus et accessibles aux offsets #EXT-X-BYTERANGE, décalés de la
// taille de l'en-tête PNG (bundlePngDataOffset()). Le fichier envoyé est le
// PNG complet ; il est nommé `.png` dans le formulaire d'envoi TikTok.
//
// Module sans dépendance au serveur ni à FFmpeg : utilisé par le worker
// externe, le pipeline local et les tests.
import zlib from "node:zlib";

export const SEGMENT_FILE_RE = /^seg_\d{5}\.ts$/;
export const BUNDLE_ID_RE = /^bundle_\d{5}$/;

// En-tête PNG du bundle : image fixe 640×640 RVBA 8 bits opaque. Elle ne porte
// aucune charge utile (le TS est dans le bloc tkTs) : elle rend juste le
// fichier valide pour un décodeur d'image.
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const BUNDLE_PNG_WIDTH = 640;
export const BUNDLE_PNG_HEIGHT = 640;
export const BUNDLE_PNG_PAYLOAD_CHUNK = "tkTs";
// Octets après le contenu TS : CRC du bloc tkTs (4) + bloc IEND (12).
export const BUNDLE_PNG_TRAILER_BYTES = 16;

let crcTable = null;
function crc32Parts(parts) {
  if (typeof zlib.crc32 === "function") {
    let value = 0;
    for (const part of parts) value = zlib.crc32(part, value) >>> 0;
    return value >>> 0;
  }
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) c = crcTable[(c ^ part[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0, 0);
  return buffer;
}

function buildChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  return Buffer.concat([
    u32be(data.length),
    typeBuf,
    data,
    u32be(crc32Parts([typeBuf, data])),
  ]);
}

let pngBaseCache = null;
function bundlePngBase() {
  if (pngBaseCache) return pngBaseCache;
  const rowBytes = BUNDLE_PNG_WIDTH * 4;
  const raw = Buffer.alloc(BUNDLE_PNG_HEIGHT * (rowBytes + 1));
  for (let y = 0; y < BUNDLE_PNG_HEIGHT; y++) {
    const start = y * (rowBytes + 1);
    raw[start] = 0; // filtre 0 (aucun)
    for (let x = 0; x < rowBytes; x += 4) {
      const p = start + 1 + x;
      raw[p] = 32;
      raw[p + 1] = 32;
      raw[p + 2] = 32;
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(BUNDLE_PNG_WIDTH, 0);
  ihdr.writeUInt32BE(BUNDLE_PNG_HEIGHT, 4);
  ihdr[8] = 8; // 8 bits par canal
  ihdr[9] = 6; // RVBA
  pngBaseCache = Buffer.concat([
    PNG_SIGNATURE,
    buildChunk("IHDR", ihdr),
    buildChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  ]);
  return pngBaseCache;
}

// Offset du premier octet TS dans le PNG : après la signature, IHDR, IDAT et
// l'en-tête (longueur + type) du bloc tkTs. Les segments suivants sont
// contigus à partir de cet offset.
export function bundlePngDataOffset() {
  return bundlePngBase().length + 8;
}

// Construit le PNG du bundle : en-tête image + bloc tkTs (charge utile TS) +
// CRC + IEND. Le fichier entier est un PNG valide.
export function wrapBundlePng(payload) {
  if (!Buffer.isBuffer(payload) || payload.length === 0) {
    throw new Error("Contenu TS vide impossible à placer dans le PNG du bundle.");
  }
  const typeBuf = Buffer.from(BUNDLE_PNG_PAYLOAD_CHUNK, "ascii");
  return Buffer.concat([
    bundlePngBase(),
    u32be(payload.length),
    typeBuf,
    payload,
    u32be(crc32Parts([typeBuf, payload])),
    buildChunk("IEND", Buffer.alloc(0)),
  ]);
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
// Les offsets rendus sont absolus dans le PNG : le premier segment commence à
// bundlePngDataOffset(), les suivants sont contigus.
export class SegmentBundler {
  constructor({
    jobId,
    maxBytes = 30 * 1024 * 1024,
    maxSegments = 8,
    startIndex = 0,
    container = "png",
  } = {}) {
    if (!jobId) throw new Error("Identifiant du contenu manquant pour le regroupement.");
    this.jobId = String(jobId);
    this.maxBytes = Math.max(1, Math.floor(Number(maxBytes) || 30 * 1024 * 1024));
    this.maxSegments = Math.max(1, Math.floor(Number(maxSegments) || 8));
    this.index = Math.max(0, Math.floor(Number(startIndex) || 0));
    // "png" : ancien mode ad-site (image PNG valide, contenu dans tkTs).
    // "raw" : octets TS bruts concaténés, stockés tels quels sur Dropbox.
    this.container = container === "raw" ? "raw" : "png";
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
    const payload = Buffer.concat(this.parts, this.bytes);
    const dataOffset = this.container === "raw" ? 0 : bundlePngDataOffset();
    const buffer = this.container === "raw" ? payload : wrapBundlePng(payload);
    const bundle = {
      id,
      name: bundleFileName(this.jobId, id),
      bytes: buffer.length,
      buffer,
      segments: this.segments.map((entry) => ({ ...entry, offset: entry.offset + dataOffset })),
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
  const storage = bundleRecord.storage === "dropbox" ? "dropbox" : "adsite";
  const list = Array.isArray(job?.segments) ? [...job.segments] : [];
  const existing = new Set(list.map((entry) => entry?.segment));
  for (const entry of bundleRecord.segments || []) {
    if (existing.has(entry.segment)) continue;
    existing.add(entry.segment);
    list.push({
      segment: entry.segment,
      name: `${job.id}-${String(entry.segment).replace(/\.ts$/, "")}`,
      storage,
      bundle: bundleRecord.id,
      offset: entry.offset,
      length: entry.length,
    });
  }
  return {
    bundles,
    segments: list,
    segmentsUploaded: list.length,
    storage,
  };
}
