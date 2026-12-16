// Rangement des médias par compte utilisateur : dossiers (avec sous-dossiers),
// dossier de destination, description, corbeille et couverture.
// Les données sont dans <DATA_DIR>/data/media.json, isolées par utilisateur.
// Les fichiers vidéo et la clé restent dans outputs/<id>/ (aucun déplacement).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import { config } from "./config.js";

const FFMPEG = config.ffmpegPath || ffmpegStatic;
const MEDIA_DIR = path.join(config.dataDir, "data");
const MEDIA_FILE = path.join(MEDIA_DIR, "media.json");
const COVER_FILENAME = "cover.jpg";
const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_NAME = 60;
const MAX_DESCRIPTION = 2000;
const MAX_TITLE = 120;
const DEFAULT_FOLDERS = ["Film", "Série"];

let cache = { mtimeMs: null, data: null };

export class MediaError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
    this.userMessage = message;
  }
}

function emptyStore() {
  return { version: 1, users: {} };
}

function readStore() {
  try {
    const stat = fs.statSync(MEDIA_FILE);
    if (cache.data && cache.mtimeMs === stat.mtimeMs) return cache.data;
    const raw = JSON.parse(fs.readFileSync(MEDIA_FILE, "utf8"));
    const data =
      raw && typeof raw === "object" && raw.users && typeof raw.users === "object"
        ? raw
        : emptyStore();
    cache = { mtimeMs: stat.mtimeMs, data };
    return data;
  } catch {
    cache = { mtimeMs: null, data: emptyStore() };
    return cache.data;
  }
}

function writeStore(data) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const tmp = `${MEDIA_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, MEDIA_FILE);
    const stat = fs.statSync(MEDIA_FILE);
    cache = { mtimeMs: stat.mtimeMs, data };
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // fichier temporaire déjà absent
    }
    throw err;
  }
}

function newId() {
  return crypto.randomUUID();
}

function normalizeUserSpace(user) {
  if (!user || typeof user !== "object") return null;
  if (!Array.isArray(user.folders)) user.folders = [];
  if (!user.items || typeof user.items !== "object") user.items = {};
  user.folders = user.folders.filter(
    (folder) =>
      folder && typeof folder.id === "string" && typeof folder.name === "string" && folder.name.trim()
  );
  return user;
}

// Crée l'espace d'un compte au premier accès, avec deux dossiers par défaut.
// Si l'utilisateur supprime ensuite ces dossiers, ils ne sont pas recréés.
export function ensureUserSpace(username) {
  const name = String(username || "");
  if (!name) throw new MediaError("Connexion requise.", 401);
  const store = readStore();
  let user = normalizeUserSpace(store.users[name]);
  let changed = false;
  if (!user) {
    const now = Date.now();
    user = {
      seeded: true,
      folders: DEFAULT_FOLDERS.map((folderName, index) => ({
        id: newId(),
        name: folderName,
        parentId: null,
        createdAt: now + index,
      })),
      items: {},
    };
    store.users[name] = user;
    changed = true;
  } else if (!user.seeded) {
    const now = Date.now();
    user.folders.push(
      ...DEFAULT_FOLDERS.map((folderName, index) => ({
        id: newId(),
        name: folderName,
        parentId: null,
        createdAt: now + index,
      }))
    );
    user.seeded = true;
    changed = true;
  }
  if (changed) writeStore(store);
  return { store, user };
}

export function getMediaState(username) {
  const { user } = ensureUserSpace(username);
  return {
    folders: user.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId || null,
      createdAt: folder.createdAt || null,
    })),
    items: { ...user.items },
  };
}

function cleanFolderName(raw) {
  const name = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!name) throw new MediaError("Le nom du dossier ne peut pas être vide.", 400);
  if (name.length > MAX_FOLDER_NAME) {
    throw new MediaError(`Le nom du dossier doit contenir ${MAX_FOLDER_NAME} caractères maximum.`, 400);
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new MediaError("Le nom du dossier contient des caractères interdits.", 400);
  }
  return name;
}

function folderDepth(folders, folderId) {
  let depth = 0;
  let current = folderId;
  const seen = new Set();
  while (current) {
    if (seen.has(current)) break;
    seen.add(current);
    const folder = folders.find((entry) => entry.id === current);
    if (!folder) break;
    depth++;
    current = folder.parentId || null;
  }
  return depth;
}

function siblingNameTaken(folders, parentId, name, exceptId = null) {
  const target = name.toLocaleLowerCase("fr");
  return folders.some(
    (folder) =>
      folder.id !== exceptId &&
      (folder.parentId || null) === (parentId || null) &&
      folder.name.toLocaleLowerCase("fr") === target
  );
}

export function createFolder(username, { name: rawName, parentId = null } = {}) {
  const { store, user } = ensureUserSpace(username);
  const name = cleanFolderName(rawName);
  let parent = null;
  if (parentId != null && parentId !== "") {
    parent = user.folders.find((folder) => folder.id === parentId);
    if (!parent) throw new MediaError("Dossier parent introuvable.", 404);
    if (folderDepth(user.folders, parent.id) >= MAX_FOLDER_DEPTH) {
      throw new MediaError(`Maximum ${MAX_FOLDER_DEPTH} niveaux de dossiers.`, 400);
    }
  }
  const cleanParentId = parent ? parent.id : null;
  if (siblingNameTaken(user.folders, cleanParentId, name)) {
    throw new MediaError("Un dossier porte déjà ce nom à cet endroit.", 409);
  }
  const folder = { id: newId(), name, parentId: cleanParentId, createdAt: Date.now() };
  user.folders.push(folder);
  writeStore(store);
  return folder;
}

export function renameFolder(username, folderId, rawName) {
  const { store, user } = ensureUserSpace(username);
  const folder = user.folders.find((entry) => entry.id === folderId);
  if (!folder) throw new MediaError("Dossier introuvable.", 404);
  const name = cleanFolderName(rawName);
  if (siblingNameTaken(user.folders, folder.parentId || null, name, folder.id)) {
    throw new MediaError("Un dossier porte déjà ce nom à cet endroit.", 409);
  }
  folder.name = name;
  writeStore(store);
  return { id: folder.id, name: folder.name, parentId: folder.parentId || null };
}

function collectDescendantIds(folders, rootId) {
  const ids = new Set([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const folder of folders) {
      if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
        ids.add(folder.id);
        added = true;
      }
    }
  }
  return ids;
}

// Supprime un dossier et ses sous-dossiers. Les contenus ne sont jamais
// supprimés ici : ils vont dans « Sans dossier » (mode unfile) ou à la
// corbeille (mode trash, réversible).
export function deleteFolder(username, folderId, mode = "unfile") {
  const { store, user } = ensureUserSpace(username);
  const folder = user.folders.find((entry) => entry.id === folderId);
  if (!folder) throw new MediaError("Dossier introuvable.", 404);
  if (mode !== "unfile" && mode !== "trash") {
    throw new MediaError("Mode de suppression de dossier invalide.", 400);
  }
  const ids = collectDescendantIds(user.folders, folderId);
  let moved = 0;
  let trashed = 0;
  const now = Date.now();
  for (const [contentId, entry] of Object.entries(user.items)) {
    if (!entry || !ids.has(entry.folderId)) continue;
    if (mode === "trash" && !entry.trashedAt) {
      entry.trashedAt = now;
      trashed++;
    }
    entry.folderId = null;
    entry.updatedAt = now;
    user.items[contentId] = entry;
    moved++;
  }
  user.folders = user.folders.filter((entry) => !ids.has(entry.id));
  writeStore(store);
  return {
    removedFolderIds: [...ids],
    removedFolders: ids.size,
    movedItems: moved,
    trashedItems: trashed,
  };
}

function checkFolderForUser(user, folderId) {
  if (folderId === null || folderId === undefined || folderId === "") return null;
  const folder = user.folders.find((entry) => entry.id === folderId);
  if (!folder) throw new MediaError("Dossier introuvable.", 404);
  return folder.id;
}

function getOrCreateItem(user, contentId) {
  let entry = user.items[contentId];
  if (!entry || typeof entry !== "object") {
    entry = {
      folderId: null,
      description: "",
      trashedAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    user.items[contentId] = entry;
  }
  return entry;
}

export function updateMediaItem(username, contentId, patch = {}) {
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, contentId);
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(patch, "folderId")) {
    entry.folderId = checkFolderForUser(user, patch.folderId);
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "description")) {
    const description = String(patch.description ?? "").trim();
    if (description.length > MAX_DESCRIPTION) {
      throw new MediaError(`La description doit contenir ${MAX_DESCRIPTION} caractères maximum.`, 400);
    }
    entry.description = description;
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, "title")) {
    const title = String(patch.title ?? "").trim();
    if (title.length < 1 || title.length > MAX_TITLE) {
      throw new MediaError(`Le titre doit contenir entre 1 et ${MAX_TITLE} caractères.`, 400);
    }
    entry.title = title;
    changed = true;
  }
  if (changed) {
    entry.updatedAt = Date.now();
    user.items[contentId] = entry;
    writeStore(store);
  }
  return entry;
}

export function trashItem(username, contentId) {
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, contentId);
  if (!entry.trashedAt) entry.trashedAt = Date.now();
  entry.updatedAt = Date.now();
  user.items[contentId] = entry;
  writeStore(store);
  return entry;
}

export function restoreItem(username, contentId) {
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, contentId);
  entry.trashedAt = null;
  entry.updatedAt = Date.now();
  // Si le dossier d'origine a disparu, le contenu revient dans « Sans dossier ».
  if (entry.folderId && !user.folders.some((folder) => folder.id === entry.folderId)) {
    entry.folderId = null;
  }
  user.items[contentId] = entry;
  writeStore(store);
  return entry;
}

export function setItemCover(username, contentId, cover) {
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, contentId);
  if (cover) {
    entry.cover = { filename: COVER_FILENAME, updatedAt: Date.now(), source: cover.source || "upload" };
  } else {
    delete entry.cover;
  }
  entry.updatedAt = Date.now();
  user.items[contentId] = entry;
  writeStore(store);
  return entry;
}

// Retire les traces d'un contenu supprimé dans tous les espaces.
export function removeMediaItemEverywhere(contentId) {
  const store = readStore();
  let changed = false;
  for (const user of Object.values(store.users)) {
    if (user && user.items && Object.prototype.hasOwnProperty.call(user.items, contentId)) {
      delete user.items[contentId];
      changed = true;
    }
  }
  if (changed) writeStore(store);
}

export function coverFilePath(contentId) {
  return path.join(config.outputsDir, contentId, COVER_FILENAME);
}

export function itemHasCover(contentId) {
  try {
    return fs.statSync(coverFilePath(contentId)).isFile();
  } catch {
    return false;
  }
}

export function removeCoverFile(contentId) {
  fs.rmSync(coverFilePath(contentId), { force: true });
}

function startsWithImageMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  // JPEG, PNG, WebP, GIF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return true;
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return true;
  }
  if (buffer.subarray(0, 4).toString("ascii") === "GIF8") return true;
  return false;
}

// Convertit et redimensionne une image en couverture JPEG (640 px max),
// stockée dans outputs/<id>/cover.jpg.
export function saveCoverFromImage(contentId, buffer, { source = "upload" } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new MediaError("Image vide ou illisible.", 400);
  }
  if (!startsWithImageMagic(buffer)) {
    throw new MediaError("Format d'image non pris en charge : utilise une image JPEG, PNG ou WebP.", 400);
  }
  if (!FFMPEG || !fs.existsSync(FFMPEG)) {
    throw new MediaError("FFmpeg est introuvable : impossible de préparer la couverture.", 500);
  }
  const jobDir = path.join(config.outputsDir, contentId);
  if (!fs.existsSync(path.join(jobDir, "job.json"))) {
    throw new MediaError("Contenu introuvable sur ce serveur.", 404);
  }
  const target = coverFilePath(contentId);
  const tmp = path.join(
    jobDir,
    `.cover.${process.pid}.${crypto.randomBytes(4).toString("hex")}.jpg`
  );

  return new Promise((resolve, reject) => {
    const child = spawn(
      FFMPEG,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        "pipe:0",
        "-vf",
        "scale='min(640,iw)':-2:flags=lanczos",
        "-frames:v",
        "1",
        "-q:v",
        "4",
        "-update",
        "1",
        tmp,
      ],
      { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] }
    );
    let stderr = "";
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) {
        fs.rmSync(tmp, { force: true });
        reject(err);
      } else {
        resolve(result);
      }
    };
    child.on("error", () => {
      finish(new MediaError("Impossible de préparer l'image de couverture.", 500));
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      try {
        if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
          return finish(
            new MediaError("Image illisible : impossible de créer la couverture.", 400)
          );
        }
        fs.renameSync(tmp, target);
        const stat = fs.statSync(target);
        finish(null, { filename: COVER_FILENAME, bytes: stat.size, source });
      } catch (err) {
        finish(err instanceof MediaError ? err : new MediaError(err.message, 500));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(buffer);
  });
}

export { COVER_FILENAME, MAX_DESCRIPTION, MAX_FOLDER_NAME, MAX_TITLE, MAX_FOLDER_DEPTH };
