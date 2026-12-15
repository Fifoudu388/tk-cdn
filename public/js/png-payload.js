// Extraction du segment caché dans les pixels d'un PNG.
// Script classique, sans dépendance, utilisable :
//  - dans le service worker : importScripts("/js/png-payload.js") puis self.TkCdnPngPayload
//  - dans Node : await import("./public/js/png-payload.js") puis globalThis.TkCdnPngPayload
(function (root) {
  const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const MAGIC = "TKCDNP01";
  const HEADER_SIZE = 12; // 8 octets de magie + 4 octets de longueur

  function isPng(u8) {
    return u8.length >= 8 && PNG_SIG.every((b, i) => u8[i] === b);
  }

  function readAscii(u8, start, end) {
    return new TextDecoder("latin1").decode(u8.subarray(start, end));
  }

  async function inflateZlib(u8) {
    try {
      return await inflateWith(u8, "deflate");
    } catch {
      return await inflateWith(u8, "deflate-raw");
    }
  }

  async function inflateWith(u8, format) {
    const stream = new Blob([u8])
      .stream()
      .pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  // Défiltrage PNG (filtres 0 à 4) pour obtenir les octets bruts des pixels.
  function unfilter(raw, width, height, bpp) {
    const stride = width * bpp;
    const out = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)];
      const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
      const dst = out.subarray(y * stride, (y + 1) * stride);
      const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;

      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? dst[x - bpp] : 0;
        const b = prev ? prev[x] : 0;
        const c = prev && x >= bpp ? prev[x - bpp] : 0;
        let v = src[x];
        if (filter === 1) v += a;
        else if (filter === 2) v += b;
        else if (filter === 3) v += (a + b) >> 1;
        else if (filter === 4) v += paeth(a, b, c);
        dst[x] = v & 0xff;
      }
    }
    return out;
  }

  async function extractPayload(pngU8) {
    if (!isPng(pngU8)) throw new Error("Signature PNG invalide");

    const view = new DataView(pngU8.buffer, pngU8.byteOffset, pngU8.byteLength);
    let offset = 8;
    let ihdr = null;
    let idatLength = 0;
    const idatParts = [];

    while (offset + 12 <= pngU8.length) {
      const length = view.getUint32(offset, false);
      const type = readAscii(pngU8, offset + 4, offset + 8);
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      const chunkEnd = dataEnd + 4;
      if (chunkEnd > pngU8.length) throw new Error("PNG tronqué");

      if (type === "IHDR") {
        ihdr = {
          width: view.getUint32(dataStart, false),
          height: view.getUint32(dataStart + 4, false),
          bitDepth: pngU8[dataStart + 8],
          colorType: pngU8[dataStart + 9],
          interlace: pngU8[dataStart + 12],
        };
      } else if (type === "IDAT") {
        idatParts.push(pngU8.subarray(dataStart, dataEnd));
        idatLength += length;
      } else if (type === "IEND") {
        break;
      }
      offset = chunkEnd;
    }

    if (!ihdr) throw new Error("PNG sans en-tête IHDR");
    if (ihdr.bitDepth !== 8 || ihdr.colorType !== 6 || ihdr.interlace !== 0) {
      throw new Error("Format PNG non supporté (RVBA 8 bits attendu)");
    }

    const idat = new Uint8Array(idatLength);
    let pos = 0;
    for (const part of idatParts) {
      idat.set(part, pos);
      pos += part.length;
    }

    const raw = await inflateZlib(idat);
    const expected = ihdr.height * (ihdr.width * 4 + 1);
    if (raw.length < expected) throw new Error("Données PNG incomplètes");

    const pixels = unfilter(raw, ihdr.width, ihdr.height, 4);

    for (let i = 0; i < MAGIC.length; i++) {
      if (pixels[i] !== MAGIC.charCodeAt(i)) {
        throw new Error("Aucun contenu caché trouvé dans l'image");
      }
    }

    const length =
      ((pixels[8] << 24) | (pixels[9] << 16) | (pixels[10] << 8) | pixels[11]) >>> 0;
    if (HEADER_SIZE + length > pixels.length) {
      throw new Error("Longueur de contenu invalide");
    }
    return pixels.slice(HEADER_SIZE, HEADER_SIZE + length);
  }

  root.TkCdnPngPayload = { isPng, extractPayload };
})(typeof self !== "undefined" ? self : globalThis);
