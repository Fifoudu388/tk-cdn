// Camouflage d'un segment vidéo dans les pixels d'un PNG (sans perte).
// TikTok réencode les images envoyées et supprime les métadonnées (blocs iTXt),
// mais conserve les pixels exacts tant que l'image reste un PNG RVBA 8 bits.
//
// Disposition des pixels : [magie "TKCDNP01" 8 o][longueur uint32 BE 4 o][segment][bourrage aléatoire]
import crypto from "node:crypto";
import zlib from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAGIC = Buffer.from("TKCDNP01", "ascii");
const HEADER_SIZE = 12;
const WIDTH = 1024; // 4096 octets par ligne en RVBA
const CHANNELS = 4;

function crc32(bytes) {
  let c = ~0 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function buildChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const crc = u32be(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([u32be(data.length), typeBuf, data, crc]);
}

// Extrait le segment caché dans un PNG (réutilise l'extracteur du service
// worker). Si l'image n'est pas un PNG, elle est renvoyée telle quelle.
let payloadApiPromise = null;
export async function extractSegment(imageBuffer) {
  const bytes = new Uint8Array(imageBuffer.buffer, imageBuffer.byteOffset, imageBuffer.byteLength);
  if (!payloadApiPromise) payloadApiPromise = import("../public/js/png-payload.js");
  await payloadApiPromise;
  const api = globalThis.TkCdnPngPayload;
  if (!api.isPng(bytes)) return Buffer.from(imageBuffer);
  return Buffer.from(await api.extractPayload(bytes));
}

export function embedSegment(tsBuffer) {
  const rowBytes = WIDTH * CHANNELS;
  const total = HEADER_SIZE + tsBuffer.length;
  const height = Math.max(1, Math.ceil(total / rowBytes));
  const capacity = height * rowBytes;

  const pixels = Buffer.alloc(capacity);
  MAGIC.copy(pixels, 0);
  u32be(tsBuffer.length).copy(pixels, 8);
  tsBuffer.copy(pixels, HEADER_SIZE);
  if (capacity > total) crypto.randomFillSync(pixels, total, capacity - total);

  const raw = Buffer.alloc(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (rowBytes + 1);
    raw[dst] = 0; // filtre 0 (aucun)
    pixels.copy(raw, dst + 1, y * rowBytes, (y + 1) * rowBytes);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bits par canal
  ihdr[9] = 6; // RGBA

  return Buffer.concat([
    PNG_SIG,
    buildChunk("IHDR", ihdr),
    buildChunk("IDAT", zlib.deflateSync(raw)),
    buildChunk("IEND", Buffer.alloc(0)),
  ]);
}
