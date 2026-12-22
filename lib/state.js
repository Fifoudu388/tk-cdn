// Sauvegarde d'état complète pour Dropbox : comptes (users.json), rangement
// des médias (media.json), données de job et couvertures. Le ZIP d'état est
// distinct des archives ZIP par contenu déjà envoyées dans /tk-cdn/<id>.zip.
import crypto from "node:crypto";
import fs from "node:fs";
import { createZipWriter, readZip } from "./archive.js";
import { config } from "./config.js";
import { listJobs, UUID_RE } from "./jobs.js";
import { exportMediaStore, legacyCoverFilePath } from "./media.js";
import { fetchCoverImage } from "./covers.js";
import { listLibraryCached, lookupLibraryImages } from "./tiktok.js";
import { exportUsersSnapshot } from "./users.js";
import { exportWorkerStoreSnapshot, prepareWorkerStoreSnapshot } from "./workers.js";

export const STATE_FORMAT = "tkcdn-state";
export const STATE_VERSION = 1;
export const STATE_FILENAME = "tkcdn-state.zip";
export const MAX_STATE_ARCHIVE_BYTES = 60 * 1024 * 1024;
const MAX_STATE_UNZIPPED_BYTES = 160 * 1024 * 1024;
const MAX_STATE_ENTRIES = 2500;
const MAX_FETCHED_COVER_BYTES = 12 * 1024 * 1024;

function stateError(message, statusCode = 400) {
  const error = new Error(message);
  error.userMessage = message;
  error.statusCode = statusCode;
  return error;
}

function itemLabel(name, contentId) {
  const label = typeof name === "string" && name.trim() ? name.trim() : null;
  return label || `Vidéo ${String(contentId).slice(0, 8)}`;
}

// Empreinte de l'état complet : comptes, rangement, données de job et
// configuration des workers (empreintes de jetons uniquement).
// Elle sert au planificateur pour éviter de renvoyer un état identique.
export function computeStateSignature() {
  const users = exportUsersSnapshot();
  const media = exportMediaStore();
  const workers = exportWorkerStoreSnapshot();
  const jobs = listJobs().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  // Empreinte calculée par morceaux : pas de copie complète des jobs ni de
  // grosse chaîne JSON intermédiaire en mémoire. Le résultat est identique à
  // JSON.stringify({ users, media, workers, jobs }).
  const hash = crypto.createHash("sha256");
  hash.update('{"users":');
  hash.update(JSON.stringify(users));
  hash.update(',"media":');
  hash.update(JSON.stringify(media));
  hash.update(',"workers":');
  hash.update(JSON.stringify(workers));
  hash.update(',"jobs":[');
  jobs.forEach((job, index) => {
    if (index > 0) hash.update(",");
    hash.update(JSON.stringify(job));
  });
  hash.update("]}");
  return hash.digest("hex").slice(0, 32);
}

// Indique si le serveur local contient des données qui méritent d'écraser la
// sauvegarde d'état distante (contenus, médias rangés, dossiers personnalisés).
// Un serveur vierge (admin seul, dossiers par défaut, aucun contenu) renvoie false.
export function hasSubstantiveState() {
  try {
    if (listJobs().length > 0) return true;
  } catch {
    return false;
  }
  try {
    if (exportWorkerStoreSnapshot().workers.length > 0) return true;
  } catch {
    // configuration des workers illisible : ne pas bloquer le reste
  }
  const media = exportMediaStore();
  for (const space of Object.values(media.users || {})) {
    if (!space || typeof space !== "object") continue;
    const items = space.items && typeof space.items === "object" ? Object.keys(space.items) : [];
    if (items.length > 0) return true;
    const folders = Array.isArray(space.folders) ? space.folders : [];
    const names = folders.map((folder) => String(folder?.name || "")).sort();
    const isDefault =
      folders.length === 2 && names[0] === "Film" && names[1] === "Série";
    if (!isDefault) return true;
  }
  return false;
}

async function fetchCoverBytes(cover, contentId, warnings, titlesById) {
  const label = itemLabel(titlesById.get(contentId), contentId);
  if (typeof cover?.webUri === "string" && cover.webUri) {
    if (config.tiktokConfigured) {
      try {
        const image = await fetchCoverImage(cover.webUri);
        const bytes = image.bytes;
        if (bytes.length > MAX_FETCHED_COVER_BYTES) {
          throw new Error("image trop volumineuse");
        }
        if (bytes.length > 0) return bytes;
        throw new Error("image vide");
      } catch (err) {
        warnings.push(
          `Couverture de « ${label} » non récupérée depuis TikTok pour la sauvegarde (${err.message}). La référence reste sauvegardée.`
        );
      }
    } else {
      warnings.push(
        `Couverture de « ${label} » non téléchargée : TikTok n'est pas configuré. La référence reste sauvegardée.`
      );
    }
  }
  // Ancienne couverture locale (avant migration TikTok) : copiée une dernière
  // fois dans la sauvegarde pour ne pas la perdre pendant la transition.
  try {
    const legacyPath = legacyCoverFilePath(contentId);
    const stat = fs.statSync(legacyPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_FETCHED_COVER_BYTES) {
      return fs.readFileSync(legacyPath);
    }
  } catch {
    // pas d'ancienne couverture locale
  }
  if (!cover?.webUri) {
    warnings.push(
      `Couverture de « ${label} » introuvable au moment de la sauvegarde : seule sa référence est sauvegardée.`
    );
  }
  return null;
}

// Construit le ZIP d'état complet à envoyer sur Dropbox.
export async function buildStateArchive({ fallbackCovers = null } = {}) {
  const users = exportUsersSnapshot();
  const media = exportMediaStore();
  const workers = exportWorkerStoreSnapshot();
  const jobs = listJobs().sort((a, b) => String(a.id).localeCompare(String(b.id)));

  // Écriture progressive : chaque entrée est compressée dès qu'elle est prête
  // (les octets bruts des couvertures ne s'accumulent pas en mémoire) et l'on
  // s'arrête dès que la limite de 60 Mo est dépassée.
  const writer = createZipWriter();
  const addEntry = (name, data) => {
    writer.add(name, data);
    if (writer.size() > MAX_STATE_ARCHIVE_BYTES) {
      throw stateError("La sauvegarde d'état dépasse la taille maximale autorisée (60 Mo).", 413);
    }
  };
  const warnings = [];
  const missingCovers = [];
  const manifest = {
    format: STATE_FORMAT,
    version: STATE_VERSION,
    createdAt: new Date().toISOString(),
    // Compte TikTok d'origine : signale un org_id/cookie différent à la restauration.
    tiktokOrgId: config.tiktok.orgId || null,
    users: Array.isArray(users.users) ? users.users.length : 0,
    folders: 0,
    items: 0,
    jobs: jobs.length,
    workers: workers.workers.length,
    covers: [],
  };

  // JSON compact : sauvegarde Dropbox plus légère et plus rapide à envoyer.
  addEntry("users.json", JSON.stringify(users));
  addEntry("media.json", JSON.stringify(media));
  addEntry("workers.json", JSON.stringify(workers));

  const titlesById = new Map();
  const covers = new Map();
  for (const [username, space] of Object.entries(media.users || {})) {
    if (!space || typeof space !== "object") continue;
    manifest.folders += Array.isArray(space.folders) ? space.folders.length : 0;
    for (const [contentId, entry] of Object.entries(space.items || {})) {
      if (!entry || typeof entry !== "object") continue;
      manifest.items++;
      if (typeof entry.title === "string" && entry.title.trim()) {
        titlesById.set(contentId, entry.title.trim());
      }
      if (entry.cover && typeof entry.cover === "object" && UUID_RE.test(contentId)) {
        if (!covers.has(contentId)) covers.set(contentId, entry.cover);
      }
    }
  }

  // Couvertures téléchargées par petits lots en parallèle (6 à la fois) tout
  // en gardant l'ordre du manifeste et l'arrêt précoce au-delà de 60 Mo.
  // Les URLs CDN de toutes les couvertures sont d'abord résolues en une seule
  // lecture de la bibliothèque (au lieu d'une lecture par couverture).
  const COVER_FETCH_CONCURRENCY = 6;
  const coverEntries = [...covers.entries()];
  if (config.tiktokConfigured && coverEntries.length > 0) {
    const webUris = [
      ...new Set(
        coverEntries
          .map(([, cover]) => cover?.webUri)
          .filter((uri) => typeof uri === "string" && uri)
      ),
    ];
    if (webUris.length > 0) {
      try {
        const library = await listLibraryCached();
        await lookupLibraryImages({ webUris, seed: library });
      } catch {
        // Chaque couverture gère sa propre erreur dans fetchCoverBytes.
      }
    }
  }
  for (let start = 0; start < coverEntries.length; start += COVER_FETCH_CONCURRENCY) {
    const batch = coverEntries.slice(start, start + COVER_FETCH_CONCURRENCY);
    const fetched = await Promise.all(
      batch.map(async ([contentId, cover]) => {
        const itemWarnings = [];
        const bytes = await fetchCoverBytes(cover, contentId, itemWarnings, titlesById);
        return { contentId, cover, bytes, warnings: itemWarnings };
      })
    );
    for (const { contentId, cover, bytes: fetchedBytes, warnings: itemWarnings } of fetched) {
      warnings.push(...itemWarnings);
      let bytes = fetchedBytes;
      if (!bytes && fallbackCovers instanceof Map && fallbackCovers.has(contentId)) {
        const fallback = fallbackCovers.get(contentId);
        if (Buffer.isBuffer(fallback) && fallback.length > 0) {
          bytes = fallback;
          warnings.push(
            `Couverture de « ${itemLabel(titlesById.get(contentId), contentId)} » non récupérée depuis TikTok : octets conservés depuis la sauvegarde Dropbox précédente.`
          );
        }
      }
      if (!bytes) {
        missingCovers.push(contentId);
        continue;
      }
      const filename = `covers/${contentId}.bin`;
      addEntry(filename, bytes);
      manifest.covers.push({
        contentId,
        filename,
        imageName: cover.imageName || null,
        webUri: cover.webUri || null,
        fileId: cover.fileId || null,
        source: cover.source || null,
        bytes: bytes.length,
      });
    }
  }

  for (const job of jobs) {
    if (!job?.id || !UUID_RE.test(job.id)) continue;
    addEntry(`jobs/${job.id}.json`, JSON.stringify(job));
  }
  addEntry("manifest.json", JSON.stringify(manifest, null, 2));

  const buffer = writer.finish();
  if (buffer.length > MAX_STATE_ARCHIVE_BYTES) {
    throw stateError("La sauvegarde d'état dépasse la taille maximale autorisée (60 Mo).", 413);
  }
  return {
    buffer,
    filename: STATE_FILENAME,
    manifest,
    warnings,
    missingCovers,
    summary: {
      users: manifest.users,
      folders: manifest.folders,
      items: manifest.items,
      jobs: manifest.jobs,
      workers: manifest.workers,
      covers: manifest.covers.length,
    },
  };
}

function checkStateBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw stateError("Sauvegarde d'état Dropbox vide ou illisible.");
  }
  if (buffer.length > MAX_STATE_ARCHIVE_BYTES) {
    throw stateError("Sauvegarde d'état trop volumineuse (60 Mo maximum).", 413);
  }
}

function readStateZip(buffer, filter = null) {
  checkStateBuffer(buffer);
  try {
    const limits = { maxEntries: MAX_STATE_ENTRIES, maxBytes: MAX_STATE_UNZIPPED_BYTES };
    if (typeof filter === "function") limits.filter = filter;
    return readZip(buffer, limits);
  } catch (err) {
    throw stateError(err.userMessage || err.message || "Sauvegarde d'état invalide.");
  }
}

// Ne lit que la configuration des workers d'une sauvegarde d'état (au démarrage,
// sans décompresser les comptes, les jobs ni les couvertures). Renvoie null si
// la sauvegarde ne contient pas workers.json (ancienne sauvegarde).
export function parseStateWorkersOnly(buffer) {
  const entries = readStateZip(buffer, (name) => name === "manifest.json" || name === "workers.json");
  const files = new Map(entries.map((entry) => [entry.name, entry.data]));
  const manifestData = files.get("manifest.json");
  if (!manifestData) throw stateError("Sauvegarde d'état invalide : manifest.json manquant.");
  let manifest;
  try {
    manifest = JSON.parse(manifestData.toString("utf8"));
  } catch {
    throw stateError("Sauvegarde d'état invalide : manifest.json illisible.");
  }
  if (manifest?.format !== STATE_FORMAT || manifest?.version !== STATE_VERSION) {
    throw stateError("Sauvegarde d'état non reconnue (format ou version inattendu).");
  }
  const workersData = files.get("workers.json");
  if (!workersData) return null;
  let rawWorkers;
  try {
    rawWorkers = JSON.parse(workersData.toString("utf8"));
  } catch {
    throw stateError("Sauvegarde d'état invalide : configuration des workers illisible.");
  }
  try {
    return prepareWorkerStoreSnapshot(rawWorkers);
  } catch (err) {
    throw stateError(`Sauvegarde d'état invalide : ${err.message}`);
  }
}

// N'extrait que les couvertures demandées d'une sauvegarde d'état (reprise des
// octets manquants avant un nouvel envoi), sans décompresser le reste.
export function extractStateCovers(buffer, contentIds) {
  const wanted = new Set([...contentIds].map((id) => String(id).toLowerCase()));
  if (wanted.size === 0) return new Map();
  const coverId = (name) => {
    if (!name.startsWith("covers/") || !name.endsWith(".bin")) return null;
    return name.slice("covers/".length, -".bin".length).toLowerCase();
  };
  const entries = readStateZip(buffer, (name) => {
    const id = coverId(name);
    return Boolean(id) && wanted.has(id);
  });
  const covers = new Map();
  for (const entry of entries) {
    const id = coverId(entry.name);
    if (id && entry.data.length > 0) covers.set(id, entry.data);
  }
  return covers;
}

// Lit et valide une sauvegarde d'état téléchargée depuis Dropbox.
export function parseStateArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw stateError("Sauvegarde d'état Dropbox vide ou illisible.");
  }
  if (buffer.length > MAX_STATE_ARCHIVE_BYTES) {
    throw stateError("Sauvegarde d'état trop volumineuse (60 Mo maximum).", 413);
  }
  let entries;
  try {
    entries = readZip(buffer, {
      maxEntries: MAX_STATE_ENTRIES,
      maxBytes: MAX_STATE_UNZIPPED_BYTES,
    });
  } catch (err) {
    throw stateError(err.userMessage || err.message || "Sauvegarde d'état invalide.");
  }
  const files = new Map(entries.map((entry) => [entry.name, entry.data]));
  const manifestData = files.get("manifest.json");
  if (!manifestData) throw stateError("Sauvegarde d'état invalide : manifest.json manquant.");
  let manifest;
  try {
    manifest = JSON.parse(manifestData.toString("utf8"));
  } catch {
    throw stateError("Sauvegarde d'état invalide : manifest.json illisible.");
  }
  if (manifest?.format !== STATE_FORMAT || manifest?.version !== STATE_VERSION) {
    throw stateError("Sauvegarde d'état non reconnue (format ou version inattendu).");
  }

  const usersData = files.get("users.json");
  const mediaData = files.get("media.json");
  if (!usersData) throw stateError("Sauvegarde d'état incomplète : users.json manquant.");
  if (!mediaData) throw stateError("Sauvegarde d'état incomplète : media.json manquant.");
  let users;
  let media;
  try {
    users = JSON.parse(usersData.toString("utf8"));
    media = JSON.parse(mediaData.toString("utf8"));
  } catch {
    throw stateError("Sauvegarde d'état invalide : comptes ou médias illisibles.");
  }
  if (!users || !Array.isArray(users.users)) {
    throw stateError("Sauvegarde d'état invalide : comptes illisibles.");
  }
  if (!media || !media.users || typeof media.users !== "object" || Array.isArray(media.users)) {
    throw stateError("Sauvegarde d'état invalide : médias illisibles.");
  }

  const jobs = new Map();
  for (const [name, data] of files) {
    if (!name.startsWith("jobs/") || !name.endsWith(".json")) continue;
    const id = name.slice("jobs/".length, -".json".length).toLowerCase();
    if (!UUID_RE.test(id)) continue;
    try {
      const job = JSON.parse(data.toString("utf8"));
      if (!job || job.id !== id) continue;
      jobs.set(id, job);
    } catch {
      // Un instantané de job illisible ne doit pas bloquer le reste.
    }
  }

  const covers = new Map();
  for (const [name, data] of files) {
    if (!name.startsWith("covers/") || !name.endsWith(".bin")) continue;
    const contentId = name.slice("covers/".length, -".bin".length).toLowerCase();
    if (!UUID_RE.test(contentId) || data.length === 0) continue;
    covers.set(contentId, data);
  }

  // Configuration des workers : absente des anciennes sauvegardes (workers =
  // null), validée strictement si présente. Uniquement des empreintes.
  let workers = null;
  const workersData = files.get("workers.json");
  if (workersData) {
    let rawWorkers;
    try {
      rawWorkers = JSON.parse(workersData.toString("utf8"));
    } catch {
      throw stateError("Sauvegarde d'état invalide : configuration des workers illisible.");
    }
    try {
      workers = prepareWorkerStoreSnapshot(rawWorkers);
    } catch (err) {
      throw stateError(`Sauvegarde d'état invalide : ${err.message}`);
    }
  }

  return { manifest, users, media, jobs, covers, workers };
}
