// Rangement des médias par compte utilisateur : dossiers (avec sous-dossiers),
// dossier de destination, description, corbeille et couverture.
// Les données sont dans <DATA_DIR>/data/media.json, isolées par utilisateur.
// Les fichiers vidéo et la clé restent dans outputs/<id>/ (aucun déplacement).
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import { config } from "./config.js";

const FFMPEG = config.ffmpegPath || ffmpegStatic;
const MEDIA_DIR = path.join(config.dataDir, "data");
const MEDIA_FILE = path.join(MEDIA_DIR, "media.json");
const COVER_FILENAME = "cover.jpg";
const COVER_IMAGE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-cover-[a-z0-9]+$/i;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_NAME = 60;
const MAX_DESCRIPTION = 2000;
const MAX_TITLE = 120;
const DEFAULT_FOLDERS = ["Film", "Série"];
// Jeton de partage public d'un média : aléatoire, stable, non devinable.
export const PUBLIC_TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;
// Copie du jeton public rangée avec le contenu (outputs/<id>/public-token) :
// elle survit à une perte ou un remplacement de media.json (redéploiement,
// restauration Dropbox plus ancienne) et voyage dans les archives du contenu.
export const ITEM_TOKEN_FILENAME = "public-token";

// Jetons de lecture éphémères du player public, stockés uniquement en mémoire :
// un par visite, liés à l'IP du visiteur, valables 4 h. Ils ne sont pas
// sauvegardés dans Dropbox : une visite ultérieure en crée un nouveau.
const playTokens = new Map();
const MAX_PLAY_TOKENS = 2000;

let cache = { mtimeMs: null, data: null };
let mediaChangeHandler = null;
// Jetons déjà confirmés sur disque (outputs/<id>/public-token) dans ce
// processus : évite une lecture disque par contenu à chaque liste.
const syncedTokenFiles = new Map();

// Prévenu quand un jeton public (média ou dossier) change : permet au serveur
// de déclencher une sauvegarde d'état Dropbox sans attendre le passage suivant.
export function setMediaChangeHandler(handler) {
  mediaChangeHandler = typeof handler === "function" ? handler : null;
}

function notifyMediaChange(reason) {
  try {
    mediaChangeHandler?.(reason);
  } catch {
    // un échec de notification ne doit jamais casser l'opération média
  }
}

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
    // JSON compact : media.json est écrit souvent et lu à chaque requête.
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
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

function isValidItemToken(token) {
  return typeof token === "string" && PUBLIC_TOKEN_RE.test(token) ? token : null;
}

function itemTokenFilePath(contentId) {
  return path.join(config.outputsDir, String(contentId).toLowerCase(), ITEM_TOKEN_FILENAME);
}

// Jeton rangé avec le contenu (source de secours si media.json n'en a plus).
function readItemTokenFile(contentId) {
  try {
    return isValidItemToken(fs.readFileSync(itemTokenFilePath(contentId), "utf8").trim());
  } catch {
    return null;
  }
}

function writeItemTokenFile(contentId, token) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id) || !isValidItemToken(token)) return false;
  const dir = path.join(config.outputsDir, id);
  if (!fs.existsSync(dir)) return false;
  try {
    const target = path.join(dir, ITEM_TOKEN_FILENAME);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, token, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // fichier temporaire déjà absent
      }
      throw err;
    }
    syncedTokenFiles.set(id, token);
    return true;
  } catch (err) {
    // media.json garde le jeton : la copie est une sécurité supplémentaire.
    console.warn(`[media ${id}] copie du jeton public avec le contenu :`, err.message);
    return false;
  }
}

// Index des jetons d'un magasin (WeakMap) : construit une fois par objet
// magasin, invalidé à chaque changement de jeton. Évite de parcourir tous les
// comptes et médias pour chaque contenu dans ensureItemPublicToken().
const tokenIndexCache = new WeakMap();
function tokenIndex(store) {
  if (!store || typeof store !== "object") {
    return { itemTokens: new Map(), itemsById: new Map(), folderTokens: new Set() };
  }
  let index = tokenIndexCache.get(store);
  if (index) return index;
  const itemTokens = new Map();
  const itemsById = new Map();
  const folderTokens = new Set();
  for (const space of Object.values(store.users || {})) {
    if (!space || typeof space !== "object") continue;
    for (const [key, entry] of Object.entries(space.items || {})) {
      if (!entry || typeof entry !== "object") continue;
      const id = String(key).toLowerCase();
      let entries = itemsById.get(id);
      if (!entries) {
        entries = [];
        itemsById.set(id, entries);
      }
      entries.push(entry);
      if (typeof entry.publicToken === "string") {
        let owners = itemTokens.get(entry.publicToken);
        if (!owners) {
          owners = new Set();
          itemTokens.set(entry.publicToken, owners);
        }
        owners.add(id);
      }
    }
    for (const folder of Array.isArray(space.folders) ? space.folders : []) {
      if (folder && typeof folder.publicToken === "string") folderTokens.add(folder.publicToken);
    }
  }
  index = { itemTokens, itemsById, folderTokens };
  tokenIndexCache.set(store, index);
  return index;
}
function invalidateTokenIndex(store) {
  if (store && typeof store === "object") tokenIndexCache.delete(store);
}

// Recherche le jeton d'un contenu dans toutes les fiches de tous les comptes.
function findItemTokenInStore(store, contentId) {
  const id = String(contentId || "").toLowerCase();
  const entries = tokenIndex(store).itemsById.get(id);
  if (!entries) return null;
  for (const entry of entries) {
    const token = isValidItemToken(entry?.publicToken);
    if (token) return token;
  }
  return null;
}

// Vrai si le jeton appartient déjà à un autre média ou à un dossier partagé.
function tokenUsedByOtherContent(store, contentId, token) {
  const id = String(contentId || "").toLowerCase();
  const index = tokenIndex(store);
  if (index.folderTokens.has(token)) return true;
  const owners = index.itemTokens.get(token);
  if (!owners) return false;
  for (const owner of owners) {
    if (owner !== id) return true;
  }
  return false;
}

// Écrit le même jeton dans toutes les fiches d'un contenu (un seul jeton
// valide par contenu, quel que soit le compte qui consulte la fiche).
function setItemTokenEverywhere(store, contentId, token) {
  const id = String(contentId || "").toLowerCase();
  const entries = tokenIndex(store).itemsById.get(id);
  if (!entries) return false;
  let changed = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || entry.publicToken === token) continue;
    // Même contenu, autre fiche : un seul jeton valide par contenu.
    entry.publicToken = token;
    entry.updatedAt = Date.now();
    changed = true;
  }
  if (changed) invalidateTokenIndex(store);
  return changed;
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
    invalidateTokenIndex(store);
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

function folderPublicTokenOf(folder) {
  return typeof folder?.publicToken === "string" && PUBLIC_TOKEN_RE.test(folder.publicToken)
    ? folder.publicToken
    : null;
}

export function getMediaState(username) {
  const { user } = ensureUserSpace(username);
  return {
    folders: user.folders.map((folder) => {
      const publicToken = folderPublicTokenOf(folder);
      return {
        id: folder.id,
        name: folder.name,
        parentId: folder.parentId || null,
        createdAt: folder.createdAt || null,
        shared: Boolean(publicToken),
        publicFolderUrl: publicToken ? `/partage/${publicToken}` : null,
      };
    }),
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
  revokeFolderPlayTokens(ids);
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
  let folderChanged = false;
  if (Object.prototype.hasOwnProperty.call(patch, "folderId")) {
    const nextFolderId = checkFolderForUser(user, patch.folderId);
    if ((entry.folderId || null) !== (nextFolderId || null)) folderChanged = true;
    entry.folderId = nextFolderId;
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
    if (folderChanged) revokeFolderScopedPlayTokensForContent(contentId);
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
  // Un média mis à la corbeille ne doit plus pouvoir être lu via un partage
  // de dossier, même s'il est restauré ensuite.
  revokeFolderScopedPlayTokensForContent(contentId);
  return entry;
}

// Génère (une seule fois) le jeton de partage public d'un média et le conserve
// dans media.json pour que le lien reste identique après un redémarrage ou une
// restauration Dropbox.
function tokenExists(store, token) {
  const index = tokenIndex(store);
  return index.itemTokens.has(token) || index.folderTokens.has(token);
}

export function ensureItemPublicToken(username, contentId) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id)) {
    throw new MediaError("Identifiant de contenu invalide.", 400);
  }
  const { store, user } = ensureUserSpace(username);
  const hadEntry = Boolean(user.items[id] && typeof user.items[id] === "object");
  const entry = getOrCreateItem(user, id);
  if (!hadEntry) invalidateTokenIndex(store);
  const previousToken = isValidItemToken(entry.publicToken);
  // Ordre de recherche : fiche de l'utilisateur, autres fiches du contenu,
  // puis copie rangée avec le contenu (outputs/<id>/public-token). Le jeton
  // d'un contenu existant n'est JAMAIS régénéré.
  let token = previousToken || findItemTokenInStore(store, id);
  if (!token) {
    const fromContent = readItemTokenFile(id);
    if (fromContent && !tokenUsedByOtherContent(store, id, fromContent)) {
      token = fromContent;
      syncedTokenFiles.set(id, fromContent);
    }
  }
  if (token && tokenUsedByOtherContent(store, id, token)) token = null;
  let generated = false;
  if (!token) {
    do {
      token = crypto.randomBytes(24).toString("base64url");
    } while (tokenExists(store, token));
    generated = true;
  }
  let changed = setItemTokenEverywhere(store, id, token);
  if (entry.publicToken !== token) {
    entry.publicToken = token;
    entry.updatedAt = Date.now();
    user.items[id] = entry;
    changed = true;
  }
  if (changed) {
    invalidateTokenIndex(store);
    writeStore(store);
  }
  if (syncedTokenFiles.get(id) !== token) {
    if (readItemTokenFile(id) !== token) writeItemTokenFile(id, token);
    else syncedTokenFiles.set(id, token);
  }
  if (generated || previousToken !== token) notifyMediaChange("changement du jeton public d'un média");
  return token;
}

// Jeton public déjà connu d'un contenu, sans en créer ni modifier le magasin.
// Sert aux archives de contenu (le jeton voyage avec le contenu).
export function getItemPublicToken(contentId) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const store = readStore();
  const fromStore = findItemTokenInStore(store, id);
  if (fromStore) return fromStore;
  const fromContent = readItemTokenFile(id);
  return fromContent && !tokenUsedByOtherContent(store, id, fromContent) ? fromContent : null;
}

// Écrit la copie du jeton fournie par une archive de contenu (restauration).
// Refuse un jeton invalide ou déjà utilisé par un autre média ou un dossier.
export function saveItemPublicTokenFile(contentId, rawToken) {
  const id = String(contentId || "").toLowerCase();
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!UUID_RE.test(id) || !PUBLIC_TOKEN_RE.test(token)) return false;
  const store = readStore();
  if (tokenUsedByOtherContent(store, id, token)) return false;
  return writeItemTokenFile(id, token);
}

// Recopie les jetons connus de media.json dans outputs/<id>/public-token pour
// les contenus déjà présents (migration des contenus créés avant ce rangement).
export function syncPublicTokenFiles() {
  const store = readStore();
  let written = 0;
  for (const space of Object.values(store.users || {})) {
    if (!space || typeof space !== "object" || !space.items) continue;
    for (const [contentId, entry] of Object.entries(space.items)) {
      const token = isValidItemToken(entry?.publicToken);
      if (!token || !UUID_RE.test(contentId)) continue;
      if (readItemTokenFile(contentId) === token) {
        syncedTokenFiles.set(String(contentId).toLowerCase(), token);
        continue;
      }
      if (writeItemTokenFile(contentId, token)) written++;
    }
  }
  return written;
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function normalizeClientIp(raw) {
  let ip = String(raw ?? "").trim();
  if (ip.toLowerCase().startsWith("::ffff:")) ip = ip.slice(7);
  if (ip.includes("%")) ip = ip.split("%")[0];
  if (!ip || !net.isIP(ip)) return "";
  return ip.toLowerCase();
}

// Retrouve la fiche média d'un contenu, quel que soit son propriétaire.
export function findMediaEntryById(contentId) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const store = readStore();
  for (const [username, space] of Object.entries(store.users || {})) {
    if (!space || typeof space !== "object" || !space.items) continue;
    const entry = Object.prototype.hasOwnProperty.call(space.items, id) ? space.items[id] : null;
    if (entry && typeof entry === "object") return { username, entry };
  }
  return null;
}

// Vérifie qu'un jeton de partage stable ouvre bien CE média (et pas un autre).
// Un média à la corbeille ou supprimé n'est jamais accessible publiquement.
export function findPublicMediaAccess(contentId, token) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id) || typeof token !== "string" || !PUBLIC_TOKEN_RE.test(token)) {
    return { status: "denied" };
  }
  const store = readStore();
  let found = null;
  for (const [username, space] of Object.entries(store.users || {})) {
    if (!space || typeof space !== "object" || !space.items) continue;
    const entry = Object.prototype.hasOwnProperty.call(space.items, id) ? space.items[id] : null;
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.publicToken === "string" && safeTokenEqual(entry.publicToken, token)) {
      found = { username, entry };
      break;
    }
  }
  if (!found) return { status: "denied" };
  if (Number.isFinite(found.entry.trashedAt)) return { status: "trashed" };
  return { status: "ok", username: found.username, entry: found.entry };
}

// Supprime les jetons de lecture éphémères expirés.
export function purgeExpiredPublicPlayTokens(now = Date.now()) {
  let removed = 0;
  for (const [token, record] of playTokens) {
    if (!record || !Number.isFinite(record.expiresAt) || record.expiresAt <= now) {
      playTokens.delete(token);
      removed++;
    }
  }
  return removed;
}

// Crée un jeton de lecture éphémère unique pour une visite du player.
// Il est lié au média, au propriétaire et à l'IP du visiteur. Si la visite
// vient d'un dossier partagé, le jeton garde aussi la portée du dossier :
// révoquer le partage ou retirer le média du dossier invalide ce jeton.
export function createPublicPlayToken(contentId, username, rawIp, now = Date.now(), scope = null) {
  const id = String(contentId || "").toLowerCase();
  const ip = normalizeClientIp(rawIp);
  if (!UUID_RE.test(id) || !ip) return null;
  purgeExpiredPublicPlayTokens(now);
  let token;
  do {
    token = crypto.randomBytes(24).toString("base64url");
  } while (playTokens.has(token));
  const record = {
    contentId: id,
    username: String(username || ""),
    ip,
    createdAt: now,
    expiresAt: now + config.publicPlayTtlSeconds * 1000,
  };
  // Un jeton demandé avec une portée de dossier doit être valide : on ne crée
  // jamais silencieusement un jeton sans portée (qui contournerait la
  // révocation du partage de dossier).
  if (scope !== null && scope !== undefined) {
    if (
      typeof scope !== "object" ||
      typeof scope.folderId !== "string" ||
      !UUID_RE.test(scope.folderId) ||
      typeof scope.folderToken !== "string" ||
      !PUBLIC_TOKEN_RE.test(scope.folderToken)
    ) {
      return null;
    }
    record.folderId = scope.folderId;
    record.folderToken = scope.folderToken;
  }
  playTokens.set(token, record);
  // Plafond raisonnable : on retire les plus anciens si nécessaire.
  while (playTokens.size > MAX_PLAY_TOKENS) {
    const oldest = playTokens.keys().next().value;
    playTokens.delete(oldest);
  }
  return { token, ...record };
}

// Vérifie un jeton de lecture éphémère : bon média, non expiré, même IP.
export function verifyPublicPlayToken(contentId, token, rawIp, now = Date.now()) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id) || typeof token !== "string" || !PUBLIC_TOKEN_RE.test(token)) {
    return { status: "denied" };
  }
  const record = playTokens.get(token);
  if (!record) return { status: "denied" };
  if (record.contentId !== id) return { status: "denied" };
  if (!Number.isFinite(record.expiresAt) || now >= record.expiresAt) {
    playTokens.delete(token);
    purgeExpiredPublicPlayTokens(now);
    return { status: "expired" };
  }
  const ip = normalizeClientIp(rawIp);
  if (!ip || ip !== record.ip) return { status: "ip-mismatch" };
  // Jeton émis depuis un dossier partagé : le dossier doit toujours être
  // partagé avec le même jeton et contenir encore ce média non mis à la
  // corbeille.
  if (record.folderId) {
    const store = readStore();
    const space = store.users?.[record.username];
    if (!space) return { status: "denied" };
    const folder = (space.folders || []).find((entry) => entry.id === record.folderId);
    const currentToken = folderPublicTokenOf(folder);
    if (!folder || !currentToken || !safeTokenEqual(currentToken, String(record.folderToken || ""))) {
      return { status: "denied" };
    }
    const entry = space.items?.[id];
    if (!entry || Number.isFinite(entry.trashedAt) || !entry.folderId) {
      return { status: "denied" };
    }
    const folderIds = collectDescendantIds(space.folders || [], folder.id);
    if (!folderIds.has(entry.folderId)) return { status: "denied" };
  }
  return { status: "ok", username: record.username, record };
}

// Révoque tous les jetons de lecture éphémères d'un média (réinitialisation du
// lien de partage, suppression ou mise à la corbeille).
export function revokePublicPlayTokens(contentId) {
  const id = String(contentId || "").toLowerCase();
  let removed = 0;
  for (const [token, record] of playTokens) {
    if (record?.contentId === id) {
      playTokens.delete(token);
      removed++;
    }
  }
  return removed;
}

// ---------- Partage public d'un dossier ----------

function generateUniquePublicToken(store, avoid = null) {
  let token;
  do {
    token = crypto.randomBytes(24).toString("base64url");
  } while (token === avoid || tokenExists(store, token));
  return token;
}

function findUserFolder(user, folderId) {
  const folder = user.folders.find((entry) => entry.id === folderId);
  if (!folder) throw new MediaError("Dossier introuvable.", 404);
  return folder;
}

// Active le partage public d'un dossier. Idempotent : un dossier déjà partagé
// conserve le même lien.
export function enableFolderPublicShare(username, folderId) {
  const { store, user } = ensureUserSpace(username);
  const folder = findUserFolder(user, folderId);
  let token = folderPublicTokenOf(folder);
  if (!token) {
    token = generateUniquePublicToken(store);
    folder.publicToken = token;
    invalidateTokenIndex(store);
    writeStore(store);
    notifyMediaChange("partage d'un dossier");
  }
  return { folderId: folder.id, token, publicFolderUrl: `/partage/${token}` };
}

// Désactive le partage d'un dossier : l'ancien lien est refusé et les jetons
// de lecture éphémères émis depuis ce partage sont révoqués.
export function disableFolderPublicShare(username, folderId) {
  const { store, user } = ensureUserSpace(username);
  const folder = findUserFolder(user, folderId);
  const hadToken = Boolean(folder.publicToken);
  if (Object.prototype.hasOwnProperty.call(folder, "publicToken")) {
    delete folder.publicToken;
    invalidateTokenIndex(store);
    writeStore(store);
    notifyMediaChange("partage d'un dossier retiré");
  }
  const revoked = revokeFolderPlayTokens([folder.id]);
  return { folderId: folder.id, hadToken, revoked };
}

// Réinitialise le lien public d'un dossier : nouveau jeton, l'ancien lien et
// les lectures éphémères ouvertes depuis ce partage ne fonctionnent plus.
export function resetFolderPublicShareToken(username, folderId) {
  const { store, user } = ensureUserSpace(username);
  const folder = findUserFolder(user, folderId);
  const previous = folderPublicTokenOf(folder);
  const token = generateUniquePublicToken(store, previous);
  folder.publicToken = token;
  invalidateTokenIndex(store);
  writeStore(store);
  notifyMediaChange("réinitialisation du partage d'un dossier");
  const revoked = revokeFolderPlayTokens([folder.id]);
  return { folderId: folder.id, token, publicFolderUrl: `/partage/${token}`, revoked };
}

// Retrouve un dossier partagé par son jeton public. Renvoie le propriétaire,
// le dossier racine, l'arborescence des dossiers et les identifiants du
// sous-arbre (dossier partagé + sous-dossiers).
export function findPublicFolderAccess(rawToken) {
  // Comparaison stricte : pas de trim silencieux (un jeton suivi d'un espace
  // doit être refusé, comme toute variante non canonique).
  const token = typeof rawToken === "string" ? rawToken : "";
  if (!PUBLIC_TOKEN_RE.test(token)) return { status: "denied" };
  const store = readStore();
  for (const [username, space] of Object.entries(store.users || {})) {
    if (!space || typeof space !== "object" || !Array.isArray(space.folders)) continue;
    const folder = space.folders.find(
      (entry) => typeof entry?.publicToken === "string" && safeTokenEqual(entry.publicToken, token)
    );
    if (!folder) continue;
    const folderIds = collectDescendantIds(space.folders, folder.id);
    return {
      status: "ok",
      username,
      folder: { id: folder.id, name: folder.name, parentId: folder.parentId || null },
      folderIds,
      folders: space.folders.map((entry) => ({
        id: entry.id,
        name: entry.name,
        parentId: entry.parentId || null,
      })),
    };
  }
  return { status: "denied" };
}

// Révoque les jetons de lecture éphémères émis depuis un partage de dossier.
function revokeFolderPlayTokens(folderIds) {
  const ids = folderIds instanceof Set ? folderIds : new Set(folderIds || []);
  let removed = 0;
  for (const [token, record] of playTokens) {
    if (record?.folderId && ids.has(record.folderId)) {
      playTokens.delete(token);
      removed++;
    }
  }
  return removed;
}

// Révoque les jetons éphémères d'un média qui venaient d'un dossier partagé
// (déplacement hors du dossier ou mise à la corbeille). Les jetons du lien
// public direct du média ne sont pas touchés.
function revokeFolderScopedPlayTokensForContent(contentId) {
  const id = String(contentId || "").toLowerCase();
  let removed = 0;
  for (const [token, record] of playTokens) {
    if (record?.contentId === id && record?.folderId) {
      playTokens.delete(token);
      removed++;
    }
  }
  return removed;
}

// Réinitialise le lien de partage stable : nouveau jeton aléatoire, les
// anciens jetons de lecture éphémères du média sont révoqués.
export function resetPublicShareToken(username, contentId) {
  const id = String(contentId || "").toLowerCase();
  if (!UUID_RE.test(id)) {
    throw new MediaError("Identifiant de contenu invalide.", 400);
  }
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, id);
  let token;
  do {
    token = crypto.randomBytes(24).toString("base64url");
  } while (token === entry.publicToken || tokenExists(store, token));
  setItemTokenEverywhere(store, id, token);
  entry.publicToken = token;
  entry.updatedAt = Date.now();
  user.items[id] = entry;
  invalidateTokenIndex(store);
  writeStore(store);
  writeItemTokenFile(id, token);
  revokePublicPlayTokens(id);
  notifyMediaChange("réinitialisation du jeton public d'un média");
  return token;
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

// La couverture est décrite par sa référence TikTok (imageName, webUri, fileId).
// Aucun fichier local n'est écrit : TikTok est la source de vérité.
export function setItemCover(username, contentId, cover) {
  const { store, user } = ensureUserSpace(username);
  const entry = getOrCreateItem(user, contentId);
  if (cover) {
    const clean = sanitizeCover(cover);
    if (!clean) throw new MediaError("Référence de couverture invalide.", 400);
    entry.cover = { ...clean, updatedAt: clean.updatedAt || Date.now() };
  } else {
    delete entry.cover;
  }
  entry.updatedAt = Date.now();
  user.items[contentId] = entry;
  writeStore(store);
  return entry;
}

// Retire la couverture de la fiche et renvoie son ancienne référence pour
// permettre la suppression de l'image TikTok correspondante.
export function clearItemCover(username, contentId) {
  const { store, user } = ensureUserSpace(username);
  const entry = user.items[contentId];
  if (!entry || !entry.cover) return null;
  const old = { ...entry.cover };
  delete entry.cover;
  entry.updatedAt = Date.now();
  writeStore(store);
  return old;
}

function summarizeMediaStore(store) {
  let users = 0;
  let folders = 0;
  let items = 0;
  let trashed = 0;
  let covers = 0;
  for (const space of Object.values(store.users || {})) {
    if (!space || typeof space !== "object") continue;
    users++;
    folders += Array.isArray(space.folders) ? space.folders.length : 0;
    for (const entry of Object.values(space.items || {})) {
      if (!entry || typeof entry !== "object") continue;
      items++;
      if (Number.isFinite(entry.trashedAt)) trashed++;
      if (entry.cover) covers++;
    }
  }
  return { users, folders, items, trashed, covers };
}

// Copie complète du rangement de tous les comptes (pour la sauvegarde Dropbox).
export function exportMediaStore() {
  return JSON.parse(JSON.stringify(readStore()));
}

export function mediaStoreSummary() {
  return summarizeMediaStore(readStore());
}

function sanitizeCover(rawCover) {
  if (!rawCover || typeof rawCover !== "object" || Array.isArray(rawCover)) return null;
  const cover = {};
  if (typeof rawCover.imageName === "string" && rawCover.imageName.trim()) {
    cover.imageName = rawCover.imageName.trim().slice(0, 200);
  }
  if (typeof rawCover.webUri === "string" && rawCover.webUri.trim()) {
    cover.webUri = rawCover.webUri.trim().slice(0, 300);
  }
  if (typeof rawCover.fileId === "string" || typeof rawCover.fileId === "number") {
    cover.fileId = String(rawCover.fileId).slice(0, 100);
  }
  if (Number.isFinite(rawCover.updatedAt)) cover.updatedAt = rawCover.updatedAt;
  if (typeof rawCover.source === "string" && rawCover.source) {
    cover.source = rawCover.source.slice(0, 32);
  }
  if (rawCover.missing === true) cover.missing = true;
  // Ancienne couverture locale (avant le stockage TikTok), migrée au premier accès.
  if (!cover.imageName && !cover.webUri && !cover.fileId) {
    if (rawCover.filename === COVER_FILENAME) {
      cover.filename = COVER_FILENAME;
      cover.updatedAt = Number.isFinite(rawCover.updatedAt) ? rawCover.updatedAt : 0;
      cover.source = cover.source || "upload";
      return cover;
    }
    return null;
  }
  return cover;
}

// Remplace le rangement de tous les comptes par une sauvegarde validée.
// Utilisé par la restauration Dropbox : l'arborescence, les affectations,
// descriptions, titres, corbeille et références de couverture sont recréés.
export function prepareMediaStore(raw, localStore = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MediaError("Sauvegarde des médias invalide.", 400);
  }
  const rawUsers = raw.users;
  if (!rawUsers || typeof rawUsers !== "object" || Array.isArray(rawUsers)) {
    throw new MediaError("Sauvegarde des médias invalide : comptes absents.", 400);
  }
  const forbidden = new Set(["__proto__", "prototype", "constructor"]);
  const store = emptyStore();
  const seenTokens = new Set();
  for (const [username, rawSpace] of Object.entries(rawUsers)) {
    if (forbidden.has(username) || !/^[a-zA-Z0-9._-]{2,64}$/.test(username)) {
      throw new MediaError("Sauvegarde des médias invalide : identifiant de compte refusé.", 400);
    }
    if (!rawSpace || typeof rawSpace !== "object" || Array.isArray(rawSpace)) {
      throw new MediaError(`Sauvegarde des médias invalide pour « ${username} ».`, 400);
    }
    const folders = [];
    const folderIds = new Set();
    for (const rawFolder of Array.isArray(rawSpace.folders) ? rawSpace.folders : []) {
      if (!rawFolder || typeof rawFolder !== "object" || Array.isArray(rawFolder)) {
        throw new MediaError("Sauvegarde des médias invalide : dossier illisible.", 400);
      }
      const id = typeof rawFolder.id === "string" ? rawFolder.id : "";
      const name = typeof rawFolder.name === "string" ? rawFolder.name.trim() : "";
      if (!id || id.length > 100 || !name || name.length > MAX_FOLDER_NAME || folderIds.has(id)) {
        throw new MediaError("Sauvegarde des médias invalide : dossier refusé.", 400);
      }
      folderIds.add(id);
      const folder = {
        id,
        name,
        parentId: typeof rawFolder.parentId === "string" && rawFolder.parentId ? rawFolder.parentId : null,
        createdAt: Number.isFinite(rawFolder.createdAt) ? rawFolder.createdAt : 0,
      };
      if (rawFolder.publicToken !== undefined && rawFolder.publicToken !== null && rawFolder.publicToken !== "") {
        const token = typeof rawFolder.publicToken === "string" ? rawFolder.publicToken.trim() : "";
        if (!PUBLIC_TOKEN_RE.test(token)) {
          throw new MediaError("Sauvegarde des médias invalide : jeton public de dossier refusé.", 400);
        }
        if (seenTokens.has(token)) {
          throw new MediaError("Sauvegarde des médias invalide : jeton public en double.", 400);
        }
        seenTokens.add(token);
        folder.publicToken = token;
      }
      folders.push(folder);
    }
    for (const folder of folders) {
      if (folder.parentId && !folderIds.has(folder.parentId)) {
        throw new MediaError("Sauvegarde des médias invalide : dossier parent introuvable.", 400);
      }
      if (folder.parentId === folder.id) {
        throw new MediaError("Sauvegarde des médias invalide : dossier parent cyclique.", 400);
      }
      const seen = new Set([folder.id]);
      let depth = 1;
      let current = folder.parentId;
      while (current) {
        if (seen.has(current)) {
          throw new MediaError("Sauvegarde des médias invalide : dossier parent cyclique.", 400);
        }
        seen.add(current);
        const parent = folders.find((entry) => entry.id === current);
        if (!parent) break;
        depth++;
        if (depth > MAX_FOLDER_DEPTH) {
          throw new MediaError(
            `Sauvegarde des médias invalide : ${MAX_FOLDER_DEPTH} niveaux de dossiers maximum.`,
            400
          );
        }
        current = parent.parentId || null;
      }
    }
    const items = {};
    const rawItems = rawSpace.items;
    if (rawItems !== undefined && (typeof rawItems !== "object" || rawItems === null || Array.isArray(rawItems))) {
      throw new MediaError("Sauvegarde des médias invalide : contenus illisibles.", 400);
    }
    for (const [contentId, rawEntry] of Object.entries(rawItems || {})) {
      if (forbidden.has(contentId) || !UUID_RE.test(contentId)) {
        throw new MediaError("Sauvegarde des médias invalide : identifiant de contenu refusé.", 400);
      }
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        throw new MediaError("Sauvegarde des médias invalide : fiche média illisible.", 400);
      }
      const createdAt = Number.isFinite(rawEntry.createdAt) ? rawEntry.createdAt : 0;
      const entry = {
        folderId:
          typeof rawEntry.folderId === "string" && folderIds.has(rawEntry.folderId)
            ? rawEntry.folderId
            : null,
        description:
          typeof rawEntry.description === "string"
            ? rawEntry.description.slice(0, MAX_DESCRIPTION)
            : "",
        trashedAt: Number.isFinite(rawEntry.trashedAt) ? rawEntry.trashedAt : null,
        createdAt,
        updatedAt: Number.isFinite(rawEntry.updatedAt) ? rawEntry.updatedAt : createdAt,
      };
      if (typeof rawEntry.title === "string" && rawEntry.title.trim()) {
        entry.title = rawEntry.title.trim().slice(0, MAX_TITLE);
      }
      const cover = sanitizeCover(rawEntry.cover);
      if (cover) entry.cover = cover;
      if (typeof rawEntry.publicToken === "string") {
        const token = rawEntry.publicToken.trim();
        if (!PUBLIC_TOKEN_RE.test(token)) {
          throw new MediaError("Sauvegarde des médias invalide : jeton public refusé.", 400);
        }
        if (seenTokens.has(token)) {
          throw new MediaError("Sauvegarde des médias invalide : jeton public en double.", 400);
        }
        seenTokens.add(token);
        entry.publicToken = token;
      }
      items[contentId] = entry;
    }
    store.users[username] = { seeded: true, folders, items };
  }
  if (localStore) mergeMissingPublicTokens(store, localStore, seenTokens);
  return store;
}

// Une sauvegarde Dropbox antérieure à la création d'un jeton (ou à un partage
// de dossier) ne contient pas ce jeton. Lors de la restauration, on garde les
// jetons déjà connus localement pour un dossier ou un média présent dans la
// sauvegarde : un lien partagé ne change pas à cause d'une sauvegarde en retard.
function mergeMissingPublicTokens(store, localStore, seenTokens) {
  if (!localStore || typeof localStore !== "object") return;
  const localUsers =
    localStore.users && typeof localStore.users === "object" ? localStore.users : {};
  for (const [username, space] of Object.entries(store.users || {})) {
    if (!space || typeof space !== "object") continue;
    const localSpace =
      localUsers[username] && typeof localUsers[username] === "object" ? localUsers[username] : null;
    if (!localSpace) continue;
    const localFolders = new Map(
      (Array.isArray(localSpace.folders) ? localSpace.folders : []).map((folder) => [folder?.id, folder])
    );
    for (const folder of Array.isArray(space.folders) ? space.folders : []) {
      if (folderPublicTokenOf(folder)) continue;
      const localToken = folderPublicTokenOf(localFolders.get(folder.id));
      if (localToken && !seenTokens.has(localToken)) {
        folder.publicToken = localToken;
        seenTokens.add(localToken);
      }
    }
    const localItems =
      localSpace.items && typeof localSpace.items === "object" ? localSpace.items : {};
    for (const [contentId, entry] of Object.entries(space.items || {})) {
      if (!entry || typeof entry !== "object" || isValidItemToken(entry.publicToken)) continue;
      let localToken = isValidItemToken(localItems[contentId]?.publicToken);
      if (!localToken) localToken = findItemTokenInStore(localStore, contentId);
      if (!localToken) localToken = readItemTokenFile(contentId);
      if (localToken && !seenTokens.has(localToken)) {
        entry.publicToken = localToken;
        seenTokens.add(localToken);
      }
    }
  }
}

export function applyMediaStore(store) {
  writeStore(store);
  return summarizeMediaStore(store);
}

export function importMediaStore(raw) {
  return applyMediaStore(prepareMediaStore(raw));
}

export function makeCoverImageName(contentId) {
  return `${String(contentId).toLowerCase()}-cover-${crypto.randomBytes(4).toString("hex")}`;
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
  if (changed) {
    invalidateTokenIndex(store);
    writeStore(store);
  }
  revokePublicPlayTokens(contentId);
}

// Ancien emplacement local de couverture : sert uniquement à la migration
// unique vers TikTok, jamais de source de vérité.
export function legacyCoverFilePath(contentId) {
  return path.join(config.outputsDir, contentId, COVER_FILENAME);
}

export function removeLegacyCoverFile(contentId) {
  fs.rmSync(legacyCoverFilePath(contentId), { force: true });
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

// Extrait le flux H.264 élémentaire d'un segment MPEG-TS (188 octets par
// paquet). Utile car certains binaires FFmpeg plantent sur le démultiplexage TS.
export function extractH264FromTs(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 188 || buffer[0] !== 0x47) return null;
  const packetSize = 188;
  const packets = [];
  for (let offset = 0; offset + packetSize <= buffer.length; offset += packetSize) {
    if (buffer[offset] !== 0x47) return null;
    const pid = ((buffer[offset + 1] & 0x1f) << 8) | buffer[offset + 2];
    if (pid === 0 || pid === 1 || pid === 0x1000 || pid === 0x11 || pid === 0x12) continue;
    const afc = (buffer[offset + 3] >> 4) & 3;
    let start = offset + 4;
    if (afc === 2 || afc === 3) {
      const adaptationLength = buffer[start];
      start += 1 + adaptationLength;
    }
    if (afc === 0 || afc === 2 || start >= offset + packetSize) continue;
    packets.push({ pid, payload: buffer.subarray(start, offset + packetSize) });
  }
  if (packets.length === 0) return null;

  const isVideoPesStart = (payload) =>
    payload.length >= 9 &&
    payload[0] === 0x00 &&
    payload[1] === 0x00 &&
    payload[2] === 0x01 &&
    payload[3] >= 0xe0 &&
    payload[3] <= 0xef;

  // Choisit le PID vidéo qui porte le plus d'octets de flux élémentaire.
  const byPid = new Map();
  for (const { pid, payload } of packets) {
    if (!byPid.has(pid)) byPid.set(pid, []);
    byPid.get(pid).push(payload);
  }
  let best = null;
  for (const [, payloads] of byPid) {
    if (!payloads.some(isVideoPesStart)) continue;
    const pending = [];
    const output = [];
    const flush = () => {
      if (pending.length > 0) output.push(Buffer.concat(pending));
      pending.length = 0;
    };
    for (const payload of payloads) {
      if (isVideoPesStart(payload)) {
        flush();
        const pesLength = (payload[4] << 8) | payload[5];
        const headerLength = payload[8];
        const dataStart = 9 + headerLength;
        if (dataStart >= payload.length) continue;
        const dataEnd = pesLength > 0 ? Math.min(payload.length, 6 + pesLength) : payload.length;
        if (dataEnd > dataStart) pending.push(payload.subarray(dataStart, dataEnd));
      } else if (pending.length > 0) {
        pending.push(payload);
      }
    }
    flush();
    const stream = Buffer.concat(output);
    if (stream.length > 0 && (!best || stream.length > best.length)) best = stream;
  }
  return best;
}

function runCoverFfmpeg(buffer, inputArgs) {
  if (!FFMPEG || !fs.existsSync(FFMPEG)) {
    throw new MediaError("FFmpeg est introuvable : impossible de préparer la couverture.", 500);
  }
  const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(
      FFMPEG,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        ...inputArgs,
        "-vf",
        "scale='min(640,iw)':-2:flags=lanczos",
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "pipe:1",
      ],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }
    );
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(result);
    };
    child.on("error", () => {
      finish(new MediaError("Impossible de préparer l'image de couverture.", 500));
    });
    child.stdout.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new MediaError("Image de couverture trop volumineuse après préparation.", 400));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", () => {});
    child.on("close", (code) => {
      if (settled) return;
      const output = Buffer.concat(chunks);
      if (code !== 0 || output.length === 0 || !startsWithImageMagic(output)) {
        return finish(new MediaError("Image illisible : impossible de créer la couverture.", 400));
      }
      if (
        output.length < 8 ||
        !output.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ) {
        return finish(new MediaError("Préparation de la couverture impossible.", 500));
      }
      finish(null, output);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(buffer);
  });
}

// Convertit et redimensionne une image en PNG (640 px max) en mémoire.
// Le résultat est ensuite envoyé sur TikTok : aucun fichier local n'est écrit.
export function prepareCoverPng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new MediaError("Image vide ou illisible.", 400);
  }
  if (!startsWithImageMagic(buffer)) {
    throw new MediaError("Format d'image non pris en charge : utilise une image JPEG, PNG ou WebP.", 400);
  }
  return runCoverFfmpeg(buffer, ["-i", "pipe:0"]);
}

// Extrait une image fixe d'un flux vidéo H.264 (ex. segment TikTok).
export function prepareCoverPngFromH264(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new MediaError("Flux vidéo vide ou illisible.", 400);
  }
  return runCoverFfmpeg(buffer, ["-f", "h264", "-i", "pipe:0"]);
}

export {
  COVER_FILENAME,
  COVER_IMAGE_RE,
  MAX_DESCRIPTION,
  MAX_FOLDER_NAME,
  MAX_TITLE,
  MAX_FOLDER_DEPTH,
  sanitizeCover,
};
