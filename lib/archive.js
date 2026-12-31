// Sauvegarde et restauration d'un contenu : archive ZIP avec la playlist
// master.m3u8, la clé enc.key, job.json et la liste des segments envoyés.
// Les segments .ts restent sur TikTok : à l'import, les images sont retrouvées
// dans la bibliothèque du compte par leur nom et leur file_id.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { config } from "./config.js";
import { getJob, removeJob, UUID_RE } from "./jobs.js";
import { validateWorkerPlaylist } from "./playlist.js";
import { isHfPath } from "./huggingface.js";
import {
  isAdSiteCdnUrl,
  listLibrary,
  listLibraryCached,
  lookupLibraryImages,
  webUriFromImageUrl,
} from "./tiktok.js";

const ARCHIVE_FORMAT = "tkcdn-backup";
const ARCHIVE_VERSION = 1;
export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 500;
// Copie du jeton public stable rangée avec le contenu (outputs/<id>/public-token).
// Ce module est aussi embarqué dans le paquet worker : aucune dépendance à
// lib/media.js (ffmpeg-static, magasin des médias).
const ITEM_TOKEN_FILENAME = "public-token";
const PUBLIC_TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;

function readContentPublicToken(contentId) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id)) return null;
  try {
    const token = fs
      .readFileSync(path.join(config.outputsDir, id, ITEM_TOKEN_FILENAME), "utf8")
      .trim();
    if (PUBLIC_TOKEN_RE.test(token)) return token;
  } catch {
    // copie absente : on essaie le magasin des médias
  }
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(config.dataDir, "data", "media.json"), "utf8")
    );
    for (const space of Object.values(raw?.users || {})) {
      const entry = space?.items?.[id];
      const token = typeof entry?.publicToken === "string" ? entry.publicToken.trim() : "";
      if (PUBLIC_TOKEN_RE.test(token)) return token;
    }
  } catch {
    // magasin absent ou illisible
  }
  return null;
}

function archiveError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.userMessage = message;
  return error;
}

// ---------- ZIP minimal (méthode 0 ou 8, sans ZIP64) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day =
    (((date.getFullYear() - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { time, date: day };
}

// Écrit un ZIP entrée par entrée : chaque fichier est compressé tout de suite et
// sa version brute peut être libérée. Le pic mémoire reste proche de la taille
// du ZIP final au lieu de garder tous les fichiers d'origine en attente.
export function createZipWriter() {
  const { time, date } = dosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let centralSize = 0;
  let count = 0;

  function add(entryName, entryData) {
    const nameBuf = Buffer.from(String(entryName), "utf8");
    const raw = Buffer.isBuffer(entryData) ? entryData : Buffer.from(entryData, "utf8");
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // noms en UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    centralSize += central.length + nameBuf.length;
    offset += local.length + nameBuf.length + compressed.length;
    count++;
  }

  function finish() {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(count & 0xffff, 8);
    end.writeUInt16LE(count & 0xffff, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, ...centralParts, end]);
  }

  // Taille qu'aura le ZIP si on l'arrête maintenant : sert à arrêter tôt un
  // envoi trop volumineux.
  function size() {
    return offset + centralSize + 22;
  }

  return { add, finish, size };
}

export function createZip(entries) {
  const writer = createZipWriter();
  for (const entry of entries) writer.add(entry.name, entry.data);
  return writer.finish();
}

function cleanEntryName(name) {
  const normalized = String(name || "").replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === ".." || part === "")) return null;
  return normalized;
}

export function readZip(buffer, limits = {}) {
  const maxEntries = Number.isFinite(limits.maxEntries) ? limits.maxEntries : MAX_ENTRIES;
  const maxBytes = Number.isFinite(limits.maxBytes) ? limits.maxBytes : MAX_UNZIPPED_BYTES;
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw archiveError("Archive invalide : ce fichier n'est pas un ZIP lisible.");
  }
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 0xffff - 22);
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw archiveError("Archive invalide : ce fichier n'est pas un ZIP lisible.");

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount > maxEntries) throw archiveError("Archive invalide : trop de fichiers.");
  if (cdOffset + cdSize > buffer.length) {
    throw archiveError("Archive invalide ou tronquée.");
  }

  const entries = [];
  let ptr = cdOffset;
  let total = 0;
  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > buffer.length || buffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw archiveError("Archive invalide : répertoire central illisible.");
    }
    const method = buffer.readUInt16LE(ptr + 10);
    const crc = buffer.readUInt32LE(ptr + 16);
    const csize = buffer.readUInt32LE(ptr + 20);
    const usize = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOffset = buffer.readUInt32LE(ptr + 42);
    const rawName = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/")) continue; // dossier
    const name = cleanEntryName(rawName);
    if (!name) throw archiveError(`Archive invalide : chemin de fichier refusé (${rawName}).`);
    // Lecture ciblée : les entrées non demandées ne sont ni décompressées ni
    // comptées (utile pour ne lire que workers.json ou quelques couvertures).
    if (typeof limits.filter === "function" && !limits.filter(name)) continue;

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw archiveError(`Archive invalide : en-tête illisible pour ${name}.`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + csize > buffer.length) {
      throw archiveError(`Archive invalide : données manquantes pour ${name}.`);
    }
    const compressed = buffer.subarray(dataStart, dataStart + csize);
    // Borne AVANT décompression : une bombe ZIP (petit fichier qui gonfle à
    // plusieurs Go) ne doit jamais être décompressée en mémoire.
    const remaining = maxBytes - total;
    if (!Number.isFinite(usize) || usize > remaining) {
      throw archiveError("Archive trop volumineuse une fois décompressée.");
    }
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressed, {
          maxOutputLength: Math.max(1, remaining),
        });
      } catch (err) {
        if (
          err?.code === "ERR_BUFFER_TOO_LARGE" ||
          /larger than|Cannot create a Buffer|maxOutputLength/i.test(String(err?.message || ""))
        ) {
          throw archiveError("Archive trop volumineuse une fois décompressée.");
        }
        throw archiveError(`Archive corrompue : ${name} ne peut pas être décompressé.`);
      }
    } else {
      throw archiveError(`Archive invalide : compression non prise en charge (méthode ${method}).`);
    }
    if (data.length !== usize || crc32(data) !== crc) {
      throw archiveError(`Archive corrompue : ${name} est illisible.`);
    }
    total += data.length;
    if (total > maxBytes) {
      throw archiveError("Archive trop volumineuse une fois décompressée.");
    }
    entries.push({ name, data });
  }
  return entries;
}

// ---------- Export ----------

function safeFilenamePart(value) {
  const base = String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  return base || "video";
}

const GUIDE_TEXT = `Sauvegarde TK-CDN
=================

Cette archive contient tout ce qui permet de relire une vidéo sur un autre serveur :
- master.m3u8 : la playlist HLS ;
- enc.key : la clé AES-128 qui déchiffre les segments ;
- job.json : les métadonnées et la liste des segments envoyés ;
- segments.json : la liste lisible des segments avec leurs liens TikTok.

Les segments .ts restent sur TikTok : ils ne sont pas dans l'archive (sauf si
une archive manuelle contient des fichiers seg_XXXXX.ts, qui sont alors lus
sans TikTok). Les liens signés (ibyteimg) expirent après environ 24 h. Pour
réimporter l'archive sur un autre serveur, les images sont d'abord recherchées
dans la bibliothèque TikTok du compte par leur nom et leur file_id (le web_uri
TikTok peut contenir « / » et « . »). La recherche dans la bibliothèque est un
enrichissement : si une image est introuvable (mauvais compte, image supprimée,
archive ancienne sans web_uri), le contenu est quand même restauré avec les
références de l'archive (nom, file_id, lien) et un avertissement clair. La
lecture nécessite ensuite que les images des segments soient présentes dans la
bibliothèque TikTok du compte configuré ; sinon le player indique le nombre de
segments manquants, un exemple et la raison.

Garde cette archive en sécurité : elle contient la clé de déchiffrement.
Si Dropbox est configuré sur le serveur, une copie de cette archive y est aussi
envoyée automatiquement dans /tk-cdn/<identifiant>.zip.
Clique sur « Importer une archive » dans l'onglet Contenus du nouveau serveur
pour restaurer le contenu.
`;

// Construit le ZIP de sauvegarde pour une ou plusieurs vidéos terminées.
export async function buildBackupArchive(ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw archiveError("Aucun contenu à exporter.", 400);
  }
  if (ids.length > 50) throw archiveError("Trop de contenus à exporter (50 maximum).", 400);

  const jobs = [];
  for (const rawId of ids) {
    const id = String(rawId || "").toLowerCase();
    if (!UUID_RE.test(id)) throw archiveError("Identifiant de contenu invalide.", 400);
    const job = getJob(id);
    if (!job) throw archiveError("Contenu introuvable sur ce serveur (archive TikTok ou contenu supprimé).", 404);
    if (job.status !== "done") {
      throw archiveError(
        `Le contenu « ${job.name || id.slice(0, 8)} » n'est pas terminé : seul un contenu prêt à lire peut être exporté.`,
        409
      );
    }
    const jobDir = path.join(config.outputsDir, id);
    const masterPath = path.join(jobDir, "master.m3u8");
    const keyPath = path.join(jobDir, "enc.key");
    if (!fs.existsSync(masterPath) || !fs.existsSync(keyPath)) {
      throw archiveError(
        `Fichiers locaux incomplets pour « ${job.name || id.slice(0, 8)} » (master.m3u8 ou enc.key absent) : archive impossible.`,
        409
      );
    }
    jobs.push({ id, job, jobDir, masterPath, keyPath });
  }

  let byName = new Map();
  try {
    // Cache court partagé : un envoi Dropbox juste après la conversion réutilise
    // la bibliothèque déjà lue au lieu de relire toutes les pages TikTok.
    const images = await listLibraryCached();
    byName = new Map(images.map((image) => [image.name, image]));
  } catch (err) {
    console.warn("[archive] bibliothèque TikTok indisponible :", err.message);
  }

  const entries = [];
  const manifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    createdAt: new Date().toISOString(),
    // Identifiant du compte TikTok d'origine : permet de signaler un mauvais
    // compte (cookie/org_id) à la restauration. Absent des anciennes archives.
    tiktokOrgId: config.tiktok.orgId || null,
    contents: [],
  };

  for (const { id, job, masterPath, keyPath } of jobs) {
    const [master, key] = await Promise.all([
      fsp.readFile(masterPath),
      fsp.readFile(keyPath),
    ]);
    const bundleById = new Map(
      (Array.isArray(job.bundles) ? job.bundles : []).map((bundle) => [bundle?.id, bundle])
    );
    const segments = (Array.isArray(job.segments) ? job.segments : []).map((segment) => {
      const image = byName.get(segment.name);
      const bundle = segment.bundle ? bundleById.get(segment.bundle) : null;
      return {
        segment: segment.segment,
        name: segment.name,
        fileId: segment.fileId || image?.fileId || null,
        webUri: segment.webUri || image?.webUri || null,
        url: image?.imageUrl || null,
        ...(segment.storage === "hf" && isHfPath(segment.hfPath)
          ? {
              storage: "hf",
              hfPath: segment.hfPath,
              ...(Number.isSafeInteger(segment.bytes) ? { bytes: segment.bytes } : {}),
            }
          : {}),
        ...(segment.bundle
          ? {
              storage: segment.storage || "adsite",
              bundle: segment.bundle,
              offset: segment.offset,
              length: segment.length,
              bundleUrl: bundle?.url || null,
            }
          : {}),
      };
    });

    // L'état « déjà envoyé » (job.dropbox) est conservé dans l'archive, sauf
    // l'état transitoire « sending » qui ne doit pas être restauré.
    const dropboxState =
      job.dropbox && typeof job.dropbox === "object" && job.dropbox.status !== "sending"
        ? job.dropbox
        : null;
    const archiveJob = {
      ...job,
      ...(dropboxState ? { dropbox: dropboxState } : {}),
      segments: segments.map((segment) => ({
        segment: segment.segment,
        name: segment.name,
        webUri: segment.webUri,
        fileId: segment.fileId,
        ...(segment.storage === "hf"
          ? {
              storage: "hf",
              hfPath: segment.hfPath,
              ...(Number.isSafeInteger(segment.bytes) ? { bytes: segment.bytes } : {}),
            }
          : {}),
        ...(segment.bundle
          ? {
              storage: segment.storage,
              bundle: segment.bundle,
              offset: segment.offset,
              length: segment.length,
            }
          : {}),
      })),
    };
    if (!dropboxState) delete archiveJob.dropbox;
    const segmentsDoc = {
      format: "tkcdn-segments",
      version: 1,
      contentId: id,
      exportedAt: new Date().toISOString(),
      note: "Les liens url (ibyteimg) expirent après environ 24 h. Pour relire sur un autre serveur, les images sont retrouvées dans la bibliothèque TikTok par leur nom (name) et leur file_id.",
      segments,
    };

    entries.push(
      { name: `${id}/job.json`, data: JSON.stringify(archiveJob, null, 2) },
      { name: `${id}/master.m3u8`, data: master },
      { name: `${id}/enc.key`, data: key },
      { name: `${id}/segments.json`, data: JSON.stringify(segmentsDoc, null, 2) }
    );
    // Le jeton public stable voyage avec le contenu : une restauration sur un
    // serveur vierge retrouve le même lien même si la sauvegarde d'état est
    // antérieure à la création du jeton.
    const publicToken = readContentPublicToken(id);
    if (publicToken) {
      entries.push({ name: `${id}/${ITEM_TOKEN_FILENAME}`, data: publicToken });
    }
    manifest.contents.push({
      id,
      name: job.name || `Vidéo ${id.slice(0, 8)}`,
      createdAt: job.createdAt || null,
      duration: Number.isFinite(job.duration) ? job.duration : null,
      segmentsTotal: segments.length,
    });
  }

  entries.unshift({ name: "manifest.json", data: JSON.stringify(manifest, null, 2) });
  entries.push({ name: "LISEZMOI.txt", data: GUIDE_TEXT });

  const buffer = createZip(entries);
  let filename;
  if (jobs.length === 1) {
    const { id, job } = jobs[0];
    filename = `tk-cdn-${safeFilenamePart(job.name)}-${id.slice(0, 8)}.zip`;
  } else {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    filename = `tk-cdn-archives-${stamp}.zip`;
  }
  return { buffer, filename, count: jobs.length };
}

// ---------- Import ----------

function extractContentRefs(files) {
  const manifestData = files.get("manifest.json");
  if (manifestData) {
    let manifest;
    try {
      manifest = JSON.parse(manifestData.toString("utf8"));
    } catch {
      throw archiveError("Archive invalide : manifest.json illisible.");
    }
    if (manifest?.format !== ARCHIVE_FORMAT || manifest?.version !== ARCHIVE_VERSION) {
      throw archiveError("Format d'archive non reconnu.");
    }
    const contents = Array.isArray(manifest.contents) ? manifest.contents : [];
    if (contents.length === 0) throw archiveError("Archive vide : aucun contenu.");
    return contents.map((content) => {
      const id = String(content?.id || "").toLowerCase();
      return { id, prefix: `${id}/` };
    });
  }

  if (files.has("job.json")) {
    return [{ id: null, prefix: "" }];
  }

  const ids = [
    ...new Set(
      [...files.keys()]
        .filter((name) => name.endsWith("/job.json"))
        .map((name) => name.slice(0, -"/job.json".length))
    ),
  ];
  if (ids.length === 0) {
    throw archiveError("Archive invalide : aucun contenu trouvé (job.json absent).");
  }
  return ids.map((id) => ({ id, prefix: `${id}/` }));
}

// Le web_uri TikTok contient souvent « / » et « . » (tos-cn-i-0813/abc.def).
// On refuse seulement les chemins vides, commençant par « / », avec « .. » ou « // ».
function validWebUri(value) {
  if (typeof value !== "string") return null;
  const uri = value.trim();
  if (!/^[A-Za-z0-9._~/-]{1,512}$/.test(uri)) return null;
  if (uri.startsWith("/") || uri.includes("//") || uri.split("/").includes("..")) return null;
  return uri;
}

function segmentNumber(value) {
  const match = /-?seg_(\d+)(?:\.ts)?$/i.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}

function expectedSegmentName(id, segmentFile) {
  return `${id}-${String(segmentFile).replace(/\.ts$/, "")}`;
}

function isBundleArchiveSegment(segment) {
  return Boolean(
    segment &&
      typeof segment.bundle === "string" &&
      /^bundle_\d{5}$/.test(segment.bundle) &&
      Number.isInteger(segment.offset) &&
      segment.offset >= 0 &&
      Number.isInteger(segment.length) &&
      segment.length > 0
  );
}

function readArchiveOrgId(files) {
  const manifestData = files.get("manifest.json");
  if (!manifestData) return null;
  try {
    const manifest = JSON.parse(manifestData.toString("utf8"));
    return typeof manifest?.tiktokOrgId === "string" && manifest.tiktokOrgId.trim()
      ? manifest.tiktokOrgId.trim()
      : null;
  } catch {
    return null;
  }
}

function readSegmentDoc(files, prefix) {
  const map = new Map();
  const data = files.get(`${prefix}segments.json`);
  if (!data) return map;
  try {
    const parsed = JSON.parse(data.toString("utf8"));
    const list = Array.isArray(parsed?.segments) ? parsed.segments : [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.segment === "string") map.set(`segment:${entry.segment}`, entry);
      if (typeof entry.name === "string") map.set(`name:${entry.name}`, entry);
    }
  } catch {
    // segments.json illisible : job.json reste la source de vérité
  }
  return map;
}

export function sanitizeArchiveBundles(bundles, jobId) {
  const id = String(jobId || "").toLowerCase();
  if (!UUID_RE.test(id)) throw archiveError("Identifiant de contenu invalide dans l'archive.");
  const safe = [];
  for (const bundle of Array.isArray(bundles) ? bundles : []) {
    if (!bundle || typeof bundle !== "object") continue;
    const bundleId = bundle.id;
    if (typeof bundleId !== "string" || !/^bundle_\d{5}$/.test(bundleId)) {
      throw archiveError("Bundle ad-site invalide dans l'archive.", 400);
    }
    if (typeof bundle.url !== "string" || !isAdSiteCdnUrl(bundle.url)) {
      throw archiveError("URL ad-site invalide ou hôte non autorisé dans l'archive.", 400);
    }
    const expiresAt = Number(bundle.expiresAt);
    const bytes = Number(bundle.bytes);
    const segmentCount = Number(bundle.segmentCount);
    const uploadedAt = Number(bundle.uploadedAt);
    safe.push({
      id: bundleId,
      name: `${id}-${bundleId}.image`,
      url: bundle.url,
      expiresAt: Number.isFinite(expiresAt) && expiresAt >= 0 ? Math.round(expiresAt) : 0,
      bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0,
      segmentCount: Number.isInteger(segmentCount) && segmentCount >= 0 ? segmentCount : 0,
      segments: Array.isArray(bundle.segments) ? bundle.segments.slice(0, 200) : [],
      uploadedAt: Number.isFinite(uploadedAt) ? uploadedAt : Date.now(),
    });
  }
  return safe;
}

async function restoreOne(ref, files, libraryIndex, options = {}) {
  const owner = typeof options === "string" ? options : options.owner || null;
  const allowOtherOwners = typeof options === "object" && Boolean(options.allowOtherOwners);
  const prefix = ref.prefix;
  const jobData = files.get(`${prefix}job.json`);
  if (!jobData) throw archiveError("Archive incomplète : job.json manquant.");
  let job;
  try {
    job = JSON.parse(jobData.toString("utf8"));
  } catch {
    throw archiveError("Archive invalide : job.json illisible.");
  }

  const id = String(job?.id || ref.id || "").toLowerCase();
  if (!UUID_RE.test(id)) throw archiveError("Identifiant de contenu invalide dans l'archive.");
  if (ref.id && id !== ref.id) {
    throw archiveError("L'identifiant du job.json ne correspond pas au dossier de l'archive.");
  }
  const jobDir = path.join(config.outputsDir, id);
  if (getJob(id) || fs.existsSync(jobDir)) {
    throw archiveError("Ce contenu existe déjà sur ce serveur : import annulé pour ce contenu.", 409);
  }

  const masterData = files.get(`${prefix}master.m3u8`);
  const keyData = files.get(`${prefix}enc.key`);
  if (!masterData || !keyData) {
    throw archiveError("Archive incomplète : master.m3u8 ou enc.key manquant.");
  }
  if (keyData.length !== 16) {
    throw archiveError("Clé AES invalide dans l'archive (16 octets attendus).");
  }
  if (typeof job.token !== "string" || !job.token) {
    throw archiveError("Jeton de lecture absent du job.json : playlist illisible.");
  }
  const SEGMENT_NAME_RE = /^seg_\d{5}\.ts$/;
  const rawSegments = Array.isArray(job.segments)
    ? job.segments.filter(
        (segment) =>
          segment && typeof segment.segment === "string" && SEGMENT_NAME_RE.test(segment.segment)
      )
    : [];
  if (rawSegments.length === 0) {
    throw archiveError("Aucun segment dans le job.json : contenu illisible.");
  }

  // Fichiers de segments .ts éventuellement rangés dans l'archive (archives
  // récentes ou manuelles) : ils permettent de lire sans la bibliothèque TikTok.
  const localSegmentEntries = new Map();
  for (const [entryName, data] of files) {
    if (!entryName.startsWith(prefix)) continue;
    const relative = entryName.slice(prefix.length);
    const match = /^(?:segments\/)?(seg_\d{5}\.ts)$/.exec(relative);
    if (match && !localSegmentEntries.has(match[1])) {
      localSegmentEntries.set(match[1], data);
    }
  }

  // La bibliothèque TikTok actuelle est un enrichissement : on part des index
  // déjà chargés, puis on cherche plus loin (au-delà de 1000 images) seulement
  // si des segments manquent. Une bibliothèque indisponible ne bloque pas.
  const byName = new Map(libraryIndex?.byName instanceof Map ? libraryIndex.byName : []);
  const byFileId = new Map(libraryIndex?.byFileId instanceof Map ? libraryIndex.byFileId : []);
  const byWebUri = new Map(libraryIndex?.byWebUri instanceof Map ? libraryIndex.byWebUri : []);
  const seed = Array.isArray(libraryIndex?.images) ? libraryIndex.images : null;
  let libraryAvailable = libraryIndex ? libraryIndex.available !== false : true;
  let libraryError = libraryIndex?.error || null;
  let lookupTruncated = Boolean(libraryIndex?.truncated);

  // segments.json (anciennes archives) contient parfois le lien signé et le
  // file_id qui manquent dans job.json : on s'en sert comme repli.
  const docs = readSegmentDoc(files, prefix);
  const bundles = rawSegments.map((segment) => {
    const expectedName = expectedSegmentName(id, segment.segment);
    const doc =
      docs.get(`segment:${segment.segment}`) ||
      docs.get(`name:${segment.name}`) ||
      docs.get(`name:${expectedName}`) ||
      null;
    const names = [];
    for (const candidate of [expectedName, segment.name, doc?.name]) {
      if (
        typeof candidate === "string" &&
        (candidate === expectedName || candidate.startsWith(`${id}-seg_`)) &&
        !names.includes(candidate)
      ) {
        names.push(candidate);
      }
    }
    let webUri = validWebUri(segment.webUri) || validWebUri(doc?.webUri);
    if (!webUri) {
      webUri =
        validWebUri(webUriFromImageUrl(segment.url)) ||
        validWebUri(webUriFromImageUrl(doc?.url));
    }
    const rawFileId = segment.fileId ?? doc?.fileId;
    const fileId = rawFileId != null && String(rawFileId).trim() ? String(rawFileId).trim() : null;
    const hfPath = isHfPath(segment.hfPath)
      ? segment.hfPath
      : isHfPath(doc?.hfPath)
        ? doc.hfPath
        : null;
    return {
      segment,
      expectedName,
      names,
      webUri,
      fileId,
      hfPath,
      hfBytes: Number.isSafeInteger(segment.bytes) ? segment.bytes : null,
      number: segmentNumber(segment.segment),
      bundled: isBundleArchiveSegment(segment),
    };
  });

  // Une image n'est rattachée à ce contenu que si son nom porte l'identifiant
  // de CE contenu (ou le numéro exact de segment) : un fichier d'archive
  // falsifié ne peut pas pointer sur l'image d'un autre contenu.
  const ownedImage = (bundle, image) => {
    if (!image) return false;
    const name = String(image.name || "");
    if (name === bundle.expectedName) return true;
    if (!name.startsWith(`${id}-seg_`)) return false;
    if (bundle.number == null) return false;
    return segmentNumber(name) === bundle.number;
  };
  const findImage = (bundle) => {
    for (const name of bundle.names) {
      const image = byName.get(name);
      if (ownedImage(bundle, image)) return image;
    }
    if (bundle.fileId) {
      const image = byFileId.get(bundle.fileId);
      if (ownedImage(bundle, image)) return image;
    }
    if (bundle.webUri) {
      const image = byWebUri.get(bundle.webUri);
      if (ownedImage(bundle, image)) return image;
    }
    return null;
  };

  if (bundles.some((bundle) => !bundle.bundled && !bundle.hfPath && !findImage(bundle)) && libraryAvailable) {
    const names = [];
    const fileIds = [];
    const webUris = [];
    for (const bundle of bundles) {
      const candidateName = bundle.names[0] || bundle.expectedName;
      if (candidateName && !names.includes(candidateName)) names.push(candidateName);
      if (bundle.fileId && !fileIds.includes(bundle.fileId)) fileIds.push(bundle.fileId);
      if (bundle.webUri && !webUris.includes(bundle.webUri)) webUris.push(bundle.webUri);
    }
    try {
      const extra = await lookupLibraryImages({ names, fileIds, webUris, seed });
      for (const [key, value] of extra.byName) if (!byName.has(key)) byName.set(key, value);
      for (const [key, value] of extra.byFileId) if (!byFileId.has(key)) byFileId.set(key, value);
      for (const [key, value] of extra.byWebUri) if (!byWebUri.has(key)) byWebUri.set(key, value);
      if (extra.truncated) lookupTruncated = true;
    } catch (err) {
      libraryError = libraryError || err.userMessage || err.message || "erreur TikTok";
    }
  }

  let libraryFound = 0;
  let libraryMatched = 0;
  let matchedWithoutUri = 0;
  let archiveFallback = 0;
  let localSegments = 0;
  let withoutUri = 0;
  let conflicts = 0;
  const segments = bundles.map((bundle) => {
    if (bundle.hfPath) {
      // Segment chiffré stocké sur Hugging Face : aucune image TikTok à
      // chercher, on garde son chemin neutre pour la lecture via tk-cdn.
      return {
        segment: bundle.segment.segment,
        name: bundle.segment.name || bundle.expectedName,
        webUri: null,
        fileId: null,
        storage: "hf",
        hfPath: bundle.hfPath,
        ...(Number.isSafeInteger(bundle.hfBytes) && bundle.hfBytes > 0
          ? { bytes: bundle.hfBytes }
          : {}),
      };
    }
    if (bundle.bundled) {
      // Segment dans un fichier .image ad-site : aucune image Creative à
      // chercher, on garde sa plage #EXT-X-BYTERANGE et son bundle.
      return {
        segment: bundle.segment.segment,
        name: bundle.segment.name || bundle.expectedName,
        webUri: null,
        fileId: null,
        storage: bundle.segment.storage || "adsite",
        bundle: bundle.segment.bundle,
        offset: bundle.segment.offset,
        length: bundle.segment.length,
      };
    }
    const image = findImage(bundle);
    const hasLocalFile = localSegmentEntries.has(String(bundle.segment.segment));
    if (hasLocalFile) localSegments++;
    let webUri = null;
    let fileId = bundle.fileId;
    const acceptArchiveFallback = () => {
      // Refuse un web_uri de l'archive s'il appartient dans la bibliothèque à
      // un autre contenu (archive falsifiée).
      const knownByUri = bundle.webUri ? byWebUri.get(bundle.webUri) : null;
      if (knownByUri && !ownedImage(bundle, knownByUri)) {
        conflicts++;
        return false;
      }
      if (bundle.webUri) {
        archiveFallback++;
        webUri = bundle.webUri;
        return true;
      }
      return false;
    };
    if (image) {
      libraryFound++;
      const imageUri =
        validWebUri(image.webUri) || validWebUri(webUriFromImageUrl(image.imageUrl));
      fileId = image.fileId != null ? String(image.fileId) : fileId;
      if (imageUri) {
        libraryMatched++;
        webUri = imageUri;
      } else if (bundle.webUri) {
        // Image trouvée mais TikTok n'a pas fourni d'URL exploitable : on
        // garde le web_uri de l'archive s'il est sûr.
        if (!acceptArchiveFallback()) matchedWithoutUri++;
      } else {
        matchedWithoutUri++;
      }
    } else {
      const knownByUri = bundle.webUri ? byWebUri.get(bundle.webUri) : null;
      const knownByFile = bundle.fileId ? byFileId.get(bundle.fileId) : null;
      const conflict =
        (knownByUri && !ownedImage(bundle, knownByUri)) ||
        (knownByFile && !ownedImage(bundle, knownByFile));
      if (conflict) {
        conflicts++;
        webUri = null;
        fileId = null;
      } else if (bundle.webUri) {
        archiveFallback++;
        webUri = bundle.webUri;
      }
    }
    if (!webUri && !hasLocalFile) withoutUri++;
    return {
      segment: bundle.segment.segment,
      name: bundle.expectedName,
      webUri,
      fileId: fileId || null,
    };
  });

  // Une playlist importée ne doit pas pouvoir injecter de clé ou d'URL externe
  // dans les lecteurs : même validation stricte que pour les workers.
  const playlistError = validateWorkerPlaylist(masterData.toString("utf8"), {
    id,
    token: job.token,
    segments,
  });
  if (playlistError) {
    throw archiveError(`Playlist invalide dans l'archive : ${playlistError}`, 400);
  }

  // Le propriétaire enregistré dans l'archive est conservé (sauvegarde d'un
  // autre serveur). Un utilisateur ne peut pas s'approprier l'archive d'un autre.
  let jobOwner = typeof job.owner === "string" && job.owner ? job.owner : null;
  if (!jobOwner) {
    jobOwner = owner || config.admin?.user || null;
  } else if (owner && jobOwner !== owner && !allowOtherOwners) {
    throw archiveError(
      "Cette archive appartient à un autre compte : seul son propriétaire ou l'administrateur peut l'importer.",
      403
    );
  }

  // Les bundles ad-site d'une archive ne peuvent pointer que vers un CDN
  // TikTok ad-site autorisé : une archive falsifiée ne doit pas pouvoir faire
  // charger une URL HTTPS arbitraire aux lecteurs (injection de playlist).
  const safeBundles = sanitizeArchiveBundles(job.bundles, id);
  const missingFromLibrary =
    bundles.filter((bundle) => !bundle.bundled && !bundle.hfPath).length - libraryFound;
  const restored = {
    ...job,
    id,
    bundles: safeBundles,
    owner: jobOwner,
    origin: "local",
    status: "done",
    stage: "done",
    error: null,
    retry: null,
    playerUrl: `/player.html?job=${id}`,
    segments,
    segmentsTotal: segments.length,
    segmentsGenerated: segments.length,
    segmentsUploaded: segments.length,
    finishedAt: job.finishedAt || Date.now(),
    importedAt: Date.now(),
    restoreInfo: {
      restoredAt: Date.now(),
      libraryAvailable: Boolean(libraryAvailable),
      libraryError: libraryError || null,
      libraryFound,
      libraryMatched,
      matchedWithoutUri,
      archiveFallback,
      localSegments,
      archiveSegmentFiles: localSegmentEntries.size,
      segmentsMissingFromLibrary: missingFromLibrary,
      segmentsWithoutUri: withoutUri,
      conflicts,
      lookupTruncated: Boolean(lookupTruncated),
    },
  };

  let created = false;
  try {
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    created = true;
    await fsp.writeFile(path.join(jobDir, "enc.key"), keyData, { mode: 0o600 });
    await fsp.writeFile(path.join(jobDir, "master.m3u8"), masterData, { mode: 0o600 });
    await fsp.writeFile(path.join(jobDir, "job.json"), JSON.stringify(restored, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    for (const [fileName, segmentData] of localSegmentEntries) {
      await fsp.writeFile(path.join(jobDir, fileName), segmentData, { mode: 0o600 });
    }
    const publicTokenEntry = files.get(`${prefix}${ITEM_TOKEN_FILENAME}`);
    if (publicTokenEntry && publicTokenEntry.length <= 128) {
      const token = publicTokenEntry.toString("utf8").trim();
      if (PUBLIC_TOKEN_RE.test(token)) {
        await fsp.writeFile(path.join(jobDir, ITEM_TOKEN_FILENAME), token, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }
  } catch (err) {
    if (created) await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    throw archiveError(`Impossible d'écrire le contenu restauré : ${err.message}`, 500);
  }

  removeJob(id);
  getJob(id);
  return {
    id,
    name: restored.name || `Vidéo ${id.slice(0, 8)}`,
    owner: jobOwner,
    segmentsTotal: segments.length,
    missingSegments: missingFromLibrary,
    segmentsWithUri: segments.length - withoutUri,
    segmentsWithoutUri: withoutUri,
    archiveFallback,
    libraryFound,
    libraryMatched,
    matchedWithoutUri,
    localSegments,
    archiveSegmentFiles: localSegmentEntries.size,
    conflicts,
    libraryAvailable: Boolean(libraryAvailable),
    libraryError: libraryError || null,
    lookupTruncated: Boolean(lookupTruncated),
  };
}

// Lit l'archive et restaure chaque contenu dans outputs/<id>/. La recherche
// dans la bibliothèque TikTok actuelle est optionnelle : si elle échoue ou ne
// trouve pas les images, le contenu est restauré depuis l'archive avec un
// avertissement clair. La lecture retrouve ensuite les images si elles sont
// présentes dans le compte TikTok configuré.
export async function importBackupArchive(zipBuffer, libraryIndex = null, owner = null, options = {}) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw archiveError("Archive vide ou illisible.", 400);
  }
  if (zipBuffer.length > MAX_ARCHIVE_BYTES) {
    throw archiveError("Archive trop volumineuse (10 Mo maximum).", 413);
  }
  let entries;
  try {
    entries = readZip(zipBuffer);
  } catch (err) {
    throw archiveError(err.userMessage || err.message, err.statusCode || 400);
  }
  const files = new Map(entries.map((entry) => [entry.name, entry.data]));
  const refs = extractContentRefs(files);
  const warnings = [];

  // Index de la bibliothèque TikTok : chargé une seule fois pour un import
  // multiple (récupération depuis Dropbox), sinon chargé ici. Un échec TikTok
  // n'empêche jamais l'import : l'archive contient ses propres références.
  let byName;
  let byFileId;
  let byWebUri;
  let libraryImages = null;
  let libraryAvailable = true;
  let libraryError = null;
  if (libraryIndex?.byName instanceof Map && libraryIndex?.byFileId instanceof Map) {
    byName = new Map(libraryIndex.byName);
    byFileId = new Map(libraryIndex.byFileId);
    byWebUri = new Map(libraryIndex.byWebUri instanceof Map ? libraryIndex.byWebUri : []);
    if (Array.isArray(libraryIndex.images)) libraryImages = libraryIndex.images;
    else if (libraryIndex.images === null) libraryImages = null;
    else libraryImages = [...byName.values()];
    libraryAvailable = libraryIndex.available !== false;
    libraryError = libraryIndex.error || null;
  } else {
    try {
      libraryImages = await listLibrary();
      byName = new Map(libraryImages.map((image) => [image.name, image]));
      byFileId = new Map(libraryImages.map((image) => [String(image.fileId), image]));
      byWebUri = new Map(
        libraryImages
          .filter((image) => image.webUri)
          .map((image) => [String(image.webUri), image])
      );
    } catch (err) {
      libraryImages = [];
      byName = new Map();
      byFileId = new Map();
      byWebUri = new Map();
      libraryAvailable = false;
      libraryError = err.userMessage || err.message || "erreur TikTok";
    }
  }

  const manifestOrgId = readArchiveOrgId(files);
  if (manifestOrgId && config.tiktok.orgId && manifestOrgId !== config.tiktok.orgId) {
    warnings.push(
      "Cette archive a été créée avec un autre compte TikTok (TIKTOK_ORG_ID différent de celui configuré sur ce serveur). Vérifie TIKTOK_ORG_ID et TIKTOK_COOKIE si des images manquent. Les contenus sont restaurés depuis l'archive."
    );
  }

  const index = {
    byName,
    byFileId,
    byWebUri,
    images: libraryImages,
    available: libraryAvailable,
    error: libraryError,
    truncated: Boolean(libraryIndex?.truncated),
  };
  const imported = [];
  const failed = [];
  let libraryMatchedTotal = 0;
  let archiveSegmentsTotal = 0;
  for (const ref of refs) {
    try {
      const result = await restoreOne(ref, files, index, {
        owner,
        allowOtherOwners: Boolean(options.allowOtherOwners),
      });
      imported.push(result);
      libraryMatchedTotal += result.libraryMatched;
      archiveSegmentsTotal += result.segmentsTotal;
      const lowLibrary = `Vérifie que TIKTOK_ORG_ID et TIKTOK_COOKIE pointent sur le compte TikTok d'origine ou que le cookie est valide, puis recharge la lecture.`;
      if (result.libraryFound === 0 && result.localSegments < result.segmentsTotal) {
        const reason = result.libraryError
          ? `Bibliothèque TikTok indisponible (${result.libraryError})`
          : result.libraryAvailable
            ? `aucune des ${result.segmentsTotal} image(s) de ce contenu n'est présente dans la bibliothèque TikTok actuelle`
            : `bibliothèque TikTok inaccessible`;
        warnings.push(
          `« ${result.name} » : ${reason}. ${lowLibrary} Contenu restauré depuis l'archive.`
        );
      } else {
        if (result.matchedWithoutUri > 0) {
          warnings.push(
            `« ${result.name} » : ${result.matchedWithoutUri} image(s) trouvée(s) dans la bibliothèque TikTok mais sans lien web_uri exploitable (TikTok n'a pas renvoyé d'URL d'image).`
          );
        }
        if (result.missingSegments > 0 && result.segmentsWithoutUri > 0) {
          warnings.push(
            `« ${result.name} » : ${result.missingSegments} segment(s) introuvable(s) dans la bibliothèque TikTok actuelle, restauré(s) avec les références de l'archive.`
          );
        }
      }
      if (result.localSegments > 0) {
        warnings.push(
          `« ${result.name} » : ${result.localSegments} segment(s) restauré(s) avec les fichiers .ts de l'archive : lecture possible sans la bibliothèque TikTok.`
        );
      }
      if (result.archiveFallback > 0) {
        warnings.push(
          `« ${result.name} » : ${result.archiveFallback} segment(s) rattaché(s) aux références de l'archive (web_uri/lien), absents de la bibliothèque TikTok actuelle.`
        );
      }
      if (result.segmentsWithoutUri > 0) {
        const archiveNote =
          result.archiveSegmentFiles === 0
            ? ` L'archive ne contient pas les fichiers vidéo des segments (seulement playlist, clé et métadonnées) : la lecture dépend des images TikTok.`
            : "";
        warnings.push(
          `« ${result.name} » : ${result.segmentsWithoutUri} segment(s) restauré(s) sans identifiant d'image (web_uri). La lecture les recherchera par nom/file_id dans la bibliothèque TikTok ; si l'image a disparu, la vidéo ne pourra pas être lue.${archiveNote}`
        );
      }
      if (result.conflicts > 0) {
        warnings.push(
          `« ${result.name} » : ${result.conflicts} segment(s) de l'archive pointaient vers une image d'un autre contenu et ont été ignorés.`
        );
      }
      if (result.lookupTruncated) {
        warnings.push(
          `« ${result.name} » : recherche dans la bibliothèque TikTok arrêtée à la limite de pagination ; certains segments peuvent utiliser les références de l'archive.`
        );
      }
    } catch (err) {
      failed.push({
        id: ref.id || null,
        statusCode: Number.isFinite(err.statusCode) ? err.statusCode : null,
        error: err.userMessage || err.message,
      });
    }
  }

  if (imported.length === 0) {
    const error = archiveError(
      failed[0]?.error || "Aucun contenu importé.",
      Number.isFinite(failed[0]?.statusCode) ? failed[0].statusCode : 400
    );
    error.failed = failed;
    throw error;
  }
  return {
    imported,
    failed,
    warnings,
    libraryAvailable,
    libraryError,
    libraryMatchedTotal,
    archiveSegmentsTotal,
  };
}
