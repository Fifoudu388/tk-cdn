// Mock local des API TikTok Business et Dropbox pour les tests d'intégration.
// Aucun compte réel n'est utilisé : les requêtes du serveur sont redirigées ici.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";

// Fichier JPEG fixe qui simule le réencodage TikTok d'un PNG, d'un JPEG ou
// d'un BMP envoyé sur l'ad-site (TikTok décode l'image et la réencode en JPEG :
// blocs privés, commentaires et octets d'origine disparaissent). Un BMP 24 bits
// valide reste conservé octet pour octet (`bmp2bmp`) tant qu'il est dans le
// cache CDN ; `adSiteReencodeBmp` simule sa conversion à froid (`bmp2jpeg`).
const TIKTOK_REENCODED_JPEG = fs.readFileSync(
  new URL("./fixtures/tiktok-reencode.jpg", import.meta.url)
);

const PORT = Number(process.env.MOCK_PORT || 4599);
const images = new Map(); // webUri -> { webUri, fileId, name, uploadName, bytes, createdAt }
const files = new Map(); // remotePath -> { bytes, modified }
// Fichiers .image du stockage ad-site simulé (p16/p19-ad-site-sign-*.tiktokcdn.com).
const adSiteFiles = new Map(); // key -> { bytes, name, createdAt, orgId, advertiserId }
// Dépôt dataset Hugging Face simulé : chemin neutre -> { bytes, createdAt }.
const hfFiles = new Map();
// Objets LFS envoyés avant le commit : oid -> { bytes }.
const hfLfs = new Map();
const HF_MOCK_TOKEN_DEFAULT = "hf_mock_token_test_0123456789";
// Images de la Creative Library TikTok Ads (simulation Ads Manager) :
// material_id -> { id, name, webUri, imageUrl, source }
const creativeImages = new Map();
let nextImage = 1;
let nextFileId = 1001;
let nextAdSite = 1;
let nextCreative = 1;
// Compteurs de requêtes pour les tests de performance (cache TikTok).
const hits = {
  materialList: 0,
  imageUpload: 0,
  imageCreate: 0,
  imageDelete: 0,
  adSiteUpload: 0,
  hfUpload: 0,
  hfLfsBatch: 0,
  hfLfsPut: 0,
  hfCommit: 0,
  hfCommitFiles: 0,
  hfDelete: 0,
  hfDeleteFiles: 0,
  hfResolve: 0,
  hfRange: 0,
  hfAuthFail: 0,
  hfInvalid: 0,
  adSiteInvalid: 0,
  adSiteCreate: 0,
  adSiteRange: 0,
  adSiteFull: 0,
  adsList: 0,
  adsDelete: 0,
  adsListPages: [],
  adsDeleteIds: [],
  adsListRequests: [],
  adsDeleteRequests: [],
  dropboxDeletePaths: [],
  // Parallélisme de la liste TikTok : requêtes en cours au maximum et pages demandées.
  materialListInFlight: 0,
  materialListMaxConcurrent: 0,
  materialListPages: [],
};
const config = {
  tiktokUploadFail: false,
  tiktokListFail: false,
  tiktokListRateLimit: false,
  // Limite 10009 à partir de cette page (0 = toutes les pages) : simule TikTok
  // qui refuse toute pagination au-delà de la fin de la bibliothèque.
  tiktokListRateLimitFromPage: 0,
  tiktokSessionExpired: false,
  tiktokDeleteFail: false,
  dropboxFail: false,
  dropboxListFail: false,
  dropboxDeleteFail: false,
  cdnFail: false,
  // Retarde les réponses de la liste TikTok (simulation d'une bibliothèque lente).
  tiktokListDelayMs: 0,
  // Simule des anomalies de la liste TikTok : bibliothèque vide, curseur bloqué
  // (toutes les pages renvoient la même), éléments sans base_info, filtre de
  // dates ignoré.
  tiktokListEmpty: false,
  tiktokListDuplicate: false,
  tiktokListShapeBroken: false,
  tiktokListIgnoreDates: false,
  // Stockage ad-site simulé.
  adSiteUploadFail: false,
  adSiteCdnFail: false,
  // Simule la conversion TikTok des BMP en JPEG (bmp2jpeg) : tous les BMP, ou
  // seulement le premier envoyé après activation (adSiteReencodeBmpOnce).
  adSiteReencodeBmp: false,
  adSiteReencodeBmpOnce: false,
  // Simule une réponse d'envoi sans data.url (reconstruction depuis web_uri).
  adSiteOmitUrl: false,
  // Durée de validité des liens signés renvoyés (secondes ; négatif = expiré).
  adSiteExpiresSeconds: 365 * 24 * 3600,
  // Stockage Hugging Face simulé (dépôt privé : tout exige le Bearer).
  hfToken: HF_MOCK_TOKEN_DEFAULT,
  hfUploadFail: false,
  hfDirectFail: false,
  hfResolveFail: false,
  // Délai simulé avant la réponse du commit (mesure du regroupement).
  hfCommitDelayMs: 0,
  // Creative Library TikTok Ads (simulation Ads Manager).
  adsListFail: false,
  adsListRateLimitOnce: false,
  adsSessionExpired: false,
  adsDeleteFail: false,
  // Si ce material_id est dans un lot, le lot entier est refusé : permet de
  // tester le repli image par image et les échecs partiels.
  adsDeleteFailId: "",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": body.length,
  });
  res.end(body);
}

function text(res, status, message) {
  const body = Buffer.from(String(message));
  res.writeHead(status, { "Content-Type": "text/plain", "Content-Length": body.length });
  res.end(body);
}

// Valide une image PNG comme le fait l'endpoint ad-site de TikTok : signature,
// blocs complets avec CRC correct, IHDR 8 bits RVBA, IDAT décompressable à la
// bonne taille et IEND suivi de rien. Un fichier d'octets non PNG (TS bruts,
// données aléatoires...) est refusé avec le code réel 50002.
function parsePngUpload(buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null;
  if (!buffer.subarray(0, 8).equals(signature)) return null;
  let offset = 8;
  let ihdr = null;
  let sawEnd = false;
  const idat = [];
  const chunkTypes = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (dataEnd < dataStart || crcEnd > buffer.length) return null;
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    const expected = buffer.readUInt32BE(dataEnd);
    const actual = zlib.crc32(buffer.subarray(offset + 4, dataEnd)) >>> 0;
    if (expected !== actual) return null;
    chunkTypes.push(type);
    if (!ihdr) {
      if (type !== "IHDR" || length !== 13) return null;
      ihdr = {
        width: buffer.readUInt32BE(dataStart),
        height: buffer.readUInt32BE(dataStart + 4),
        bitDepth: buffer[dataStart + 8],
        colorType: buffer[dataStart + 9],
        compression: buffer[dataStart + 10],
        filter: buffer[dataStart + 11],
        interlace: buffer[dataStart + 12],
      };
      if (ihdr.width < 1 || ihdr.height < 1 || ihdr.width > 10000 || ihdr.height > 10000) return null;
      if (
        ihdr.bitDepth !== 8 ||
        ihdr.colorType !== 6 ||
        ihdr.compression !== 0 ||
        ihdr.filter !== 0 ||
        ihdr.interlace !== 0
      ) {
        return null;
      }
    } else if (type === "IHDR") {
      return null;
    }
    if (type === "IDAT") idat.push(buffer.subarray(dataStart, dataEnd));
    offset = crcEnd;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  if (!ihdr || !sawEnd || offset !== buffer.length || idat.length === 0) return null;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  if (raw.length !== ihdr.height * (ihdr.width * 4 + 1)) return null;
  for (let y = 0; y < ihdr.height; y++) {
    if (raw[y * (ihdr.width * 4 + 1)] > 4) return null;
  }
  return {
    width: ihdr.width,
    height: ihdr.height,
    bitDepth: ihdr.bitDepth,
    colorType: ihdr.colorType,
    chunkTypes,
    size: buffer.length,
  };
}

// Valide une image JPEG (SOI, marqueurs complets, SOF, SOS et EOI final) et
// relève ses dimensions et le nombre de commentaires COM (FF FE). Un JPEG
// valide est accepté par l'ad-site et conservé tel quel par TikTok.
function parseJpegUpload(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 20) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  let comments = 0;
  let commentBytes = 0;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    while (offset < buffer.length && buffer[offset] === 0xff) offset++;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset++];
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return null;
    const payloadStart = offset + 2;
    const payloadEnd = offset + length;
    if (marker === 0xfe) {
      comments++;
      commentBytes += length;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      height = buffer.readUInt16BE(payloadStart + 1);
      width = buffer.readUInt16BE(payloadStart + 3);
      sawSof = true;
    }
    offset = payloadEnd;
    if (marker === 0xda) {
      sawSos = true;
      // Données entropiques : tout est octet jusqu'au prochain marqueur réel
      // (FF suivi d'autre chose que 00 ou RSTn). Les commentaires COM ajoutés
      // après le scan avant l'EOI sont ainsi relus comme marqueurs.
      while (offset < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset++;
          continue;
        }
        let next = offset + 1;
        while (next < buffer.length && buffer[next] === 0xff) next++;
        if (next >= buffer.length) {
          offset = next;
          break;
        }
        const code = buffer[next];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
          offset = next + 1;
          continue;
        }
        break;
      }
    }
  }
  if (!sawSof || !sawSos || !sawEoi || width < 1 || height < 1) return null;
  if (offset !== buffer.length) return null;
  return { width, height, comments, commentBytes, format: "jpeg", size: buffer.length };
}

// Valide un BMP 24 bits (en-tête "BM", fichier complet, offset données 54,
// DIB 40 octets, largeur/hauteur, 1 plan, 24 bits/pixel, compression 0, taille
// de la zone pixels cohérente). Un BMP valide est accepté par l'ad-site et
// conservé tel quel par TikTok.
function parseBmpUpload(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 54) return null;
  if (buffer[0] !== 0x42 || buffer[1] !== 0x4d) return null;
  const fileSize = buffer.readUInt32LE(2);
  const reserved = buffer.readUInt32LE(6);
  const dataOffset = buffer.readUInt32LE(10);
  const dibSize = buffer.readUInt32LE(14);
  const width = buffer.readInt32LE(18);
  const height = buffer.readInt32LE(22);
  const planes = buffer.readUInt16LE(26);
  const bpp = buffer.readUInt16LE(28);
  const compression = buffer.readUInt32LE(30);
  const imageSize = buffer.readUInt32LE(34);
  if (reserved !== 0 || dataOffset !== 54 || dibSize !== 40) return null;
  if (planes !== 1 || bpp !== 24 || compression !== 0) return null;
  if (width < 1 || width > 10000 || height < 1 || height > 10000) return null;
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowBytes * height;
  if (fileSize !== buffer.length || fileSize !== dataOffset + pixelBytes) return null;
  if (imageSize !== 0 && imageSize !== pixelBytes) return null;
  return {
    width,
    height,
    bpp,
    rowBytes,
    dataOffset,
    pixelBytes,
    fileSize,
    size: buffer.length,
    format: "bmp",
  };
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function materialInfos() {
  return [...images.values()].map((image) => ({
    base_info: {
      file_id: image.fileId,
      material_name: image.name || image.uploadName,
      create_time: new Date(image.createdAt).toISOString().slice(0, 19).replace("T", " "),
      image_url: image.noImageUrl
        ? null
        : image.imageUrl ||
          `https://mockcdn.tiktok.test/${image.webUri}~tplv-mock.png?x-expires=${Math.floor(Date.now() / 1000) + 86400}`,
      resolution: { width: 640, height: 360 },
    },
  }));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const pathname = url.pathname;

    // ----- Contrôle du mock -----
    if (pathname === "/__mock/config" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      Object.assign(config, data);
      return json(res, 200, { ok: true, config });
    }
    if (pathname === "/__mock/state" && req.method === "GET") {
      return json(res, 200, {
        config,
        hits: { ...hits },
        images: [...images.values()].map((image) => ({
          webUri: image.webUri,
          fileId: image.fileId,
          name: image.name || image.uploadName,
          bytes: image.bytes.length,
        })),
        files: [...files.entries()].map(([path, entry]) => ({
          path,
          size: entry.bytes.length,
          modified: entry.modified,
        })),
        creativeImages: [...creativeImages.values()].map((image) => ({ ...image })),
        hfFiles: [...hfFiles.entries()].map(([path, entry]) => ({
          path,
          size: entry.bytes.length,
          sha256: crypto.createHash("sha256").update(entry.bytes).digest("hex"),
        })),
        adSiteFiles: [...adSiteFiles.entries()].map(([path, entry]) => ({
          path,
          size: entry.bytes.length,
          name: entry.name,
          fileName: entry.fileName,
          fileType: entry.fileType,
          field: entry.field,
          csrf: entry.csrf,
          origin: entry.origin,
          referer: entry.referer,
          cookie: entry.cookie,
          aadvid: entry.aadvid,
          orgId: entry.orgId,
          advertiserId: entry.advertiserId,
          jpeg: entry.jpeg,
          bmp: entry.bmp,
          format: entry.format,
          sourceFormat: entry.sourceFormat,
          reencoded: entry.reencoded,
          reencodedFromPng: entry.reencodedFromPng,
          reencodedFromJpeg: entry.reencodedFromJpeg,
          reencodedFromBmp: entry.reencodedFromBmp,
          preserved: entry.preserved,
          uploadedBytes: entry.uploadedBytes,
          uploadedSha256: entry.uploadedSha256,
          storedSha256: entry.storedSha256,
        })),
      });
    }
    if (pathname === "/__mock/seed-images" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const list = Array.isArray(data.images) ? data.images : [];
      for (const item of list) {
        const webUri = item?.webUri ? String(item.webUri) : `img_${nextImage++}`;
        const name = typeof item === "string" ? item : String(item?.name || `image_${nextImage}`);
        images.set(webUri, {
          webUri,
          fileId: item?.fileId ? String(item.fileId) : String(nextFileId++),
          name,
          uploadName: name,
          bytes: Buffer.from("png"),
          createdAt: Number(item?.createdAt) || Date.now(),
          ...(typeof item?.imageUrl === "string" ? { imageUrl: item.imageUrl } : {}),
          ...(item?.noImageUrl === true ? { noImageUrl: true } : {}),
        });
      }
      return json(res, 200, { ok: true, created: list.length });
    }
    if (pathname === "/__mock/delete-image" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const target = [...images.values()].find(
        (image) =>
          image.webUri === data.webUri ||
          (data.name && (image.name === data.name || image.uploadName === data.name))
      );
      if (target) images.delete(target.webUri);
      return json(res, 200, { ok: Boolean(target) });
    }
    if (pathname === "/__mock/seed-dropbox" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const list = Array.isArray(data.files) ? data.files : [];
      for (const item of list) {
        const remotePath = String(item?.path || "");
        if (!remotePath) continue;
        const content = Buffer.from(String(item?.data ?? "contenu simulé"), "utf8");
        files.set(remotePath, { bytes: content, modified: new Date().toISOString() });
      }
      return json(res, 200, { ok: true, created: list.length });
    }
    if (pathname === "/__mock/delete-file" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const existed = files.delete(data.path);
      return json(res, 200, { ok: existed });
    }
    if (pathname === "/__mock/download" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const entry = files.get(String(data.path || ""));
      if (!entry) return text(res, 404, "not found");
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": entry.bytes.length });
      return res.end(entry.bytes);
    }
    if (pathname === "/__mock/seed-creative" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const list = Array.isArray(data.images) ? data.images : [];
      for (const item of list) {
        const id = item?.id ? String(item.id) : `cl_${nextCreative++}`;
        creativeImages.set(id, {
          id,
          name: String(item?.name || id),
          webUri: String(item?.webUri || id),
          imageUrl:
            typeof item?.imageUrl === "string"
              ? item.imageUrl
              : `https://mockcdn.tiktok.test/${String(item?.webUri || id)}~tplv-mock.png`,
          source: "simulation",
        });
      }
      return json(res, 200, { ok: true, created: list.length });
    }
    if (pathname === "/__mock/reset" && req.method === "POST") {
      images.clear();
      files.clear();
      adSiteFiles.clear();
      hfFiles.clear();
      hfLfs.clear();
      creativeImages.clear();
      nextImage = 1;
      nextFileId = 1001;
      nextAdSite = 1;
      nextCreative = 1;
      hits.materialList = 0;
      hits.imageUpload = 0;
      hits.imageCreate = 0;
      hits.imageDelete = 0;
      hits.adSiteUpload = 0;
      hits.hfUpload = 0;
      hits.hfLfsBatch = 0;
      hits.hfLfsPut = 0;
      hits.hfCommit = 0;
      hits.hfCommitFiles = 0;
      hits.hfDelete = 0;
      hits.hfDeleteFiles = 0;
      hits.hfResolve = 0;
      hits.hfRange = 0;
      hits.hfAuthFail = 0;
      hits.hfInvalid = 0;
      hits.adSiteInvalid = 0;
      hits.adSiteCreate = 0;
      hits.adSiteRange = 0;
      hits.adSiteFull = 0;
      hits.adsList = 0;
      hits.adsDelete = 0;
      hits.adsListPages = [];
      hits.adsDeleteIds = [];
      hits.adsListRequests = [];
      hits.adsDeleteRequests = [];
      hits.dropboxDeletePaths = [];
      hits.materialListInFlight = 0;
      hits.materialListMaxConcurrent = 0;
      hits.materialListPages = [];
      Object.assign(config, {
        tiktokUploadFail: false,
        tiktokListFail: false,
        tiktokListRateLimit: false,
        tiktokListRateLimitFromPage: 0,
        tiktokSessionExpired: false,
        tiktokDeleteFail: false,
        dropboxFail: false,
        dropboxListFail: false,
        dropboxDeleteFail: false,
        cdnFail: false,
        tiktokListDelayMs: 0,
        tiktokListEmpty: false,
        tiktokListDuplicate: false,
        tiktokListShapeBroken: false,
        tiktokListIgnoreDates: false,
        adSiteUploadFail: false,
        adSiteCdnFail: false,
        adSiteReencodeBmp: false,
        adSiteReencodeBmpOnce: false,
        adSiteOmitUrl: false,
        adSiteExpiresSeconds: 365 * 24 * 3600,
        hfToken: HF_MOCK_TOKEN_DEFAULT,
        hfUploadFail: false,
        hfDirectFail: false,
        hfResolveFail: false,
        hfCommitDelayMs: 0,
        adsListFail: false,
        adsListRateLimitOnce: false,
        adsSessionExpired: false,
        adsDeleteFail: false,
        adsDeleteFailId: "",
      });
      return json(res, 200, { ok: true });
    }

    // ----- TikTok Business (simulation) -----
    if (pathname.startsWith("/tiktok/api/") && config.tiktokSessionExpired) {
      return json(res, 401, { code: 11001, msg: "Session expirée (simulation)" });
    }
    if (pathname === "/tiktok/api/v3/bm/material/image/upload/" && req.method === "POST") {
      hits.imageUpload++;
      if (config.tiktokUploadFail) {
        return json(res, 200, { code: 40001, msg: "Refus simulé de l'upload TikTok" });
      }
      const raw = await readBody(req);
      let uploadName = `image_${nextImage}`;
      let fileBytes = raw;
      try {
        const contentType = req.headers["content-type"] || "";
        const form = await new Response(raw, { headers: { "content-type": contentType } }).formData();
        const file = form.get("Filedata");
        if (file && typeof file === "object") {
          if (typeof file.name === "string") uploadName = file.name.replace(/\.png$/i, "");
          if (typeof file.arrayBuffer === "function") {
            fileBytes = Buffer.from(await file.arrayBuffer());
          }
        }
      } catch {
        // nom par défaut
      }
      const webUri = `img_${nextImage++}`;
      images.set(webUri, {
        webUri,
        fileId: String(nextFileId++),
        name: uploadName,
        uploadName,
        bytes: fileBytes,
        createdAt: Date.now(),
      });
      return json(res, 200, {
        code: 0,
        data: { image_info: { web_uri: webUri, width: 640, height: 360 } },
      });
    }

    if (pathname === "/tiktok/api/v3/bm/material/image/create/" && req.method === "POST") {
      hits.imageCreate++;
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const image = images.get(data.web_uri);
      if (!image) return json(res, 200, { code: 40004, msg: "Image inconnue" });
      if (typeof data.name === "string" && data.name.trim()) image.name = data.name.trim();
      return json(res, 200, { code: 0, data: {} });
    }

    if (pathname === "/tiktok/api/v3/bm/material/list/" && req.method === "POST") {
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const page = Math.max(1, Number(data.page) || 1);
      hits.materialList++;
      hits.materialListPages.push(page);
      hits.materialListInFlight++;
      if (hits.materialListInFlight > hits.materialListMaxConcurrent) {
        hits.materialListMaxConcurrent = hits.materialListInFlight;
      }
      try {
        if (config.tiktokListDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, config.tiktokListDelayMs));
        }
        if (config.tiktokListFail) {
          return json(res, 200, { code: 40002, msg: "Bibliothèque indisponible (simulation)" });
        }
        if (
          config.tiktokListRateLimit &&
          (Number(config.tiktokListRateLimitFromPage) <= 0 ||
            page >= Number(config.tiktokListRateLimitFromPage))
        ) {
          return json(res, 200, { code: 10009, msg: "System error, please wait" });
        }
        if (config.tiktokListEmpty) {
          return json(res, 200, { code: 0, data: { material_infos: [] } });
        }
        if (config.tiktokListShapeBroken) {
          return json(res, 200, {
            code: 0,
            data: {
              material_infos: Array.from({ length: 50 }, (_, index) => ({
                material_id: `broken_${index}`,
              })),
            },
          });
        }
        const size = 50;
        let all = materialInfos().reverse();
        const st = typeof data.st === "string" ? data.st : "";
        const et = typeof data.et === "string" ? data.et : "";
        if (!config.tiktokListIgnoreDates && /^\d{4}-\d{2}-\d{2}$/.test(st) && /^\d{4}-\d{2}-\d{2}$/.test(et)) {
          all = all.filter((info) => {
            const day = String(info.base_info?.create_time || "").slice(0, 10);
            return day >= st && day <= et;
          });
        }
        if (config.tiktokListDuplicate) {
          // Curseur bloqué : chaque page renvoie les mêmes 50 premières images.
          return json(res, 200, {
            code: 0,
            data: { material_infos: all.slice(0, size) },
          });
        }
        return json(res, 200, {
          code: 0,
          data: { material_infos: all.slice((page - 1) * size, page * size) },
        });
      } finally {
        hits.materialListInFlight--;
      }
    }

    if (pathname === "/tiktok/api/v3/bm/material/delete/" && req.method === "POST") {
      hits.imageDelete++;
      if (config.tiktokDeleteFail) {
        return json(res, 200, { code: 40003, msg: "Suppression refusée (simulation)" });
      }
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const ids = new Set((Array.isArray(data.ids) ? data.ids : []).map(String));
      for (const [webUri, image] of [...images.entries()]) {
        if (ids.has(String(image.fileId))) images.delete(webUri);
      }
      return json(res, 200, { code: 0, data: {} });
    }

    // Envoi ad-site réel simulé (ads.tiktok.com Ads Manager) : reçoit un
    // fichier dans le champ Filedata et renvoie la réponse réelle
    // { msg, code:0, data:{ image_info:{ web_uri }, url, uri }, extra:{} }.
    if (pathname === "/ads/mi/api/v2/i18n/material/image/upload/" && req.method === "POST") {
      hits.adSiteUpload++;
      const raw = await readBody(req);
      if (config.adSiteUploadFail) {
        return json(res, 200, { code: 40010, msg: "Envoi ad-site refusé (simulation)" });
      }
      let uploadName = `bundle_${nextAdSite}`;
      let fileName = `${uploadName}.bmp`;
      let fileType = null;
      let field = null;
      let fileBytes = raw;
      try {
        const contentType = req.headers["content-type"] || "";
        const form = await new Response(raw, { headers: { "content-type": contentType } }).formData();
        const file = form.get("Filedata");
        if (file && typeof file === "object") {
          field = "Filedata";
          if (typeof file.name === "string") {
            fileName = file.name;
            uploadName = file.name.replace(/\.(png|jpe?g|bmp)$/i, "");
          }
          if (typeof file.type === "string") fileType = file.type;
          if (typeof file.arrayBuffer === "function") {
            fileBytes = Buffer.from(await file.arrayBuffer());
          }
        }
      } catch {
        // corps non multipart : on garde les valeurs par défaut
      }
      // Comme l'endpoint réel : tout ce qui n'est pas une vraie image (PNG,
      // JPEG ou BMP) est refusé (HTTP 200, code 50002 « Le tableau est
      // incomplet. »). TikTok recompresse les PNG et les JPEG en JPEG (bloc
      // privé tkTs, commentaires et pixels perdus) mais laisse les BMP 24 bits
      // intacts (`bmp2bmp`).
      const uploadedPng = parsePngUpload(fileBytes);
      const uploadedJpeg = uploadedPng ? null : parseJpegUpload(fileBytes);
      const uploadedBmp = uploadedPng || uploadedJpeg ? null : parseBmpUpload(fileBytes);
      if (!uploadedPng && !uploadedJpeg && !uploadedBmp) {
        hits.adSiteInvalid++;
        return json(res, 200, { msg: "Le tableau est incomplet.", code: 50002, data: {}, extra: {} });
      }
      let convertBmp = false;
      if (uploadedBmp) {
        if (config.adSiteReencodeBmp) convertBmp = true;
        else if (config.adSiteReencodeBmpOnce) {
          convertBmp = true;
          config.adSiteReencodeBmpOnce = false;
        }
      }
      const reencoded = !uploadedBmp || convertBmp;
      const sourceFormat = uploadedBmp ? "bmp" : uploadedPng ? "png" : "jpeg";
      const reencodedFromPng = sourceFormat === "png";
      const reencodedFromJpeg = sourceFormat === "jpeg";
      const reencodedFromBmp = sourceFormat === "bmp" && convertBmp;
      const storedBytes = reencoded ? TIKTOK_REENCODED_JPEG : fileBytes;
      const jpeg = reencoded ? parseJpegUpload(storedBytes) : null;
      const bmp = uploadedBmp && !convertBmp ? uploadedBmp : null;
      const format = reencoded ? "jpeg" : "bmp";
      const preserved = storedBytes.equals(fileBytes);
      const index = nextAdSite++;
      const hash = crypto
        .createHash("sha1")
        .update(`${uploadName}:${index}:${Date.now()}`)
        .digest("hex")
        .slice(0, 16);
      const webUri = `ad-site-i18n-sg/20261230${hash}`;
      const key = `${webUri}~tplv-d5opwmad15-ttam-origin.image`;
      adSiteFiles.set(key, {
        bytes: storedBytes,
        uploadedBytes: fileBytes.length,
        uploadedSha256: sha256Hex(fileBytes),
        storedSha256: sha256Hex(storedBytes),
        reencoded,
        reencodedFromPng,
        reencodedFromJpeg,
        reencodedFromBmp,
        sourceFormat,
        format,
        preserved,
        name: uploadName,
        fileName,
        fileType,
        field,
        jpeg,
        bmp,
        csrf: String(req.headers["x-csrftoken"] || ""),
        origin: String(req.headers["origin"] || ""),
        referer: String(req.headers["referer"] || ""),
        cookie: String(req.headers["cookie"] || ""),
        aadvid: url.searchParams.get("aadvid"),
        orgId: null,
        advertiserId: url.searchParams.get("aadvid"),
        createdAt: Date.now(),
      });
      const expires = Math.floor(Date.now() / 1000) + Number(config.adSiteExpiresSeconds || 0);
      const signedUrl = `https://mockcdn.tiktok.test/${key}?lk3s=6d71dd51&x-expires=${expires}&x-signature=${hash}`;
      const info = uploadedBmp && !convertBmp ? uploadedBmp : jpeg;
      return json(res, 200, {
        msg: "success",
        code: 0,
        data: {
          image_info: {
            hash,
            name: fileName,
            format,
            height: info.height,
            width: info.width,
            size: storedBytes.length,
            web_uri: webUri,
            web_uri_v2: webUri,
          },
          ...(config.adSiteOmitUrl ? {} : { url: signedUrl }),
          uri: webUri,
        },
        extra: {},
      });
    }
    // /create (mise en bibliothèque Creative) : ne doit PAS être appelé.
    if (pathname === "/ads/mi/api/v2/i18n/material/image/create/" && req.method === "POST") {
      hits.adSiteCreate++;
      await readBody(req);
      return json(res, 200, { code: 0, msg: "success", data: { image_mid: "mock-mid" } });
    }

    // Liste paginée de la Creative Library TikTok Ads (endpoint réel de la
    // page Images : POST /api/v4/i18n/statistics/op/material/asset/list/).
    if (
      pathname === "/ads/api/v4/i18n/statistics/op/material/asset/list/" &&
      req.method === "POST"
    ) {
      hits.adsList++;
      const raw = (await readBody(req)).toString("utf8");
      let data = {};
      try {
        data = JSON.parse(raw || "{}");
      } catch {
        data = {};
      }
      const common = data?.common_req || {};
      const page = Math.max(1, Number(common.page) || 1);
      const pageSize = Math.max(1, Number(common.page_size) || 20);
      hits.adsListPages.push(page);
      hits.adsListRequests.push({
        page,
        pageSize,
        csrf: String(req.headers["x-csrftoken"] || ""),
        cookie: String(req.headers.cookie || ""),
        origin: String(req.headers.origin || ""),
        referer: String(req.headers.referer || ""),
        aadvid: url.searchParams.get("aadvid"),
        reqSrc: url.searchParams.get("req_src"),
        body: raw.slice(0, 2000),
      });
      if (config.adsListRateLimitOnce) {
        config.adsListRateLimitOnce = false;
        return json(res, 200, { code: 10009, msg: "System error, please wait" });
      }
      if (config.adsSessionExpired) {
        return json(res, 401, { code: 11001, msg: "login required" });
      }
      if (config.adsListFail) {
        return json(res, 200, { code: 50001, msg: "Liste Creative Library indisponible (simulation)" });
      }
      const all = [...creativeImages.values()];
      const slice = all.slice((page - 1) * pageSize, page * pageSize);
      return json(res, 200, {
        code: 0,
        msg: "success",
        data: {
          table: slice.map((image) => ({
            image_material_id: image.id,
            material_id: image.id,
            material_name: image.name,
            image_info: JSON.stringify({ web_uri: image.webUri, url: image.imageUrl }),
            material_source: image.source,
          })),
          pagination: { total_count: all.length, page, page_size: pageSize },
        },
      });
    }

    // Suppression réelle dans la Creative Library TikTok Ads : POST
    // /api/v3/i18n/material/image/delete/ avec { ids: [material_id…] }.
    if (
      (pathname === "/ads/api/v3/i18n/material/image/delete/" ||
        pathname === "/ads/api/v2/i18n/material/image/delete/") &&
      req.method === "POST"
    ) {
      hits.adsDelete++;
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const ids = Array.isArray(data.ids) ? data.ids.map(String) : [];
      hits.adsDeleteIds.push(...ids);
      hits.adsDeleteRequests.push({
        path: pathname,
        ids,
        csrf: String(req.headers["x-csrftoken"] || ""),
        cookie: String(req.headers.cookie || ""),
        origin: String(req.headers.origin || ""),
        referer: String(req.headers.referer || ""),
        aadvid: url.searchParams.get("aadvid"),
        reqSrc: url.searchParams.get("req_src"),
      });
      if (config.adsSessionExpired) {
        return json(res, 401, { code: 11001, msg: "login required" });
      }
      if (config.adsDeleteFail) {
        return json(res, 200, { code: 40003, msg: "Suppression Creative refusée (simulation)" });
      }
      if (config.adsDeleteFailId && ids.includes(String(config.adsDeleteFailId))) {
        return json(res, 200, { code: 40004, msg: "Image refusée (simulation)" });
      }
      for (const id of ids) creativeImages.delete(id);
      return json(res, 200, { code: 0, msg: "success", data: {} });
    }

    // CDN d'images TikTok (simulation)
    if (pathname.startsWith("/cdn/")) {
      const rawName = decodeURIComponent(pathname.slice("/cdn/".length));
      // Fichiers ad-site (.image) : réponse 206 Partial Content avec Range,
      // comme le CDN TikTok lu par hls.js avec #EXT-X-BYTERANGE.
      if (rawName.startsWith("ad-site-i18n-sg/")) {
        if (config.adSiteCdnFail) return text(res, 404, "Fichier ad-site introuvable");
        const entry = adSiteFiles.get(rawName);
        if (!entry) return text(res, 404, "Fichier ad-site introuvable");
        const total = entry.bytes.length;
        const isBmp = entry.format === "bmp";
        // En-têtes du CDN TikTok ad-site observés sur un vrai BMP Vodix :
        // image/bmp + imagex-fmt bmp2bmp + x-length + CORS *, Range 206 avec
        // Content-Range. Un BMP converti à froid sort en bmp2jpeg, les PNG et
        // JPEG réencodés en jpeg2jpeg.
        const common = {
          "Content-Type": isBmp ? "image/bmp" : "image/jpeg",
          "imagex-fmt": isBmp ? "bmp2bmp" : entry.reencodedFromBmp ? "bmp2jpeg" : "jpeg2jpeg",
          "x-length": String(total),
          "Accept-Ranges": "bytes",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        };
        const range = req.headers.range;
        if (typeof range === "string" && range.trim()) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
          let start = null;
          let end = null;
          if (match) {
            if (match[1] === "") {
              const suffix = Number(match[2]);
              if (Number.isFinite(suffix) && suffix > 0) {
                start = Math.max(0, total - suffix);
                end = total - 1;
              }
            } else {
              start = Number(match[1]);
              end = match[2] === "" ? total - 1 : Math.min(total - 1, Number(match[2]));
            }
          }
          if (
            start === null ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            start > end ||
            start >= total
          ) {
            res.writeHead(416, { "Content-Range": `bytes */${total}` });
            return res.end();
          }
          hits.adSiteRange++;
          const slice = entry.bytes.subarray(start, end + 1);
          res.writeHead(206, {
            ...common,
            "Content-Range": `bytes ${start}-${end}/${total}`,
            "Content-Length": slice.length,
          });
          return res.end(slice);
        }
        hits.adSiteFull++;
        res.writeHead(200, { ...common, "Content-Length": total });
        return res.end(entry.bytes);
      }
      const webUri = rawName.split("~")[0];
      const image = images.get(webUri);
      if (!image || config.cdnFail) return text(res, 404, "Image CDN introuvable");
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": image.bytes.length,
      });
      return res.end(image.bytes);
    }

    // ----- Dropbox (simulation) -----
    if (pathname === "/dropbox-api/oauth2/token" && req.method === "POST") {
      await readBody(req);
      return json(res, 200, {
        access_token: "mock-dropbox-token",
        token_type: "bearer",
        expires_in: 14400,
      });
    }

    if (pathname === "/dropbox-api/2/files/list_folder" && req.method === "POST") {
      if (config.dropboxListFail) return text(res, 500, "Erreur Dropbox simulée");
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const folder = String(data.path || "").replace(/\/+$/, "");
      const prefix = `${folder}/`;
      const entries = [];
      for (const [filePath, entry] of files.entries()) {
        if (!filePath.startsWith(prefix)) continue;
        const name = filePath.slice(prefix.length);
        if (!name) continue;
        if (!data.recursive && name.includes("/")) continue;
        entries.push({
          ".tag": "file",
          name: name.split("/").pop(),
          path_display: filePath,
          size: entry.bytes.length,
          client_modified: entry.modified,
          server_modified: entry.modified,
        });
      }
      return json(res, 200, { entries, cursor: "mock-cursor", has_more: false });
    }

    if (pathname === "/dropbox-api/2/files/list_folder/continue" && req.method === "POST") {
      await readBody(req);
      return json(res, 200, { entries: [], cursor: "mock-cursor", has_more: false });
    }

    if (pathname === "/dropbox-content/2/files/upload" && req.method === "POST") {
      const raw = await readBody(req);
      if (config.dropboxFail) {
        return json(res, 500, { error_summary: "internal_error/simulated" });
      }
      const arg = JSON.parse(req.headers["dropbox-api-arg"] || "{}");
      const remotePath = String(arg.path || "");
      if (!remotePath.startsWith("/tk-cdn/")) {
        return json(res, 409, { error_summary: "path/malformed_path/simulated" });
      }
      files.set(remotePath, { bytes: raw, modified: new Date().toISOString() });
      return json(res, 200, {
        name: remotePath.split("/").pop(),
        path_display: remotePath,
        path_lower: remotePath.toLowerCase(),
        size: raw.length,
      });
    }

    if (pathname === "/dropbox-api/2/files/delete_v2" && req.method === "POST") {
      if (config.dropboxDeleteFail) return text(res, 500, "Erreur Dropbox simulée");
      const data = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const target = String(data.path || "").replace(/\/+$/, "");
      if (!target.startsWith("/tk-cdn/")) {
        return json(res, 400, { error_summary: "path/malformed_path/simulated" });
      }
      let removed = false;
      if (files.delete(target)) removed = true;
      for (const filePath of [...files.keys()]) {
        if (filePath.startsWith(`${target}/`)) {
          files.delete(filePath);
          removed = true;
        }
      }
      if (!removed) {
        return json(res, 409, { error_summary: "path_lookup/not_found/simulated" });
      }
      hits.dropboxDeletePaths.push(target);
      return json(res, 200, { metadata: { ".tag": "file", path_display: target } });
    }

    if (pathname === "/dropbox-content/2/files/download" && req.method === "POST") {
      await readBody(req);
      if (config.dropboxFail) return text(res, 500, "Erreur Dropbox simulée");
      const arg = JSON.parse(req.headers["dropbox-api-arg"] || "{}");
      const entry = files.get(String(arg.path || ""));
      if (!entry) {
        return json(res, 409, { error_summary: "path/not_found/simulated" });
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": entry.bytes.length,
        "Dropbox-API-Result": JSON.stringify({ size: entry.bytes.length }),
      });
      return res.end(entry.bytes);
    }

    // ----- Hugging Face dataset privé (simulation) -----
    const hfAuthOk = () => {
      const auth = String(req.headers.authorization || "");
      const ok = auth === `Bearer ${config.hfToken}`;
      if (!ok) hits.hfAuthFail++;
      return ok;
    };
    if (pathname === "/hf" || pathname.startsWith("/hf/")) {
      const hfMethod = req.method || "GET";
      // Ancien envoi direct retiré par Hugging Face : POST /api/datasets/<repo>/upload/main/<chemin>
      // Renvoie 410 après vérification du jeton, comme le vrai service.
      const uploadMatch = /^\/hf\/api\/datasets\/([^/]+\/[^/]+)\/upload\/main\/(.+)$/.exec(pathname);
      if (uploadMatch && hfMethod === "POST") {
        await readBody(req);
        if (!hfAuthOk()) return json(res, 401, { error: "Invalid username or password." });
        return json(res, 410, {
          error:
            "This endpoint is deprecated and has been retired, use the commit endpoint instead. Upgrade your huggingface_hub library to use the new endpoint.",
        });
      }
      // Commit NDJSON (protocole LFS) : POST /api/datasets/<repo>/commit/main
      const commitMatch = /^\/hf\/api\/datasets\/([^/]+\/[^/]+)\/commit\/main$/.exec(pathname);
      if (commitMatch && hfMethod === "POST") {
        const body = await readBody(req);
        if (!hfAuthOk()) return json(res, 401, { error: "Invalid username or password." });
        const lines = body.toString("utf8").split("\n").filter(Boolean);
        const added = [];
        const deleted = [];
        let deleteCommit = false;
        for (const line of lines) {
          let item = null;
          try {
            item = JSON.parse(line);
          } catch {
            continue;
          }
          if (item?.key === "deleted" && item.value) {
            const hfPath = typeof item.value === "string" ? item.value : String(item.value.path || "");
            if (!/^d\/[0-9a-f]{16}\/[0-9a-f]{32}\.bin$/.test(hfPath)) {
              hits.hfInvalid++;
              return json(res, 400, { error: "Invalid path" });
            }
            deleteCommit = true;
            if (hfFiles.delete(hfPath)) hits.hfDeleteFiles++;
            deleted.push(hfPath);
            continue;
          }
          if (item?.key !== "lfsFile" || !item.value) continue;
          const { path: hfPath, oid } = item.value;
          if (!/^d\/[0-9a-f]{16}\/[0-9a-f]{32}\.bin$/.test(String(hfPath || ""))) {
            hits.hfInvalid++;
            return json(res, 400, { error: "Invalid path" });
          }
          const pending = hfLfs.get(String(oid || ""));
          if (!pending) return json(res, 404, { error: "LFS object not found" });
          hfFiles.set(hfPath, { bytes: pending.bytes, createdAt: Date.now() });
          added.push(hfPath);
        }
        hits.hfCommit++;
        hits.hfCommitFiles += added.length;
        if (deleteCommit) hits.hfDelete++;
        if (config.hfCommitDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, config.hfCommitDelayMs));
        }
        return json(res, 200, { ok: true, added, deleted });
      }
      // Lot LFS : POST /datasets/<repo>.git/info/lfs/objects/batch
      const batchMatch = /^\/hf\/datasets\/([^/]+\/[^/]+)\.git\/info\/lfs\/objects\/batch$/.exec(pathname);
      if (batchMatch && hfMethod === "POST") {
        const body = await readBody(req);
        if (!hfAuthOk()) return json(res, 401, { error: "Invalid username or password." });
        let data = {};
        try {
          data = JSON.parse(body.toString("utf8") || "{}");
        } catch {}
        hits.hfLfsBatch++;
        const objects = (Array.isArray(data.objects) ? data.objects : []).map((object) => ({
          oid: String(object?.oid || ""),
          size: Number(object?.size) || 0,
          actions: {
            upload: {
              href: `http://127.0.0.1:${PORT}/hf/lfs-upload/${encodeURIComponent(String(object?.oid || ""))}`,
              header: { "x-mock-lfs": "1" },
            },
          },
        }));
        return json(res, 200, { transfer: "basic", objects });
      }
      // Envoi d'un objet LFS : PUT /lfs-upload/<oid>
      const putMatch = /^\/hf\/lfs-upload\/([0-9a-f]+)$/.exec(pathname);
      if (putMatch && hfMethod === "PUT") {
        const body = await readBody(req);
        hfLfs.set(putMatch[1], { bytes: body });
        hits.hfLfsPut++;
        const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
        res.writeHead(200, { ETag: etag, "Content-Length": 0 });
        return res.end();
      }
      // Lecture : GET /datasets/<repo>/resolve/main/<chemin> (Bearer obligatoire)
      const resolveMatch = /^\/hf\/datasets\/([^/]+\/[^/]+)\/resolve\/main\/(.+)$/.exec(pathname);
      if (resolveMatch && (hfMethod === "GET" || hfMethod === "HEAD")) {
        if (!hfAuthOk()) return json(res, 401, { error: "Invalid username or password." });
        hits.hfResolve++;
        if (config.hfResolveFail) return json(res, 500, { error: "simulated resolve failure" });
        const hfPath = decodeURIComponent(resolveMatch[2]);
        const entry = hfFiles.get(hfPath);
        if (!entry) return json(res, 404, { error: "Entry not found" });
        const bytes = entry.bytes;
        const total = bytes.length;
        const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
        const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (rangeMatch) {
          hits.hfRange++;
          const start = rangeMatch[1] === "" ? Math.max(0, total - Number(rangeMatch[2] || 0)) : Number(rangeMatch[1]);
          const end = rangeMatch[1] === "" || rangeMatch[2] === "" ? total - 1 : Number(rangeMatch[2]);
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
            res.writeHead(416, {
              "Content-Type": "application/json",
              "Content-Range": `bytes */${total}`,
            });
            return res.end(JSON.stringify({ error: "invalid range" }));
          }
          const stop = Math.min(end, total - 1);
          const part = bytes.subarray(start, stop + 1);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Length": part.length,
            "Content-Range": `bytes ${start}-${stop}/${total}`,
            "Accept-Ranges": "bytes",
            "x-mock-hf": "1",
          });
          return res.end(hfMethod === "HEAD" ? undefined : part);
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": total,
          "Accept-Ranges": "bytes",
          "x-mock-hf": "1",
        });
        return res.end(hfMethod === "HEAD" ? undefined : bytes);
      }
    }

    return text(res, 404, `Route mock inconnue : ${req.method} ${pathname}`);
  } catch (err) {
    return json(res, 500, { error: err.message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`MOCK_READY http://127.0.0.1:${PORT}`);
});
