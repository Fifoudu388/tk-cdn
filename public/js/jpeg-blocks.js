// Lecture des segments rangés dans les commentaires JPEG de Vodix/HostVideos.
// Script classique, sans dépendance, utilisable :
//  - dans le service worker : importScripts("/js/jpeg-blocks.js") puis self.TkCdnJpegBlocks
//  - dans Node : await import("./public/js/jpeg-blocks.js") puis globalThis.TkCdnJpegBlocks
//
// Une plage #EXT-X-BYTERANGE d'un segment commence APRÈS son premier bloc COM
// de 188 octets. Elle contient donc la première tranche (65 236 octets), puis
// pour chaque tranche suivante un bloc de 188 octets (FF FE, longueur, zéros)
// à retirer, puis la tranche. Les segments plus courts qu'une tranche n'ont
// aucun bloc interne : leurs octets sont rendus tels quels.
(function (root) {
  const BLOCK = 188;
  const CHUNK = 188 * 347; // 65 236 octets

  function strippedLength(rangeLength) {
    const range = Math.max(0, Math.floor(Number(rangeLength) || 0));
    if (range === 0) return 0;
    return range - BLOCK * Math.floor((range - 1) / (CHUNK + BLOCK));
  }

  // Vrai si un bloc de marqueur Vodix commence à l'octet `offset`.
  function isBlockAt(bytes, offset) {
    if (offset < 0 || offset + BLOCK > bytes.length) return false;
    if (bytes[offset] !== 0xff || bytes[offset + 1] !== 0xfe) return false;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    const chunkLength = length - (BLOCK - 2);
    if (chunkLength < 1 || chunkLength > CHUNK) return false;
    for (let i = offset + 4; i < offset + BLOCK; i++) {
      if (bytes[i] !== 0) return false;
    }
    return true;
  }

  // Vrai si la plage porte un bloc à l'octet CHUNK (donc au moins 2 tranches).
  function hasBlocks(bytes, rangeLength) {
    if (!bytes || bytes.length < CHUNK + BLOCK) return false;
    if (!isBlockAt(bytes, CHUNK)) return false;
    if (Number.isFinite(rangeLength)) {
      const expected = Math.min(CHUNK, rangeLength - CHUNK - BLOCK);
      if (expected < 1) return false;
      const length = (bytes[CHUNK + 2] << 8) | bytes[CHUNK + 3];
      const chunkLength = length - (BLOCK - 2);
      if (chunkLength !== expected) return false;
    }
    return true;
  }

  // Retire les blocs de marqueur d'une plage HLS. Sans bloc détecté, la
  // plage est rendue telle quelle (copie).
  function stripBlocks(bytes) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (!hasBlocks(input)) return input.slice();
    const out = new Uint8Array(strippedLength(input.length));
    let src = 0;
    let dst = 0;
    let left = CHUNK;
    while (src < input.length) {
      if (left === 0) {
        if (!isBlockAt(input, src)) {
          throw new Error("Bloc de segment JPEG invalide");
        }
        src += BLOCK;
        left = CHUNK;
        if (src >= input.length) break;
      }
      const n = Math.min(left, input.length - src);
      out.set(input.subarray(src, src + n), dst);
      src += n;
      dst += n;
      left -= n;
    }
    return dst === out.length ? out : out.slice(0, dst);
  }

  // Extrait la plage demandée du corps d'une réponse CDN. Gère le 206 qui
  // commence à `start` (TikTok omet souvent Content-Range et peut renvoyer
  // jusqu'à la fin du fichier) et le 200 qui contient le fichier complet.
  function sliceRange(bytes, { status = 206, contentRange = "", start, end = null } = {}) {
    const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    const from = Number(start);
    const to = end === null || end === undefined ? null : Number(end);
    if (!Number.isSafeInteger(from) || from < 0 || (to !== null && (!Number.isSafeInteger(to) || to < from))) {
      throw new Error("Plage invalide");
    }
    let bodyStart = status === 200 ? 0 : from;
    if (status !== 200 && typeof contentRange === "string") {
      const match = /^bytes (\d+)-(\d+)\//.exec(contentRange);
      if (match) bodyStart = Number(match[1]);
    }
    if (from < bodyStart) throw new Error("Réponse Range inattendue");
    const rel = from - bodyStart;
    if (rel >= input.length) return input.slice(0, 0);
    const maxLen = to === null ? input.length - rel : Math.min(input.length - rel, to - from + 1);
    return input.slice(rel, rel + Math.max(0, maxLen));
  }

  // Vrai si les octets commencent par la signature JPEG (SOI).
  function isJpeg(bytes) {
    return bytes && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
  }

  root.TkCdnJpegBlocks = {
    BLOCK,
    CHUNK,
    strippedLength,
    hasBlocks,
    stripBlocks,
    sliceRange,
    isJpeg,
  };
})(typeof self !== "undefined" ? self : globalThis);
