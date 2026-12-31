import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import express from "express";
import multer from "multer";
import { buildBackupArchive, importBackupArchive, MAX_ARCHIVE_BYTES } from "./lib/archive.js";
import { compressionMiddleware, createAssets } from "./lib/assets.js";
import { parseStateArchive, STATE_FILENAME } from "./lib/state.js";
import {
  clearLoginFailures,
  clearLoginIpFailures,
  clearSessionCookie,
  createDirectLinkToken,
  DIRECT_LINK_TTL_MS,
  getSessionUser,
  loginAttemptKey,
  loginIpRetrySeconds,
  loginRetrySeconds,
  recordLoginFailure,
  recordLoginIpFailure,
  revokeSessionFromRequest,
  secureCookieRequired,
  setSessionCookie,
  SESSION_TTL_MS,
  verifyDirectLinkToken,
} from "./lib/auth.js";
import { config } from "./lib/config.js";
import { fetchCoverImage } from "./lib/covers.js";
import { jobLibraryDateScope as computeJobLibraryDateScope } from "./lib/library-scope.js";
import {
  backupSignature,
  downloadRemoteArchive,
  downloadRemoteState,
  listRemoteArchives,
  restoreWorkersFromRemoteState,
  scheduleStateBackup,
  sendContentToDropbox,
  sendStateToDropbox,
  startDropboxScheduler,
} from "./lib/dropbox.js";
import {
  ACTIVE_STATUSES,
  collectJobSegments,
  getJob,
  isLateFailure,
  listJobs,
  migrateLegacyJobOwners,
  segmentNameForJob,
  publicJob,
  queuePositions,
  removeJob,
  saveJob,
  updateJob,
  UUID_RE,
} from "./lib/jobs.js";
import { extractSegment } from "./lib/png.js";
import {
  applyMediaStore,
  clearItemCover,
  COVER_IMAGE_RE,
  createFolder,
  createPublicPlayToken,
  deleteFolder,
  disableFolderPublicShare,
  enableFolderPublicShare,
  ensureItemPublicToken,
  ensureUserSpace,
  exportMediaStore,
  findMediaEntryById,
  findPublicFolderAccess,
  findPublicMediaAccess,
  getItemPublicToken,
  getMediaState,
  importMediaStore,
  mediaStoreSummary,
  normalizeClientIp,
  purgeExpiredPublicPlayTokens,
  legacyCoverFilePath,
  makeCoverImageName,
  MediaError,
  extractH264FromTs,
  prepareCoverPng,
  prepareMediaStore,
  prepareCoverPngFromH264,
  removeLegacyCoverFile,
  removeMediaItemEverywhere,
  renameFolder,
  resetFolderPublicShareToken,
  resetPublicShareToken,
  restoreItem,
  revokePublicPlayTokens,
  setItemCover,
  setMediaChangeHandler,
  syncPublicTokenFiles,
  trashItem,
  updateMediaItem,
  verifyPublicPlayToken,
} from "./lib/media.js";
import {
  ensureValidPlaylist,
  isBundleJob,
  isBundleSegment,
  rewritePlaylist,
  validateWorkerPlaylist,
} from "./lib/playlist.js";
import {
  fetchHfSegment,
  isHfJob,
  isHfSegment,
} from "./lib/huggingface.js";
import { renderPublicFolderError, renderPublicFolderPage } from "./lib/public-folder.js";
import {
  buildPublicMediaList,
  buildPublicStatus,
  PUBLIC_ERROR_MESSAGE,
} from "./lib/public-status.js";
import { buildStorageReport, cleanupStorage } from "./lib/storage.js";
import {
  buildLegacyCleanupInventory,
  getLegacyCleanupState,
  startLegacyCleanup,
} from "./lib/legacy-cleanup.js";
import {
  buildArchiveCleanupInventory,
  getArchiveCleanupState,
  startArchiveCleanup,
} from "./lib/archive-cleanup.js";
import { installConsoleCapture, queryServerLogs } from "./lib/server-log.js";
import { sendTelegramTest } from "./lib/telegram.js";
import {
  formatRemoteBytes,
  formatRemoteDuration,
  openRemoteMedia,
  probeRemoteMedia,
  RemoteMediaError,
  remoteUrlForLog,
} from "./lib/remote-media.js";
import {
  enqueueJobFromStream,
  enqueuePendingUploads,
  enqueueRemoteJob,
  finalizeWorkerJob,
  resumeJob,
  runQueuedLocalJob,
  startJobFromStream,
} from "./lib/pipeline.js";
import { attachRelayHttp } from "./lib/upload-relay.js";
import {
  addWorkerBundle,
  addWorkerSegment,
  canAcceptDistributedUpload,
  cancelWorkerJob,
  claimWorkerJob,
  confirmWorkerSourceSpooled,
  createManagedWorker,
  deleteManagedWorker,
  failWorkerJob,
  heartbeatIntervalMs,
  heartbeatWorker,
  isDistributedMode,
  listWorkersView,
  prepareWorkerStoreSnapshot,
  progressWorkerJob,
  progressWorkerSegmentSource,
  requestWorkerUpdate,
  restoreWorkerStore,
  setWorkerPriority,
  setWorkerStoreChangeHandler,
  startWorkerManager,
  validateWorkerLease,
  WorkerError,
  workerAuthFromRequest,
} from "./lib/workers.js";
import { getWorkerPackage, workerPackageInfo } from "./lib/worker-package.js";
import {
  deleteImages,
  getCatalogSweepState,
  getLibrarySnapshot,
  getScanRateLimitState,
  getUrlResolutionState,
  invalidateImageUrls,
  isUrlResolutionBusy,
  invalidateLibraryCache,
  listLibrary,
  listLibraryCached,
  lookupLibraryImages,
  prefetchImageUrls,
  refreshLibraryInBackground,
  resolveImageUrls,
  resolveImageUrlsBatchBounded,
  resolveImageUrlsBounded,
  restoreCachedUrls,
  snapshotCachedUrls,
  startCatalogSweep,
  subscribeLibrary,
  uploadPng,
  webUriFromImageUrl,
} from "./lib/tiktok.js";
import {
  collectMediaUrlRefreshCandidates,
  createMediaUrlRefreshScheduler,
} from "./lib/url-refresh.js";
import {
  applyUsersSnapshot,
  importUsersSnapshot,
  initUsers,
  prepareUsersSnapshot,
  publicUser,
  verifyCredentials,
} from "./lib/users.js";

// Toutes les sorties console (log, info, warn, error) sont copiées dans le
// tampon circulaire du Dashboard, sans modifier les appels existants. Les
// données sensibles sont masquées et aucun fichier n'est écrit.
installConsoleCapture();

// Toute modification de la configuration des workers (création, révocation,
// mise à jour, version) déclenche une sauvegarde d'état Dropbox immédiate.
setWorkerStoreChangeHandler(() => {
  scheduleStateBackup("changement de la configuration des workers");
});

// Toute création, réinitialisation ou révocation d'un jeton public (média ou
// dossier) déclenche une sauvegarde d'état Dropbox immédiate : la sauvegarde
// ne reste pas en retard sur le magasin des médias.
setMediaChangeHandler(() => {
  scheduleStateBackup("changement de jeton public");
});

// tk-cdn n'est plus public : sans ADMIN_USER / ADMIN_PASSWORD, le serveur
// refuse de démarrer au lieu de rester ouvert à tous.
if (!config.admin.user || !config.admin.password) {
  console.error(
    "Démarrage refusé : ADMIN_USER et ADMIN_PASSWORD manquent. Définis ces deux variables (fichier .env ou variables d'environnement/Railway) pour protéger l'accès à tk-cdn, puis redémarre le serveur."
  );
  process.exit(1);
}
try {
  initUsers();
} catch (err) {
  console.error(`Démarrage refusé : ${err.message}`);
  process.exit(1);
}

for (const dir of [config.outputsDir, config.tmpDir]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// Les contenus déjà existants (job.json sans propriétaire) sont rattachés à l'admin.
try {
  const migrated = await migrateLegacyJobOwners(config.admin.user);
  if (migrated > 0) {
    console.log(
      `${migrated} contenu(s) existant(s) rattaché(s) au compte admin « ${config.admin.user} ».`
    );
  }
} catch (err) {
  console.warn("Rattachement des anciens contenus à l'admin impossible :", err.message);
}

// Nettoie les fichiers d'envoi abandonnés (plus de 24 h) au démarrage.
async function cleanStaleUploads() {
  try {
    const names = await fsp.readdir(config.tmpDir);
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const name of names) {
      const filePath = path.join(config.tmpDir, name);
      try {
        const stat = await fsp.stat(filePath);
        if (stat.isFile() && stat.mtimeMs < cutoff) await fsp.rm(filePath, { force: true });
      } catch {
        // fichier déjà supprimé ou inaccessible
      }
    }
  } catch {
    // dossier temporaire absent ou illisible
  }
}
void cleanStaleUploads();

const app = express();
app.disable("x-powered-by");

// Fichiers publics en mémoire (version + gzip/brotli) et compression des
// réponses dynamiques selon Accept-Encoding.
// Version allégée de hls.js (sans sous-titres, EME ni télémétrie) : même
// lecture HLS/AES-128, fichier nettement plus petit à télécharger.
const hlsPath = path.join(config.root, "node_modules", "hls.js", "dist", "hls.light.min.js");
const assets = createAssets({ publicDir: config.publicDir, hlsPath });

// Railway place un proxy devant l'application. Ce proxy ajoute l'IP réelle du
// visiteur à la fin de X-Forwarded-For : faire confiance à un seul saut (le
// proxy Railway) permet de lire cette valeur ajoutée par Railway et d'ignorer
// ce qu'un client aurait pu écrire lui-même dans l'en-tête.
app.set("trust proxy", 1);

// En-têtes de sécurité communs à toutes les réponses (pages, API, player,
// partages publics). frame-ancestors 'self' autorise uniquement l'iframe du
// player privé dans l'interface admin, jamais un site externe.
// Protection CSRF en défense en profondeur : sur une méthode mutante, si le
// navigateur envoie Origin il doit correspondre à l'hôte du Dashboard. Les
// clients sans Origin (workers, curl, tests) restent acceptés ; SameSite=Lax
// protège déjà le cookie en navigation croisée.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const mutatingPath =
    req.path.startsWith("/api/") || req.path === "/upload" || req.path === "/upload-url";
  if (!mutatingPath) return next();
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!origin) return next();
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return res.status(403).json({ error: "Origine de la requête refusée." });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return res.status(403).json({ error: "Origine de la requête refusée." });
  }
  const hosts = [
    String(req.headers.host || "").trim().toLowerCase(),
    String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase(),
  ].filter(Boolean);
  if (!hosts.includes(parsed.host.toLowerCase())) {
    return res.status(403).json({ error: "Origine de la requête refusée." });
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader(
    "Content-Security-Policy",
    "frame-ancestors 'self'; base-uri 'self'; object-src 'none'"
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (secureCookieRequired(req)) {
    res.setHeader("Strict-Transport-Security", "max-age=15552000");
  }
  next();
});

app.use(compressionMiddleware());

// Envoi vidéo : le fichier part directement dans le pipeline (lu en flux par
// FFmpeg), sans être écrit en entier sur disque. Le repli disque n'est fait
// que pour un MP4 dont l'index (moov) est à la fin du fichier.
const upload = multer({
  storage: {
    _handleFile(req, file, cb) {
      const requested = Math.round(Number(req.query.seg ?? req.body?.seg) || 6);
      const seg = Math.max(2, Math.min(10, requested));
      const requestedId = typeof req.query.id === "string" ? req.query.id : null;
      const contentLength = Number(req.headers["content-length"]);
      const rawUploadSize = Number(req.headers["x-upload-size"]);
      const fileSize =
        Number.isFinite(rawUploadSize) && rawUploadSize > 0 ? rawUploadSize : null;
      const meta = {
        name: cleanFileName(file.originalname),
        size: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null,
        fileSize,
        owner: req.user?.username || null,
      };
      const distributed = isDistributedMode();
      if (distributed && !canAcceptDistributedUpload()) {
        try {
          file.stream.destroy();
        } catch {}
        req.resume?.();
        cb(
          new WorkerError(
            "Aucun worker n'est joignable pour recevoir la vidéo. Vérifie qu'un worker est en ligne (ou active le worker local), puis renvoie la vidéo.",
            503
          )
        );
        return;
      }
      const startPipeline = distributed ? enqueueJobFromStream : startJobFromStream;
      startPipeline(file.stream, seg, meta, requestedId)
        .then(({ job, uploadDone }) => {
          req.streamJob = job;
          uploadDone.then(
            (bytes) => cb(null, { size: bytes, jobId: job.id, originalname: file.originalname }),
            (err) => cb(err)
          );
        })
        .catch((err) => cb(err));
    },
    _removeFile(req, file, cb) {
      cb(null);
    },
  },
  limits: { fileSize: 8 * 1024 * 1024 * 1024, files: 1 }, // 8 Go
});

// Archives de sauvegarde : petites, gardées en mémoire le temps de l'import.
const archiveUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }, // 10 Mo
});

// ---------- Connexion, sessions et contrôle d'accès ----------

const loginPagePath = path.join(config.publicDir, "login.html");
const homePagePath = path.join(config.publicDir, "home.html");

app.get("/login", (req, res) => {
  if (getSessionUser(req)) return res.redirect(302, "/");
  if (!assets.sendEntry(req, res, loginPagePath, { cacheControl: "no-store" })) {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(loginPagePath);
  }
});

app.post("/api/auth/login", express.json({ limit: "16kb" }), async (req, res) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password) {
    return res.status(400).json({ error: "Renseigne ton identifiant et ton mot de passe." });
  }
  if (username.length > 64 || password.length > 1024) {
    return res.status(400).json({ error: "Identifiant ou mot de passe invalide." });
  }
  const key = loginAttemptKey(req, username);
  const retrySeconds = Math.max(loginRetrySeconds(key), loginIpRetrySeconds(req));
  if (retrySeconds > 0) {
    res.setHeader("Retry-After", String(retrySeconds));
    return res.status(429).json({
      error: `Trop d'essais de connexion. Réessaie dans ${Math.max(1, Math.ceil(retrySeconds / 60))} min.`,
    });
  }
  try {
    const user = await verifyCredentials(username, password);
    if (!user) {
      recordLoginFailure(key);
      recordLoginIpFailure(req);
      return res.status(401).json({ error: "Identifiant ou mot de passe incorrect." });
    }
    clearLoginFailures(key);
    clearLoginIpFailures(req);
    setSessionCookie(req, res, user.username);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      user,
      sessionDays: Math.round(SESSION_TTL_MS / 86_400_000),
    });
  } catch (err) {
    console.error("[auth login]", err.message);
    res.status(500).json({
      error: "Connexion impossible pour le moment. Réessaie dans un instant.",
    });
  }
});

app.post("/api/auth/logout", (req, res) => {
  // Révoque aussi le cookie côté serveur : un cookie copié avant la
  // déconnexion reste refusé jusqu'à son expiration.
  revokeSessionFromRequest(req);
  clearSessionCookie(req, res);
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: "Connexion requise." });
  res.setHeader("Cache-Control", "no-store");
  res.json({ user });
});

// L'inscription publique est préparée (lib/users.js) mais reste fermée.
app.post("/api/auth/register", (req, res) => {
  res.status(403).json({ error: "L'inscription publique est désactivée pour le moment." });
});

// IP du visiteur pour les limites du player public : req.ip tient compte du
// proxy Railway (un seul saut) et n'accepte pas une valeur forgée par le client.
function clientIpFromRequest(req) {
  return (
    normalizeClientIp(req.ip) ||
    normalizeClientIp(req.socket?.remoteAddress) ||
    ""
  );
}

// ---------- API des workers FFmpeg (authentification par jeton Bearer) ----------

const workerAuthFailures = new Map();

function requireWorkerAuth(req, res) {
  const ip = clientIpFromRequest(req) || "inconnu";
  const now = Date.now();
  const blocked = workerAuthFailures.get(ip);
  if (blocked?.lockedUntil && blocked.lockedUntil > now) {
    res.status(429).json({ error: "Trop de tentatives d'authentification worker. Réessaie plus tard." });
    return null;
  }
  const auth = workerAuthFromRequest(req);
  if (!auth) {
    const current =
      blocked && now - blocked.firstAt <= 15 * 60_000
        ? blocked
        : { count: 0, firstAt: now, lockedUntil: 0 };
    current.count += 1;
    if (current.count >= 30) current.lockedUntil = now + 10 * 60_000;
    workerAuthFailures.set(ip, current);
    if (workerAuthFailures.size > 2000) {
      for (const [key, value] of workerAuthFailures) {
        if (!(value.lockedUntil > now) && now - value.firstAt > 15 * 60_000) {
          workerAuthFailures.delete(key);
        }
      }
      while (workerAuthFailures.size > 5000) {
        workerAuthFailures.delete(workerAuthFailures.keys().next().value);
      }
    }
    res.status(401).json({ error: "Jeton worker invalide ou absent." });
    return null;
  }
  workerAuthFailures.delete(ip);
  return auth;
}

function sendWorkerResult(res, result, okStatus = 200) {
  res.setHeader("Cache-Control", "no-store");
  if (result?.ok === false) {
    return res.status(result.status || 400).json({ error: result.error || "Requête refusée." });
  }
  res.status(okStatus).json(result);
}

app.post("/api/workers/heartbeat", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const result = await heartbeatWorker(auth, req.body || {});
    sendWorkerResult(res, result);
  } catch (err) {
    console.error("[workers heartbeat]", err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/claim", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const result = await claimWorkerJob(auth, req.body || {});
    sendWorkerResult(res, result);
  } catch (err) {
    console.error("[workers claim]", err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

// Paquet de mise à jour du worker (source + version + empreinte SHA-256).
// Authentifié par le jeton worker ; aucun secret n'est inclus dans le paquet.
app.get("/api/workers/package", (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json({ ok: true, ...workerPackageInfo({ root: config.root }) });
  } catch (err) {
    console.error("[workers package]", err.message);
    res.status(500).json({ error: "Paquet worker indisponible." });
  }
});

app.get("/api/workers/package/download", (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const pkg = getWorkerPackage({ root: config.root });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Length", String(pkg.buffer.length));
    res.setHeader("X-Worker-Version", pkg.version);
    res.setHeader("X-Worker-Checksum", pkg.checksum);
    res.setHeader("Content-Disposition", `attachment; filename="tk-worker-${pkg.version}.zip"`);
    res.send(pkg.buffer);
  } catch (err) {
    console.error("[workers package download]", err.message);
    res.status(500).json({ error: "Paquet worker indisponible." });
  }
});

app.get("/api/workers/jobs/:id/source", async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  const leaseId = typeof req.headers["x-worker-lease"] === "string"
    ? req.headers["x-worker-lease"]
    : "";
  try {
    const check = await progressWorkerSegmentSource(auth.workerId, req.params.id, leaseId);
    if (!check.ok) {
      return res.status(check.status || 409).json({ error: check.error || "Accès refusé." });
    }
    if (check.relay) {
      const attach = attachRelayHttp(req.params.id, res);
      if (!attach.ok) {
        return res
          .status(attach.status || 409)
          .json({ error: attach.error || "Envoi de la vidéo indisponible." });
      }
      return;
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(check.size));
    res.setHeader("Content-Disposition", "attachment; filename=\"source\"");
    res.setHeader("Cache-Control", "no-store");
    const stream = fs.createReadStream(check.path);
    stream.on("error", (err) => {
      console.error(`[workers source ${req.params.id}]`, err.message);
      if (!res.headersSent) res.status(500).json({ error: "Lecture de la vidéo source impossible." });
      else res.destroy();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    console.error(`[workers source ${req.params.id}]`, err.message);
    if (!res.headersSent) res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/source-spooled", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await confirmWorkerSourceSpooled(auth.workerId, req.params.id, body.leaseId, body);
    sendWorkerResult(res, result);
  } catch (err) {
    console.error(`[workers source-spooled ${req.params.id}]`, err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/progress", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await progressWorkerJob(auth.workerId, req.params.id, body.leaseId, body);
    sendWorkerResult(res, result);
  } catch (err) {
    console.error(`[workers progress ${req.params.id}]`, err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/segment", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await addWorkerSegment(auth.workerId, req.params.id, body.leaseId, body);
    sendWorkerResult(res, result);
  } catch (err) {
    console.error(`[workers segment ${req.params.id}]`, err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/bundle", express.json({ limit: "2mb" }), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await addWorkerBundle(auth.workerId, req.params.id, body.leaseId, body);
    sendWorkerResult(res, result);
  } catch (err) {
    console.error(`[workers bundle ${req.params.id}]`, err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/fail", express.json(), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await failWorkerJob(auth.workerId, req.params.id, body.leaseId, body);
    sendWorkerResult(res, result);
  } catch (err) {
    console.error(`[workers fail ${req.params.id}]`, err.message);
    res.status(500).json({ error: "Erreur interne du serveur." });
  }
});

app.post("/api/workers/jobs/:id/complete", express.json({ limit: "2mb" }), async (req, res) => {
  const auth = requireWorkerAuth(req, res);
  if (!auth) return;
  const { id } = req.params;
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    const check = validateWorkerLease(auth.workerId, id, body.leaseId);
    if (!check.ok) return sendWorkerResult(res, check);
    const job = check.job;
    const playlist = typeof body.playlist === "string" ? body.playlist : "";
    const playlistError = validateWorkerPlaylist(playlist, job);
    if (playlistError) {
      const status = /Aucun segment/.test(playlistError) ? 409 : 400;
      return res.status(status).json({ error: playlistError });
    }
    // Double contrôle avant écriture : le fichier stocké ne doit jamais
    // contenir autre chose qu'un manifeste HLS valide pour ce job.
    if (validateWorkerPlaylist(playlist, job) !== null || !playlist.startsWith("#EXTM3U")) {
      return res.status(400).json({ error: "Playlist invalide envoyée par le worker." });
    }
    const jobDir = path.join(config.outputsDir, id);
    const playlistPath = path.join(jobDir, "master.m3u8");
    const tmpPath = path.join(
      jobDir,
      `.master.m3u8.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
    );
    const rawDuration = Number(body.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
    const rawSourceBytes = Number(body.sourceBytes);
    const sourceBytes =
      Number.isFinite(rawSourceBytes) && rawSourceBytes > 0 ? Math.round(rawSourceBytes) : null;
    // Verrou de finalisation posé de façon synchrone : une requête /fail ou
    // /progress concurrente est refusée (409) et le bail n'expire plus.
    updateJob(id, { completing: true });
    try {
      await fsp.writeFile(tmpPath, playlist, { encoding: "utf8", mode: 0o600 });
      await fsp.rename(tmpPath, playlistPath);
      await finalizeWorkerJob(job, { duration, sourceBytes });
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, id, status: "done" });
    } catch (err) {
      updateJob(id, { completing: false });
      throw err;
    }
  } catch (err) {
    console.error(`[workers complete ${id}]`, err.message);
    console.error("[workers complete]", err.userMessage || err.message);
    res.status(500).json({
      error: visitorErrorMessage(err.userMessage || err.message, "Finalisation impossible pour le moment."),
    });
  }
});

// Tout le reste exige une session valide : pages, API, flux HLS et clé AES.
// Seul le lecteur public (page + scripts nécessaires) et les routes
// /api/public/player/... (jetons de lecture éphémères liés à l'IP) sont
// accessibles sans session.
const PUBLIC_STATIC_PATHS = new Set([
  "/login",
  "/partage",
  "/style.css",
  "/player.html",
  "/status.html",
  "/js/player.js",
  "/vendor/hls.min.js",
]);

// ---------- CORS du player public (sites externes autorisés) ----------

// Seules les routes publiques du player acceptent l'origine d'un autre site
// (liste CORS_ORIGINS, https://alpha-visionary.xo.je par défaut). L'origine
// est renvoyée telle quelle quand elle est autorisée, jamais « * » : ces
// routes manipulent un jeton de lecture éphémère. Les routes privées
// (/api/media, /api/contents, /api/jobs, /api/status, /hls, /key) restent
// sans CORS et sans changement. Le préflight OPTIONS est traité ici, avant le
// contrôle de session : il ne demande jamais d'authentification.
const CORS_PUBLIC_PLAYER_PATHS = new Set([
  "/player.html",
  "/status.html",
  "/style.css",
  "/js/player.js",
  "/vendor/hls.min.js",
]);
const CORS_ORIGINS = new Set(config.corsOrigins);
const CORS_ALLOWED_METHODS = "GET, OPTIONS";
const CORS_ALLOWED_HEADERS =
  "Accept, Cache-Control, Content-Type, If-Modified-Since, If-None-Match, Pragma, Range, X-API-Key";
const CORS_EXPOSED_HEADERS =
  "Accept-Ranges, Cache-Control, Content-Length, Content-Range, Content-Type, Pragma, RateLimit-Limit, RateLimit-Policy, RateLimit-Remaining, RateLimit-Reset, Retry-After";

function isPublicPlayerCorsPath(pathname) {
  return (
    CORS_PUBLIC_PLAYER_PATHS.has(pathname) ||
    pathname.startsWith("/api/public/player/") ||
    pathname === "/api/public/status" ||
    pathname.startsWith("/api/public/status/")
  );
}

app.use((req, res, next) => {
  if (!isPublicPlayerCorsPath(req.path)) return next();
  res.vary("Origin");
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  const allowed = Boolean(origin) && CORS_ORIGINS.has(origin);
  if (req.method === "OPTIONS") {
    res.setHeader("Cache-Control", "no-store");
    if (!origin) return res.status(204).end();
    if (!allowed) return res.status(403).end();
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS);
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
    res.setHeader("Access-Control-Max-Age", "600");
    return res.status(204).end();
  }
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS);
  }
  next();
});

// Page d'accueil publique : la landing pour les visiteurs, le Dashboard pour
// les sessions ouvertes. Aucune donnée privée n'est servie sans session.
app.get("/", (req, res, next) => {
  if (getSessionUser(req)) return next();
  if (assets.sendEntry(req, res, homePagePath, { cacheControl: "no-store" })) return;
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(homePagePath);
});

app.use((req, res, next) => {
  if (req.method === "GET" && PUBLIC_STATIC_PATHS.has(req.path)) return next();
  // Polices auto-hébergées : publiques (landing, connexion, player).
  if (req.method === "GET" && /^\/fonts\/[A-Za-z0-9._-]+\.(woff2|woff)$/.test(req.path)) return next();
  if (req.method === "GET" && req.path === "/login.html") return res.redirect(302, "/login");
  // Lien m3u8 direct : pas de cookie exigé, le jeton signé est vérifié par la route.
  if (req.method === "GET" && req.path.startsWith("/hls-direct/")) return next();
  // Lecteur public et dossier partagé : chaque route vérifie son jeton.
  if (req.method === "GET" && req.path.startsWith("/api/public/player/")) return next();
  if (req.method === "GET" && (req.path === "/api/public/status" || req.path.startsWith("/api/public/status/"))) return next();
  if (req.method === "GET" && req.path.startsWith("/api/public/folder/")) return next();
  if (req.method === "GET" && req.path.startsWith("/partage/")) return next();
  const user = getSessionUser(req);
  if (user) {
    req.user = user;
    return next();
  }
  if (req.path.startsWith("/api/") || req.path === "/upload" || req.path === "/upload-url") {
    return res.status(401).json({ error: "Connexion requise." });
  }
  if (req.path.startsWith("/hls/") || req.path.startsWith("/key/")) {
    return res.status(401).send("Connexion requise.");
  }
  const wantsHtml = req.method === "GET" && String(req.headers.accept || "").includes("text/html");
  if (wantsHtml) return res.redirect(302, "/login");
  return res.status(401).end("Connexion requise.");
});

const playerPagePath = path.join(config.publicDir, "player.html");

function escapeHtmlText(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

// Texte lisible par un visiteur : jamais de nom de service, de format ou de
// détail d'architecture interne. Les détails restent dans les journaux serveur.
const VISITOR_FORBIDDEN_RE =
  /tiktok|hugging\s*face|\bhf\b|hf_|dropbox|ad[-_\s]?site|\bpng\b|\bbmp\b|biblioth[eè]que|library|ffmpeg|\bhls\b|aes(?:-128)?|enc\.key|\.m3u8|playlist|segments?|cl[eé]\s*(?:aes|de chiffrement)|chiffr|tiktok_|dropbox_/i;

function visitorErrorMessage(value, fallback = "Traitement impossible pour le moment. Réessaie plus tard.") {
  const text = String((value && typeof value === "object" ? value.userMessage || value.message : value) || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return fallback;
  if (VISITOR_FORBIDDEN_RE.test(text)) return fallback;
  return text;
}

function visitorWarnings(list, fallback = "Certaines données n'ont pas pu être traitées pour le moment.") {
  return (Array.isArray(list) ? list : []).map((entry) => {
    if (typeof entry === "string") return visitorErrorMessage(entry, fallback);
    if (entry && typeof entry === "object") {
      return { ...entry, error: visitorErrorMessage(entry.error, fallback) };
    }
    return entry;
  });
}

// Remplace les noms de services/technologies par des mots neutres dans les
// journaux affichés par le Dashboard (les journaux serveur bruts restent inchangés).
function neutralVisitorLogText(text) {
  return String(text || "")
    .replace(/Hugging\s*Face/gi, "le service de stockage")
    .replace(/Dropbox/gi, "la sauvegarde en ligne")
    .replace(/TikTok/gi, "le service de stockage")
    .replace(/\bcreative\s+library\b/gi, "stockage distant")
    .replace(/\bads\s+manager\b/gi, "stockage distant")
    .replace(/ad[-_\s]?site/gi, "stockage")
    .replace(/\bPNG\b|\bBMP\b/g, "image")
    .replace(/biblioth[eè]ques?/gi, "stockage")
    .replace(/FFmpeg/gi, "traitement")
    .replace(/\bAES(?:-128)?\b/gi, "chiffrement")
    .replace(/\bHLS\b/gi, "flux")
    .replace(/\b(?:TIKTOK|DROPBOX|HF)_[A-Z0-9_]+\b/g, "configuration");
}

function sanitizeVisitorValue(value) {
  if (typeof value === "string") return neutralVisitorLogText(value);
  if (Array.isArray(value)) return value.map(sanitizeVisitorValue);
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, entry] of Object.entries(value)) copy[key] = sanitizeVisitorValue(entry);
    return copy;
  }
  return value;
}

function neutralCleanupState(state) {
  if (!state || typeof state !== "object") return state;
  const copy = sanitizeVisitorValue(state);
  if (copy.result && typeof copy.result === "object") {
    copy.result = { ...copy.result, warnings: visitorWarnings(copy.result.warnings) };
  }
  return copy;
}

// Page d'erreur du player public : statut clair, sans cache, sans détail interne.
function sendPublicPageError(res, status, message) {
  message = visitorErrorMessage(message, "Impossible d'afficher cette page pour le moment. Réessaie plus tard.");
  res.status(status);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.type("html").send(`<!doctype html>
<html lang="fr"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Lecture — TK-CDN</title><link rel="stylesheet" href="/style.css" /></head>
<body class="player-page"><div id="overlay" class="overlay is-error"><div class="overlay-inner"><p>${escapeHtmlText(message)}</p></div></div></body></html>`);
}

function sendPublicTextError(res, status, message) {
  message = visitorErrorMessage(message, "Ce média n'est pas disponible pour le moment.");
  res.status(status);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.type("text/plain").send(message);
}

// Erreur de playlist : statut 422 et JSON { error } en no-store. Un statut 4xx
// n'est pas remplacé par le proxy/Cloudflare (contrairement aux 5xx dont le
// corps devient « error code: 502 »), la raison exacte reste donc lisible par
// le player et par curl.
function sendPlaylistJsonError(
  res,
  status,
  message,
  code = "PLAYLIST_UNAVAILABLE",
  extra = null
) {
  message = visitorErrorMessage(message, "Impossible de préparer la vidéo pour le moment. Réessaie dans un instant.");
  res.status(status);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  const payload = { error: String(message || ""), code };
  if (extra && typeof extra === "object") Object.assign(payload, extra);
  res.end(JSON.stringify(payload));
}

// URL publiques stables d'un média (lecteur avec attente + page de suivi).
// Le jeton est créé dès la création du job ; à défaut (ancien job), il est
// créé ici à la demande. Aucune de ces URL n'expose le reste du site.
function publicUrlsForJob(job) {
  if (!job?.id || !UUID_RE.test(String(job.id)) || job.status === "cancelled") {
    return { publicPlayerUrl: null, publicStatusUrl: null };
  }
  const id = String(job.id).toLowerCase();
  let token = getItemPublicToken(id);
  if (!token) {
    const owner = job.owner || config.admin?.user || null;
    if (owner) {
      try {
        token = ensureItemPublicToken(owner, id);
      } catch (err) {
        console.warn(`[job ${id}] jeton public :`, err.message);
      }
    }
  }
  if (!token) return { publicPlayerUrl: null, publicStatusUrl: null };
  const suffix = `job=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}`;
  return {
    publicPlayerUrl: `/player.html?${suffix}`,
    publicStatusUrl: `/status.html?${suffix}`,
  };
}

// Vérifie le lien de partage stable d'un média. La vidéo peut être en cours de
// traitement : le player affiche alors l'attente et bascule tout seul quand
// elle est prête. Seuls un média absent, en corbeille ou un jeton invalide
// sont refusés.
function resolveShareLink(rawJobId, rawToken) {
  const jobId = String(rawJobId || "").toLowerCase();
  const token = typeof rawToken === "string" ? rawToken : "";
  if (!token) {
    return { status: 401, message: "Lien public incomplet : jeton de partage manquant." };
  }
  if (!UUID_RE.test(jobId)) {
    return { status: 404, message: "Média introuvable ou retiré." };
  }
  const access = findPublicMediaAccess(jobId, token);
  if (access.status === "trashed") {
    return { status: 404, message: "Ce média n'est plus disponible (corbeille)." };
  }
  if (access.status !== "ok") {
    return { status: 403, message: "Lien public invalide ou média retiré." };
  }
  const job = getJob(jobId);
  if (!job || !ownsJob(job, { username: access.username })) {
    return { status: 404, message: "Vidéo introuvable ou retirée." };
  }
  return { status: 200, job, jobId, username: access.username };
}

// Page du player. Avec le jeton stable du lien de partage, chaque visite crée
// un nouveau jeton de lecture éphémère lié à l'IP du visiteur (valable 4 h) et
// l'injecte dans la page. Le jeton stable n'est jamais utilisé pour la lecture.
app.get("/player.html", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const jobParam = typeof req.query.job === "string" ? req.query.job : "";
  const tokenParam = typeof req.query.t === "string" ? req.query.t : "";
  if (tokenParam) {
    const link = resolveShareLink(jobParam, tokenParam);
    if (link.status !== 200) return sendPublicPageError(res, link.status, link.message);
    const readyJob =
      link.job.status === "done" &&
      Array.isArray(link.job.segments) &&
      link.job.segments.length > 0;
    if (!readyJob) {
      const failed = ["error", "recovered", "done"].includes(link.job.status);
      const state = failed
        ? "error"
        : link.job.status === "queued"
          ? "queued"
          : "processing";
      const waitConfig = JSON.stringify({
        job: link.jobId,
        state,
        statusPath: `/api/public/status/${encodeURIComponent(link.jobId)}`,
        ...(failed ? { errorMessage: PUBLIC_ERROR_MESSAGE } : {}),
      }).replace(/</g, "\\u003c");
      try {
        const html = assets.readHtml(playerPagePath);
        if (!html) throw new Error("Page du player introuvable.");
        const injected = html.replace(
          "<!--TK_PLAY_CONFIG-->",
          `<script>window.TK_PUBLIC_PLAY = ${waitConfig};</script>`
        );
        return res.type("html").send(injected);
      } catch {
        console.error("[public player] page indisponible");
        return sendPublicPageError(res, 500, "Impossible d'afficher le lecteur pour le moment.");
      }
    }
    const ip = clientIpFromRequest(req);
    const play = createPublicPlayToken(link.jobId, link.username, ip);
    if (!play) {
      return sendPublicPageError(res, 403, "Impossible de créer un jeton de lecture pour cette adresse IP.");
    }
    // Lance la résolution des URLs de segments tout de suite : le player
    // demande le manifeste moins d'une seconde après cette page.
    warmJobPlayback(link.job);
    try {
      const html = assets.readHtml(playerPagePath);
      if (!html) throw new Error("Page du player introuvable.");
      const playConfig = JSON.stringify({
        job: link.jobId,
        state: "ready",
        token: play.token,
        expiresAt: play.expiresAt,
        ttlSeconds: config.publicPlayTtlSeconds,
      }).replace(/</g, "\\u003c");
      const injected = html.replace(
        "<!--TK_PLAY_CONFIG-->",
        `<script>window.TK_PUBLIC_PLAY = ${playConfig};</script>`
      );
      return res.type("html").send(injected);
    } catch {
      console.error("[public player] page indisponible");
      return sendPublicPageError(res, 500, "Impossible d'afficher le lecteur pour le moment.");
    }
  }
  if (jobParam && !getSessionUser(req)) {
    return sendPublicPageError(
      res,
      401,
      "Connexion requise pour lire cette vidéo. Ouvre le lien public avec son jeton de partage."
    );
  }
  if (!assets.sendEntry(req, res, playerPagePath)) return res.status(404).end();
});

// Statut public assaini d'un média : utile au player en attente et à la page
// /status.html, intégrable dans Visionary. Authentification par le même jeton
// de partage stable que le lien du player ; aucune donnée interne.
function sendPublicJsonError(res, status, message) {
  message = visitorErrorMessage(message, "Service indisponible pour le moment. Réessaie plus tard.");
  res.status(status);
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.json({ ok: false, error: message });
}

// Liste publique assainie de tous les médias (API pour Visionary). Protégée
// par une clé secrète (en-tête X-API-Key ou paramètre ?key=) et limitée par
// adresse IP ; sans PUBLIC_STATUS_KEY configurée, la route refuse tout (401).
// Chaque média n'expose que ses huit champs publics et ses deux URL publiques
// (player et suivi). Les médias en corbeille ou supprimés sont absents.
const publicStatusRate = new Map(); // IP -> { count, resetAt }
const PUBLIC_STATUS_WINDOW_MS = 60_000;

function publicStatusKeyMatches(supplied, expected) {
  const left = crypto.createHash("sha256").update(String(supplied || "")).digest();
  const right = crypto.createHash("sha256").update(String(expected || "")).digest();
  return Boolean(expected) && crypto.timingSafeEqual(left, right);
}

function applyPublicStatusRateLimit(req, res, now = Date.now()) {
  const ip = clientIpFromRequest(req) || "inconnu";
  let entry = publicStatusRate.get(ip);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + PUBLIC_STATUS_WINDOW_MS };
    publicStatusRate.set(ip, entry);
  }
  entry.count += 1;
  const limit = config.publicStatus.rateLimit;
  const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  res.setHeader("RateLimit-Limit", String(limit));
  res.setHeader("RateLimit-Policy", `${limit};w=60`);
  res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - entry.count)));
  res.setHeader("RateLimit-Reset", String(resetSeconds));
  if (entry.count > limit) {
    res.setHeader("Retry-After", String(resetSeconds));
  }
  if (publicStatusRate.size > 5000) {
    for (const [key, value] of publicStatusRate) {
      if (value.resetAt <= now) publicStatusRate.delete(key);
    }
    while (publicStatusRate.size > 10_000) {
      publicStatusRate.delete(publicStatusRate.keys().next().value);
    }
  }
  return entry.count <= limit;
}

app.get("/api/public/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // Chaque appel compte, même sans clé valide (freine le bruteforce).
  if (!applyPublicStatusRateLimit(req, res)) {
    return sendPublicJsonError(res, 429, "Trop de requêtes sur la liste des médias. Réessaie plus tard.");
  }
  const expectedKey = config.publicStatus.key;
  const headerKey = Array.isArray(req.headers["x-api-key"])
    ? req.headers["x-api-key"][0]
    : req.headers["x-api-key"];
  const queryKey = typeof req.query.key === "string" ? req.query.key : "";
  const suppliedKey = String(headerKey || queryKey || "").trim();
  if (!expectedKey || suppliedKey.length > 512 || !publicStatusKeyMatches(suppliedKey, expectedKey)) {
    return sendPublicJsonError(res, 401, "Clé API requise pour consulter la liste des médias.");
  }
  try {
    const jobs = listJobs().filter((job) => {
      if (!job?.id) return false;
      const found = findMediaEntryById(job.id);
      if (found?.entry && Number.isFinite(found.entry.trashedAt)) return false;
      return true;
    });
    res.json(buildPublicMediaList(jobs, { resolveUrls: publicUrlsForJob }));
  } catch (err) {
    console.error("[public status list]", err.message);
    sendPublicJsonError(res, 500, "Liste des médias indisponible pour le moment.");
  }
});

app.get("/api/public/status/:jobId", (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const jobId = String(req.params.jobId || "").toLowerCase();
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (!UUID_RE.test(jobId)) {
    return sendPublicJsonError(res, 404, "Média introuvable ou retiré.");
  }
  if (!token) {
    return sendPublicJsonError(res, 401, "Jeton de partage manquant.");
  }
  const access = findPublicMediaAccess(jobId, token);
  if (access.status === "trashed") {
    return sendPublicJsonError(res, 404, "Ce média n'est plus disponible (corbeille).");
  }
  if (access.status !== "ok") {
    return sendPublicJsonError(res, 403, "Lien public invalide ou média retiré.");
  }
  const job = getJob(jobId);
  if (!job || !ownsJob(job, { username: access.username })) {
    return sendPublicJsonError(res, 404, "Vidéo introuvable ou retirée.");
  }
  res.json(buildPublicStatus(job));
});

// Fichiers statiques servis depuis la mémoire (gzip/brotli, ETag, cache long
// pour les URLs versionnées ?v=...). express.static reste le repli pour les
// requêtes Range ou les fichiers non pris en charge.
app.use(assets.middleware);
app.use(
  express.static(config.publicDir, {
    index: false,
    setHeaders(res, filePath) {
      if (String(filePath).endsWith(".html")) res.setHeader("Cache-Control", "no-store");
    },
  })
);

// hls.js servi localement (pas de dépendance à un CDN externe pour le lecteur).
app.get("/vendor/hls.min.js", (req, res) => {
  if (assets.sendEntry(req, res, hlsPath)) return;
  res.sendFile(hlsPath);
});

// Flux d'événements (Server-Sent Events) : le serveur pousse l'état de la
// bibliothèque TikTok dès qu'une lecture en arrière-plan se termine, échoue
// ou quand le cache est invalidé. Le Dashboard n'a plus besoin de sonder les
// listes en boucle. Sans flux (proxy qui bufferise, navigateur ancien), il
// bascule sur un sondage lent à délai croissant.
const SSE_MAX_CLIENTS = 100;
const SSE_HEARTBEAT_MS = 15_000;
let sseClients = 0;

function libraryEventPayload(snapshot) {
  return {
    libraryPending: Boolean(snapshot.pending),
    libraryUpdatedAt: snapshot.fetchedAt || null,
    libraryLoaded: Boolean(snapshot.loaded),
    libraryFresh: Boolean(snapshot.fresh),
    libraryError: snapshot.error ? "Le service de stockage est temporairement indisponible." : null,
    libraryVersion: snapshot.version || 0,
  };
}

app.get("/api/events", (req, res) => {
  if (sseClients >= SSE_MAX_CLIENTS) {
    res.setHeader("Retry-After", "10");
    return res.status(503).json({ error: "Trop de connexions en direct. Nouvelle tentative automatique." });
  }
  sseClients += 1;
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, no-transform");
  res.setHeader("Connection", "keep-alive");
  // Empêche nginx et les proxys équivalents de mettre le flux en tampon.
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.socket?.setNoDelay?.(true);
  res.socket?.setTimeout?.(0);
  res.write("retry: 5000\n\n");

  let closed = false;
  let lastSent = "";
  const sendLibrary = (snapshot) => {
    if (closed) return;
    const serialized = JSON.stringify(libraryEventPayload(snapshot));
    if (serialized === lastSent) return;
    lastSent = serialized;
    try {
      res.write(`event: library\ndata: ${serialized}\n\n`);
    } catch {
      // Connexion fermée entre-temps : le nettoyage suit.
    }
  };

  const unsubscribe = subscribeLibrary(sendLibrary);
  const snapshot = getLibrarySnapshot();
  sendLibrary(snapshot);
  // À l'ouverture du Dashboard, la bibliothèque est rafraîchie une seule fois
  // en arrière-plan si elle n'est plus fraîche (jamais d'attente bloquante).
  if (!snapshot.fresh) refreshLibraryInBackground();

  // Battement de cœur régulier : garde la connexion ouverte derrière les
  // proxys sans générer de nouvelle requête HTTP.
  const heartbeat = setInterval(() => {
    if (closed) return;
    try {
      res.write(": ping\n\n");
    } catch {
      // Nettoyage dans close.
    }
  }, SSE_HEARTBEAT_MS);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    sseClients = Math.max(0, sseClients - 1);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
});

app.get("/api/config", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    publisherConfigured: config.tiktokConfigured,
    telegramConfigured: config.telegramConfigured,
    backupConfigured: config.dropboxConfigured,
    backupIntervalMinutes: config.dropboxBackupIntervalMinutes,
    registrationEnabled: config.registrationEnabled,
    user: publicUser(req.user),
  });
});

function isAdminUser(user) {
  return Boolean(user && (user.username === config.admin.user || user.role === "admin"));
}

function ownsJob(job, user) {
  return Boolean(job && user && job.owner === user.username);
}

function imageOwner(image, jobsById) {
  const match =
    SEGMENT_IMAGE_RE.exec(image.name || "") || COVER_IMAGE_RE.exec(image.name || "");
  if (!match) return config.admin.user;
  const job = jobsById.get(match[1].toLowerCase());
  return job ? job.owner || config.admin.user : config.admin.user;
}

function libraryImagesForUser(images, user) {
  const jobsById = new Map(listJobs().map((job) => [job.id, job]));
  return images.filter((image) => imageOwner(image, jobsById) === user.username);
}

function requireTiktok(req, res, next) {
  if (!config.tiktokConfigured && !config.hfConfigured && !config.tiktok?.adSite?.uploadUrl) {
    return res.status(503).json({
      error: "Le stockage des médias n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  next();
}

// Complète les segments restaurés sans web_uri en cherchant leur image dans la
// bibliothèque TikTok par nom/file_id (archive ancienne ou compte corrigé après
// restauration). Limité dans le temps pour ne pas relire TikTok à chaque essai.
const segmentLookupAttempts = new Map();
const segmentLookupResults = new Map();
const segmentLookupPending = new Map();
const SEGMENT_LOOKUP_RETRY_MS = 5000;
// Après une recherche terminée sans retrouver tous les segments (images
// supprimées, autre compte, scan trop long), on attend avant de relancer un
// scan complet de la bibliothèque : sans cela, chaque ouverture du player ou
// chaque tentative relançait un scan de 250 pages et la route répondait 503
// sans fin (serveur saturé, 502 Cloudflare).
const SEGMENT_LOOKUP_FAILED_COOLDOWN_MS = 60_000;
const LOCAL_SEGMENT_RE = /^seg_\d{5}\.ts$/;

// Chemin d'un fichier de segment .ts rangé avec le contenu (archive qui
// contient ses propres segments) : il se lit sans la bibliothèque TikTok.
function localSegmentPath(jobId, segmentFile) {
  const id = String(jobId || "").toLowerCase();
  const file = String(segmentFile || "");
  if (!UUID_RE.test(id) || !LOCAL_SEGMENT_RE.test(file)) return null;
  return path.join(config.outputsDir, id, file);
}
function hasLocalSegment(jobId, segmentFile) {
  const target = localSegmentPath(jobId, segmentFile);
  return Boolean(target && fs.existsSync(target));
}
// Segments .ts rangés avec le contenu, listés une seule fois par requête :
// les routes de playlist évitent ainsi un existsSync par segment (des milliers
// pour un film de 1000+ segments).
function localSegmentSet(jobId) {
  const id = String(jobId || "").toLowerCase();
  if (!UUID_RE.test(id)) return new Set();
  try {
    const names = fs.readdirSync(path.join(config.outputsDir, id));
    return new Set(names.filter((name) => LOCAL_SEGMENT_RE.test(name)));
  } catch {
    return new Set();
  }
}

// Relaie en flux un segment chiffré stocké sur Hugging Face : le jeton HF reste
// côté serveur, le lecteur ne reçoit que les octets du petit segment (aucune
// écriture disque, aucune URL ni jeton Hugging Face dans la réponse).
async function respondHfSegment(job, entry, req, res) {
  if (!isHfSegment(entry)) {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    return res.status(404).type("text/plain").send("Segment introuvable.");
  }
  let upstream;
  try {
    upstream = await fetchHfSegment(entry.hfPath, {
      range: typeof req.headers.range === "string" ? req.headers.range : null,
    });
  } catch (err) {
    console.warn(
      `[hf] segment ${String(job.id).slice(0, 8)}/${entry.segment} indisponible : ${err?.message || "erreur inconnue"}`
    );
    const status = err?.hfConfig ? 503 : err?.hfMissing ? 404 : 502;
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {}
      return;
    }
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    return res
      .status(status)
      .type("text/plain")
      .send(err?.hfConfig ? err.message : "Segment indisponible.");
  }
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  if (upstream.status === 416) {
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) res.setHeader("Content-Range", contentRange);
    return res.status(416).end();
  }
  res.status(upstream.status === 206 ? 206 : 200);
  res.setHeader("Content-Type", "video/mp2t");
  res.setHeader("Accept-Ranges", "bytes");
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) res.setHeader("Content-Length", contentLength);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) res.setHeader("Content-Range", contentRange);
  if (!upstream.body) return res.end();
  let nodeStream;
  try {
    nodeStream = Readable.fromWeb(upstream.body);
  } catch {
    return res.end();
  }
  nodeStream.on("error", () => {
    try {
      res.destroy();
    } catch {}
  });
  res.on("close", () => {
    try {
      nodeStream.destroy();
    } catch {}
  });
  nodeStream.pipe(res);
}
// Lit une playlist stockée sur le disque et ne l'accepte que si c'est un vrai
// manifeste HLS valide pour ce job. Retourne null si le fichier manque, est
// trop gros ou contient autre chose (corps d'erreur 502, page HTML, JSON,
// corps vide...).
const MAX_STORED_PLAYLIST_BYTES = 1_000_000;
async function readValidStoredPlaylist(playlistPath, job) {
  try {
    const stat = await fsp.stat(playlistPath);
    if (!stat.isFile() || stat.size < 20 || stat.size > MAX_STORED_PLAYLIST_BYTES) return null;
    const text = await fsp.readFile(playlistPath, "utf8");
    return validateWorkerPlaylist(text, job) === null ? text : null;
  } catch {
    return null;
  }
}

async function writeStoredPlaylist(playlistPath, playlist) {
  const dir = path.dirname(playlistPath);
  const tmpPath = path.join(
    dir,
    `.master.m3u8.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  await fsp.writeFile(tmpPath, playlist, { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmpPath, playlistPath);
}

// Playlist du contenu, réparée à la volée si le fichier stocké est absent ou
// corrompu : reconstruite depuis les segments déjà connus du job (sans
// reconvertir la vidéo), validée puis réécrite. Lève une erreur claire si la
// reconstruction est impossible.
async function loadOrRepairStoredPlaylist(job, jobDir) {
  const playlistPath = path.join(jobDir, "master.m3u8");
  const stored = await readValidStoredPlaylist(playlistPath, job);
  if (stored !== null) return { playlist: stored, repaired: false };
  const { playlist } = ensureValidPlaylist(null, job);
  await writeStoredPlaylist(playlistPath, playlist);
  console.warn(
    `[job ${job.id}] playlist stockée absente ou invalide : reconstruite depuis ${Array.isArray(job.segments) ? job.segments.length : 0} segment(s), sans reconvertir.`
  );
  return { playlist, repaired: true };
}

// URLs signées des bundles ad-site d'un contenu et surveillance de leur date
// d'expiration (liens ~1 an : aucun renouvellement toutes les 30 min n'est
// nécessaire, contrairement aux images de la bibliothèque Creative).
function bundleUrlsForJob(job, now = Date.now()) {
  const urlMap = {};
  const expired = [];
  let earliestExpiresAt = 0;
  for (const bundle of Array.isArray(job?.bundles) ? job.bundles : []) {
    if (!bundle || typeof bundle.id !== "string" || typeof bundle.url !== "string") continue;
    urlMap[bundle.id] = bundle.url;
    const expiresAt = Number(bundle.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0) {
      if (!earliestExpiresAt || expiresAt < earliestExpiresAt) earliestExpiresAt = expiresAt;
      if (expiresAt <= now) expired.push(bundle.id);
    }
  }
  return { urls: urlMap, earliestExpiresAt: earliestExpiresAt || null, expired };
}

function logAdSiteExpiryWarning(job, info) {
  if (!info?.earliestExpiresAt) return;
  const days = Math.ceil((info.earliestExpiresAt - Date.now()) / 86_400_000);
  if (days <= 30 && days > 0) {
    console.warn(
      `[tiktok] bundle ad-site du contenu ${String(job.id).slice(0, 8)} : lien signé expirant dans ${days} jour(s).`
    );
  }
}

function adSiteExpiredMessage(job, info) {
  const count = info.expired.length;
  return `Lien ad-site TikTok expiré pour ${count} fichier(s) .image sur ${Array.isArray(job.bundles) ? job.bundles.length : 0}. Les segments ne sont plus signés côté CDN : reconvertis ou réimporte ce contenu avec une nouvelle signature.`;
}

function restoredSegmentNumber(value) {
  const match = /-?seg_(\d+)(?:\.ts)?$/i.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}
async function resolveJobSegments(job, { force = false } = {}) {
  if (!job || !Array.isArray(job.segments) || job.segments.length === 0) return job;
  const missing = job.segments.filter(
    (segment) =>
      segment &&
      segment.segment &&
      !segment.webUri &&
      !isBundleSegment(segment) &&
      !isHfSegment(segment) &&
      !hasLocalSegment(job.id, segment.segment)
  );
  if (missing.length === 0) return job;
  if (!config.tiktokConfigured) {
    if (force) {
      segmentLookupResults.set(job.id, {
        at: Date.now(),
        requested: missing.length,
        foundWithUri: 0,
        foundWithoutUri: 0,
        missing: missing.length,
        truncated: false,
        scannedPages: 0,
        error: "TikTok n'est pas configuré.",
      });
    }
    return job;
  }
  const inflight = segmentLookupPending.get(job.id);
  if (inflight && !force) {
    // Une recherche est déjà en cours (player ouvert, autre tentative) : on
    // partage son résultat au lieu d'en lancer une seconde.
    await inflight.catch(() => {});
    return job;
  }
  const now = Date.now();
  const previousLookup = segmentLookupResults.get(job.id);
  if (
    !force &&
    previousLookup?.at &&
    now - previousLookup.at < SEGMENT_LOOKUP_FAILED_COOLDOWN_MS
  ) {
    // Recherche récente infructueuse : ne relance pas de scan, la route
    // répond 502 avec la raison au lieu de 503 en boucle.
    return job;
  }
  const lastAttempt = segmentLookupAttempts.get(job.id) || 0;
  if (!force && now - lastAttempt < SEGMENT_LOOKUP_RETRY_MS) return job;
  segmentLookupAttempts.set(job.id, now);
  if (segmentLookupAttempts.size > 500) {
    segmentLookupAttempts.delete(segmentLookupAttempts.keys().next().value);
  }
  const names = [];
  const fileIds = [];
  const expectedName = (segment) =>
    typeof segment.name === "string" && segment.name.startsWith(`${job.id}-seg_`)
      ? segment.name
      : `${job.id}-${String(segment.segment).replace(/\.ts$/, "")}`;
  for (const segment of missing) {
    const expected = expectedName(segment);
    if (!names.includes(expected)) names.push(expected);
    if (segment.fileId != null && String(segment.fileId)) fileIds.push(String(segment.fileId));
  }
  const task = (async () => {
  try {
    const found = await lookupLibraryImages({
      names,
      fileIds,
      timeoutMs: config.tiktokScanTimeoutMs,
      dateRange: jobLibraryDateScope(job),
    });
    let changed = false;
    let foundWithUri = 0;
    let foundWithoutUri = 0;
    const owned = (segment, image) => {
      if (!image) return false;
      const expected = expectedName(segment);
      const name = String(image.name || "");
      if (name === expected) return true;
      return (
        name.startsWith(`${job.id}-seg_`) &&
        restoredSegmentNumber(segment.segment) != null &&
        restoredSegmentNumber(name) === restoredSegmentNumber(segment.segment)
      );
    };
    for (const segment of missing) {
      let image = found.byName.get(expectedName(segment)) || null;
      const candidate =
        !image && segment.fileId && found.byFileId.has(String(segment.fileId))
          ? found.byFileId.get(String(segment.fileId))
          : null;
      if (candidate && owned(segment, candidate)) image = candidate;
      if (!image) continue;
      const uri =
        (typeof image.webUri === "string" && image.webUri.trim()) ||
        webUriFromImageUrl(image.imageUrl) ||
        null;
      if (uri) {
        segment.webUri = String(uri);
        if (image.fileId != null) segment.fileId = String(image.fileId);
        foundWithUri++;
        changed = true;
      } else {
        foundWithoutUri++;
      }
    }
    if (changed) {
      updateJob(job.id, { segments: job.segments });
      await saveJob(getJob(job.id) || job).catch(() => {});
    }
    segmentLookupResults.set(job.id, {
      at: Date.now(),
      requested: missing.length,
      foundWithUri,
      foundWithoutUri,
      missing: missing.filter((segment) => !segment.webUri).length,
      truncated: Boolean(found.truncated),
      timedOut: Boolean(found.timedOut),
      scannedPages: Number(found.scannedPages) || 0,
      duplicatePage: found.duplicatePage || null,
      duplicateOfPage: found.duplicateOfPage || null,
      emptyLibrary: Boolean(found.emptyLibrary),
      shapeIssue: found.shapeIssue || null,
      rawItems: Number(found.rawItems) || 0,
      imagesParsed: Number(found.imagesParsed) || 0,
      error: null,
    });
  } catch (err) {
    console.warn(`[job ${job.id}] recherche des segments restaurés :`, err.message);
    segmentLookupResults.set(job.id, {
      at: Date.now(),
      requested: missing.length,
      foundWithUri: 0,
      foundWithoutUri: 0,
      missing: missing.length,
      truncated: false,
      timedOut: false,
      scannedPages: 0,
      error: err.userMessage || err.message || "erreur TikTok",
    });
  }
  })();
  segmentLookupPending.set(job.id, task);
  try {
    await task;
  } finally {
    if (segmentLookupPending.get(job.id) === task) segmentLookupPending.delete(job.id);
  }
  return job;
}

// Prépare en arrière-plan les URLs signées d'un contenu dès l'ouverture du
// player : la demande du manifeste qui suit trouve les URLs prêtes au lieu de
// lancer un scan TikTok pendant que hls.js attend (timeout de 8 s).
// Rafraîchissement périodique des liens signés TikTok : réutilise la
// résolution d'URLs existante (aucun segment téléchargé). Les médias prêts,
// non en corbeille et avec des segments distants sont choisis par ancienneté
// de tentative puis par expiration la plus proche, 10 maximum par passage.
let mediaUrlRefreshHandle = null;

function mediaUrlRefreshCandidates() {
  return collectMediaUrlRefreshCandidates(listJobs(), {
    snapshotUrls: snapshotCachedUrls,
    isTrashed: (id) => {
      const found = findMediaEntryById(id);
      return Boolean(found?.entry && Number.isFinite(found.entry.trashedAt));
    },
    isLocalSegment: (jobId, filename) => hasLocalSegment(jobId, filename),
  });
}

// Médias prêts (non à la corbeille) avec leurs segments distants : source du
// scan complet du catalogue TikTok (bouton « Scan manuel » et scan
// automatique au démarrage). Le libellé sert à l'affichage de l'état.
function catalogSweepTargets() {
  const targets = [];
  for (const job of listJobs()) {
    if (!job || job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
      continue;
    }
    const found = findMediaEntryById(job.id);
    if (found?.entry && Number.isFinite(found.entry.trashedAt)) continue;
    const uris = [];
    const seen = new Set();
    for (const segment of job.segments) {
      if (!segment || !segment.segment || !segment.webUri) continue;
      if (hasLocalSegment(job.id, segment.segment)) continue;
      const uri = String(segment.webUri);
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      uris.push(uri);
    }
    if (uris.length === 0) continue;
    targets.push({
      id: String(job.id),
      label: typeof job.name === "string" && job.name.trim() ? job.name.trim() : null,
      uris,
      scope: jobLibraryDateScope(job),
    });
  }
  return targets;
}

// Démarre le scan complet du catalogue « en cas de nécessité » : une lecture
// publique, une réparation ou un rafraîchissement a besoin d'URLs manquantes.
// Sans `restart`, il reprend au curseur général enregistré sur disque (jamais
// depuis la page 1) ; un scan déjà en cours n'est pas interrompu.
function startCatalogSweepOnNeed() {
  if (!config.tiktokConfigured) return null;
  const state = getCatalogSweepState();
  if (state.running || state.libraryComplete) return state;
  return startCatalogSweep({
    reason: "need",
    restart: false,
    getTargets: catalogSweepTargets,
  });
}

function mediaUrlRefreshFailureReason(err, startedAt) {
  const clean = (value) => String(value || "").replace(/[.\s]+$/, "");
  const state = getUrlResolutionState();
  const relevant = state.at >= startedAt ? state : null;
  if (relevant?.error) return clean(relevant.error);
  if (relevant?.emptyLibrary) return "bibliothèque TikTok vide";
  if (relevant?.duplicatePage) {
    return `pagination TikTok bloquée (page ${relevant.duplicatePage} = page ${relevant.duplicateOfPage})`;
  }
  if (relevant?.shapeIssue) return clean(relevant.shapeIssue);
  if (relevant?.timedOut) {
    return `délai TikTok dépassé (${Math.round(config.tiktokScanTimeoutMs / 1000)} s)`;
  }
  return clean(err?.userMessage || err?.message) || "erreur TikTok";
}

async function refreshMediaUrlsForJob(candidate) {
  const job = getJob(candidate.id);
  if (!job || job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
    return { ok: false, reason: "média retiré ou plus prêt" };
  }
  const uris = Array.isArray(candidate.uris) ? candidate.uris : [];
  if (uris.length === 0) return { ok: false, reason: "aucun lien à rafraîchir" };
  const startedAt = Date.now();
  const previous = snapshotCachedUrls(uris);
  invalidateImageUrls(uris);
  try {
    await resolveImageUrls(uris, {
      timeoutMs: config.tiktokScanTimeoutMs + 2000,
      scope: jobLibraryDateScope(job),
      scanKey: job.id,
    });
    return { ok: true };
  } catch (err) {
    restoreCachedUrls(previous);
    if (!getScanRateLimitState().blocked) startCatalogSweepOnNeed();
    return { ok: false, reason: mediaUrlRefreshFailureReason(err, startedAt) };
  }
}

// Délai propre du rafraîchissement planifié, pour tout le lot à la fois : il
// ne bloque jamais 15 s par média et n'échoue pas quand un scan partagé est
// déjà en cours. Les médias non trouvés dans ce court délai gardent leurs
// anciennes URLs et sont simplement ignorés pour ce passage.
const MEDIA_URL_REFRESH_BATCH_WAIT_MS = 2500;

async function refreshMediaUrlsBatch(candidates) {
  const outcomes = new Map();
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return outcomes;
  const skipAll = (reason) => {
    for (const candidate of list) {
      outcomes.set(candidate.id, { id: candidate.id, ok: true, skipped: true, reason });
    }
    return outcomes;
  };
  if (!config.tiktokConfigured) return skipAll("TikTok non configuré");
  const rateLimit = getScanRateLimitState();
  if (rateLimit.blocked) {
    return skipAll(
      `limite TikTok temporaire (encore ${Math.max(1, Math.ceil(rateLimit.remainingMs / 1000))} s)`
    );
  }
  if (isUrlResolutionBusy()) return skipAll("scan TikTok déjà en cours");
  const entries = [];
  for (const candidate of list) {
    const job = getJob(candidate.id);
    if (!job || job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
      outcomes.set(candidate.id, { id: candidate.id, ok: false, reason: "média retiré ou plus prêt" });
      continue;
    }
    const uris = Array.isArray(candidate.uris) ? candidate.uris : [];
    if (uris.length === 0) {
      outcomes.set(candidate.id, { id: candidate.id, ok: false, reason: "aucun lien à rafraîchir" });
      continue;
    }
    entries.push({
      candidate,
      job,
      uris,
      previous: snapshotCachedUrls(uris),
    });
  }
  if (entries.length === 0) return outcomes;
  const startedAt = Date.now();
  for (const entry of entries) invalidateImageUrls(entry.uris);
  let batch = null;
  let batchError = null;
  try {
    batch = await resolveImageUrlsBatchBounded(
      entries.map((entry) => ({
        id: entry.candidate.id,
        uris: entry.uris,
        scope: jobLibraryDateScope(entry.job),
        scanKey: entry.job.id,
      })),
      {
        waitMs: Math.min(
          MEDIA_URL_REFRESH_BATCH_WAIT_MS,
          Math.max(500, config.tiktokScanTimeoutMs)
        ),
        passive: true,
      }
    );
  } catch (err) {
    batchError = err;
  }
  const diag = getUrlResolutionState();
  const relevant = diag.at >= startedAt ? diag : null;
  const rateAfter = getScanRateLimitState();
  let needCatalogSweep = false;
  for (const entry of entries) {
    const id = entry.candidate.id;
    const result = batch?.get(id) || {
      urls: new Map(),
      missing: entry.uris,
      resolving: false,
    };
    if (
      !batchError &&
      result.missing.length === 0 &&
      result.urls.size === entry.uris.length
    ) {
      outcomes.set(id, { id, ok: true });
      continue;
    }
    restoreCachedUrls(entry.previous);
    if (batchError) {
      outcomes.set(id, {
        id,
        ok: false,
        reason: String(batchError.userMessage || batchError.message || batchError),
      });
      continue;
    }
    if (result.resolving) {
      outcomes.set(id, { id, ok: true, skipped: true, reason: "scan TikTok en cours" });
      continue;
    }
    if (rateAfter.blocked || relevant?.rateLimited) {
      outcomes.set(id, {
        id,
        ok: true,
        skipped: true,
        reason: "limite TikTok temporaire (code 10009)",
      });
      continue;
    }
    if (
      relevant?.error ||
      relevant?.emptyLibrary ||
      relevant?.duplicatePage ||
      relevant?.shapeIssue
    ) {
      outcomes.set(id, {
        id,
        ok: false,
        reason: mediaUrlRefreshFailureReason(null, startedAt),
      });
      continue;
    }
    needCatalogSweep = true;
    outcomes.set(id, { id, ok: true, skipped: true, reason: "scan TikTok partagé incomplet" });
  }
  if (
    needCatalogSweep &&
    !rateAfter.blocked &&
    !batchError &&
    !(relevant?.error || relevant?.emptyLibrary || relevant?.duplicatePage || relevant?.shapeIssue)
  ) {
    startCatalogSweepOnNeed();
  }
  return outcomes;
}

function startMediaUrlRefresh() {
  if (!config.tiktokConfigured) return null;
  if (mediaUrlRefreshHandle) return mediaUrlRefreshHandle;
  mediaUrlRefreshHandle = createMediaUrlRefreshScheduler({
    intervalMs: config.mediaUrlRefreshIntervalMinutes * 60_000,
    batchSize: config.mediaUrlRefreshBatchSize,
    initialDelayMs: config.mediaUrlRefreshInitialDelaySeconds * 1000,
    getCandidates: mediaUrlRefreshCandidates,
    refresh: refreshMediaUrlsForJob,
    refreshBatch: refreshMediaUrlsBatch,
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  });
  mediaUrlRefreshHandle.start();
  return mediaUrlRefreshHandle;
}

function warmJobPlayback(job) {
  if (!job || !Array.isArray(job.segments) || job.segments.length === 0) return;
  // Bundles ad-site et segments Hugging Face : aucune recherche dans la
  // bibliothèque TikTok n'est nécessaire.
  if (isBundleJob(job) || isHfJob(job)) return;
  const entries = job.segments.filter((segment) => segment?.segment);
  const localSegments = localSegmentSet(job.id);
  const scope = jobLibraryDateScope(job);
  const remoteUris = () =>
    entries
      .filter((segment) => segment.webUri && !localSegments.has(segment.segment))
      .map((segment) => segment.webUri);
  prefetchImageUrls(remoteUris(), { scope, scanKey: job.id });
  if (entries.some((segment) => !segment.webUri && !localSegments.has(segment.segment))) {
    void resolveJobSegments(job)
      .then(() => prefetchImageUrls(remoteUris(), { scope, scanKey: job.id }))
      .catch(() => {});
  }
}

// Message court et précis quand des segments n'ont aucune image exploitable :
// nombre, exemples de segments et raison (recherche TikTok, image sans URL...).
// Le player n'affiche le texte que s'il fait moins de 400 caractères.
function missingSegmentIssue(job) {
  const segments = Array.isArray(job?.segments)
    ? job.segments.filter((segment) => segment && segment.segment)
    : [];
  const missing = segments.filter(
    (segment) =>
      !segment.webUri &&
      !isBundleSegment(segment) &&
      !isHfSegment(segment) &&
      !hasLocalSegment(job.id, segment.segment)
  );
  if (missing.length === 0) return null;
  const diag = segmentLookupResults.get(job.id) || null;
  const samples = missing
    .slice(0, 3)
    .map((segment) => String(segment.segment).replace(/\.ts$/, ""))
    .join(", ");
  const more = missing.length > 3 ? ", …" : "";
  const rateWaitSeconds =
    diag?.rateLimitedUntil && diag.rateLimitedUntil > Date.now()
      ? Math.ceil((diag.rateLimitedUntil - Date.now()) / 1000)
      : 0;
  let reason;
  if (!config.tiktokConfigured) {
    reason = "TikTok n'est pas configuré (TIKTOK_ORG_ID, TIKTOK_COOKIE).";
  } else if (rateWaitSeconds > 0) {
    reason = `TikTok limite temporairement la lecture de la bibliothèque (code 10009). Nouvel essai dans ${rateWaitSeconds} s.`;
  } else if (diag?.error) {
    reason = `Recherche TikTok impossible (${String(diag.error).slice(0, 90)}).`;
  } else if (diag?.emptyLibrary) {
    reason = "Bibliothèque TikTok vide : la page 1 ne contient aucune image (mauvais compte, cookie ou filtre).";
  } else if (diag?.shapeIssue) {
    reason = String(diag.shapeIssue).slice(0, 110);
  } else if (diag?.duplicatePage) {
    reason = `Pagination TikTok bloquée : la page ${diag.duplicatePage} renvoie les mêmes images que la page ${diag.duplicateOfPage}.`;
  } else if (diag?.timedOut) {
    reason = `Recherche dans la bibliothèque TikTok arrêtée après ${Math.round(config.tiktokScanTimeoutMs / 1000)} s (trop lente) : ${diag.foundWithUri} image(s) trouvée(s) sur ${diag.requested}.`;
  } else if (diag && diag.foundWithUri === 0 && diag.foundWithoutUri > 0) {
    reason = `${diag.foundWithoutUri} image(s) trouvée(s) dans la bibliothèque TikTok mais sans lien web_uri exploitable (TikTok n'a pas renvoyé d'URL d'image).`;
  } else if (diag) {
    reason = `Recherche par nom (${job.id}-seg_XXXXX) et file_id : ${diag.foundWithUri} image(s) trouvée(s) sur ${diag.requested}${diag.truncated ? ", limite de pagination atteinte" : ""}.`;
  } else {
    reason = "Aucune recherche TikTok effectuée.";
  }
  const text = `Lecture impossible : ${missing.length} segment(s) sur ${segments.length} sans image TikTok (ex. ${samples}${more}). ${reason} Vérifie TIKTOK_ORG_ID et TIKTOK_COOKIE.`;
  return text.length > 390 ? `${text.slice(0, 387)}…` : text;
}

// Fenêtre de dates (st/et) du jour d'envoi du média : les images TikTok d'un
// média ancien sont retrouvées sans parcourir les milliers d'images plus
// récentes de la bibliothèque. Toutes les dates du job sont prises en compte
// (conversion, envoi, fin, import d'archive proche) pour ne pas rater une
// partie des images quand l'envoi ou l'import s'étale sur plusieurs jours.
function jobLibraryDateScope(job) {
  return computeJobLibraryDateScope(job);
}

// Message court et précis quand les segments ont un web_uri mais que TikTok ne
// fournit pas d'URL signée fraîche : délai global dépassé, bibliothèque vide,
// pagination bloquée, réponse incomplète, recherche sans résultat ou erreur
// réelle de l'API TikTok.
function urlResolutionIssue(missingCount, totalCount, diag, jobId = null) {
  const sweep = getCatalogSweepState();
  const mediaEntry = jobId
    ? (sweep.media || []).find((entry) => entry.id === String(jobId))
    : null;
  const coverageFresh =
    sweep.libraryComplete &&
    sweep.coverageAt &&
    Date.now() - sweep.coverageAt < 24 * 3600_000 &&
    (sweep.remainingSegments > 0 || (mediaEntry && mediaEntry.remaining > 0));
  const scopeNote =
    diag?.scopeSt && diag?.scopeEt
      ? `, envoi ${diag.scopeSt}..${diag.scopeEt}${
          diag.scopeIgnored ? " (filtre date ignoré par TikTok)" : ""
        }`
      : "";
  const rateWaitSeconds =
    diag?.rateLimitedUntil && diag.rateLimitedUntil > Date.now()
      ? Math.ceil((diag.rateLimitedUntil - Date.now()) / 1000)
      : 0;
  let reason;
  if (rateWaitSeconds > 0) {
    reason = `TikTok limite temporairement la lecture de la bibliothèque (code 10009). Nouvel essai dans ${rateWaitSeconds} s.`;
  } else if (diag?.error) {
    reason = `Recherche TikTok impossible (${String(diag.error).slice(0, 110)}).`;
  } else if (diag?.emptyLibrary) {
    reason = "Bibliothèque TikTok vide : la page 1 ne contient aucune image (mauvais compte, cookie ou filtre).";
  } else if (diag?.shapeIssue) {
    reason = String(diag.shapeIssue).slice(0, 130);
  } else if (diag?.duplicatePage) {
    reason = `Pagination TikTok bloquée : la page ${diag.duplicatePage} renvoie les mêmes images que la page ${diag.duplicateOfPage} (${diag.scannedPages || 0} page(s) utile(s) lue(s)).`;
  } else if (coverageFresh) {
    const remainingCount = Math.max(
      missingCount,
      Number(mediaEntry?.remaining) || 0,
      Number(sweep.remainingSegments) || 0
    );
    const namedPart = mediaEntry
      ? ` : ${mediaEntry.namedImages} image(s) nommée(s) vue(s) sur ${mediaEntry.total} segment(s), ${remainingCount} introuvable(s)`
      : ` : ${remainingCount} segment(s) restant(s) introuvable(s)`;
    reason = `Bibliothèque TikTok entièrement parcourue (${sweep.pagesRead} page(s) lue(s)${sweep.truncated ? ", limite de pagination atteinte" : ""})${namedPart} — ces images ne sont plus dans la bibliothèque TikTok (disparues ou supprimées).`;
  } else if (diag?.images > 0 && diag?.withWebUri === 0) {
    reason = `Aucune image avec web_uri exploitable sur ${diag.images} image(s) reçue(s) (champ web_uri absent de la réponse TikTok).`;
  } else if (diag?.timedOut) {
    reason = `Recherche des URLs dans la bibliothèque TikTok arrêtée après ${Math.round(config.tiktokScanTimeoutMs / 1000)} s (${diag.scannedPages || 0} page(s) lue(s), ${diag.images || 0} image(s) exploitable(s) sur ${diag.rawItems || 0} élément(s), ${diag.matched || 0} correspondance(s)${scopeNote}).`;
  } else if (diag?.at) {
    reason = `Recherche dans la bibliothèque TikTok terminée sans trouver ces images (${diag.scannedPages || 0} page(s) lue(s), ${diag.images || 0} image(s) sur ${diag.rawItems || 0} élément(s), ${diag.matched || 0} correspondance(s)${scopeNote}${
      diag.truncated ? ", limite de pagination atteinte" : ""
    }).`;
  } else {
    reason = "Aucune recherche TikTok n'a abouti.";
  }
  const text = `Segment indisponible : URLs TikTok introuvables ou expirées pour ${missingCount} segment(s) sur ${totalCount}. ${reason} Vérifie TIKTOK_COOKIE puis recharge la page.`;
  return text.length > 390 ? `${text.slice(0, 387)}…` : text;
}

// Un contenu restauré depuis une archive doit aussi apparaître dans Médias
// (avec son lien public stable) même si la sauvegarde d'état ne contenait pas
// sa fiche. Une fiche existante n'est jamais modifiée.
function ensureMediaEntryForRestoredJob(job) {
  if (!job?.id) return;
  const jobOwner = job.owner || config.admin?.user || null;
  if (!jobOwner) return;
  try {
    ensureItemPublicToken(jobOwner, job.id);
  } catch (err) {
    console.warn(`[restore ${job.id}] fiche média non créée :`, err.message);
  }
}

// Nom de fichier d'origine : multer décode les noms en latin1, on rétablit l'UTF-8.
function cleanFileName(name) {
  if (!name) return null;
  const base = path.basename(String(name));
  const decoded = Buffer.from(base, "latin1").toString("utf8");
  return decoded.includes("\uFFFD") || !decoded ? base : decoded;
}

const SEGMENT_IMAGE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-seg_\d+$/i;

// TikTok garde parfois quelques secondes une image supprimée dans sa liste.
// On mémorise les images retirées pour ne pas les réafficher comme archive.
const DELETED_CACHE_TTL = 5 * 60_000;
const deletedFileIds = new Map();
const deletedPrefixes = new Map();

function rememberDeleted({ fileIds = [], prefix = null } = {}) {
  const now = Date.now();
  const expiresAt = now + DELETED_CACHE_TTL;
  // Purge des entrées expirées avant d'ajouter, pour que ces caches restent
  // bornés même si la liste des images supprimées s'allonge.
  for (const [fileId, until] of deletedFileIds) {
    if (until <= now) deletedFileIds.delete(fileId);
  }
  for (const [key, until] of deletedPrefixes) {
    if (until <= now) deletedPrefixes.delete(key);
  }
  for (const fileId of fileIds.slice(0, 500)) {
    if (fileId != null) deletedFileIds.set(String(fileId), expiresAt);
  }
  if (prefix) deletedPrefixes.set(prefix, expiresAt);
  while (deletedFileIds.size > 10_000) {
    deletedFileIds.delete(deletedFileIds.keys().next().value);
  }
  while (deletedPrefixes.size > 2000) {
    deletedPrefixes.delete(deletedPrefixes.keys().next().value);
  }
}

// Un contenu réimporté depuis une archive ne doit plus être masqué.
function forgetDeletedPrefix(prefix) {
  deletedPrefixes.delete(prefix);
}

function isRecentlyDeleted(image) {
  const now = Date.now();
  for (const [fileId, expiresAt] of deletedFileIds) {
    if (expiresAt <= now) deletedFileIds.delete(fileId);
  }
  for (const [prefix, expiresAt] of deletedPrefixes) {
    if (expiresAt <= now) deletedPrefixes.delete(prefix);
  }
  if (deletedFileIds.has(String(image.fileId))) return true;
  for (const prefix of deletedPrefixes.keys()) {
    if (String(image.name || "").startsWith(prefix)) return true;
  }
  return false;
}

// ---------- Contenus envoyés ----------

// Évalue si un contenu en échec peut être repris et, sinon, dit précisément
// ce qui manque (segments introuvables, clé AES absente, source de flux perdue).
// Tolérant aux anciens job.json : entrées sans webUri ou au format { name },
// segments retrouvés dans la bibliothèque TikTok, jeton régénérable.
function assessJobResume(job, libraryImages = []) {
  if (job.status !== "error") {
    return { resumable: false, issue: "Le contenu n'est pas en échec.", state: null };
  }
  const jobDir = path.join(config.outputsDir, job.id);
  const state = collectJobSegments(job, { libraryImages });
  const hasKey = fs.existsSync(path.join(jobDir, "enc.key"));
  const hasSource = fs.existsSync(path.join(jobDir, "source"));
  const distributedRemote =
    job.queue === "distributed" &&
    job.sourceMode === "remote" &&
    typeof job.sourceRemote?.url === "string" &&
    job.sourceRemote.url.length > 0;
  // Envoi relayé : le worker peut avoir conservé la vidéo sur son propre disque.
  const retainedSource =
    job.queue === "distributed" &&
    job.sourceMode === "relay" &&
    Boolean(job.sourceRetained?.workerId);
  // Tous les segments sont retrouvés (job.json et/ou bibliothèque TikTok) et
  // la clé AES est là : Reprendre finalise sans la source.
  if (state.hasAll && hasKey) return { resumable: true, issue: null, state };
  if (hasSource || retainedSource) return { resumable: true, issue: null, state };
  if (distributedRemote) return { resumable: true, issue: null, state };
  const expectedTotal = Number(job.segmentsTotal) || 0;
  const uploaded = (Array.isArray(job.segments) ? job.segments : []).filter(
    (entry) =>
      segmentNameForJob(job.id, entry) &&
      (isBundleSegment(entry) ||
        isHfSegment(entry) ||
        (typeof entry?.webUri === "string" && entry.webUri.trim()))
  ).length;
  let localCount = 0;
  try {
    localCount = fs
      .readdirSync(jobDir)
      .filter((name) => /^seg_\d{5}\.ts$/.test(name)).length;
  } catch {
    localCount = 0;
  }
  const canContinueLocal =
    expectedTotal > 0 &&
    hasKey &&
    uploaded < expectedTotal &&
    (localCount === expectedTotal || localCount === expectedTotal - uploaded) &&
    fs.existsSync(path.join(jobDir, "master.m3u8"));
  if (canContinueLocal) return { resumable: true, issue: null, state };
  let issue;
  if (state.hasAll && !hasKey) {
    issue = "le fichier de lecture nécessaire est absent du dossier du contenu";
  } else if (state.expected > 0 && state.missing > 0) {
    issue = `il manque ${state.missing} fichier(s) de lecture sur ${state.expected}`;
  } else if (job.queue === "distributed" && job.sourceMode === "relay") {
    issue = "la vidéo envoyée en flux n'est pas conservée sur le serveur ; il faut renvoyer la vidéo";
  } else if (job.queue === "distributed") {
    issue = "la vidéo source n'est plus disponible sur le serveur ; il faut renvoyer la vidéo";
  } else {
    issue = "la vidéo source et les segments nécessaires ne sont plus disponibles ; il faut renvoyer la vidéo";
  }
  return { resumable: false, issue, state };
}

function formatDiagnosticSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  return `${Math.max(1, Math.round(value / (1024 * 1024)))} Mo`;
}

// Diagnostic lisible d'un job en échec : où il s'est arrêté, combien de
// segments sont prêts, où se trouve la source et ce que fait « Reprendre ».
function jobFailureDiagnostic(job, resume) {
  if (job.status !== "error") return null;
  const state = resume?.state || collectJobSegments(job);
  const jobDir = path.join(config.outputsDir, job.id);
  const list = Array.isArray(job.segments) ? job.segments : [];
  const sent = Math.max(
    Number(job.segmentsUploaded) || 0,
    list.length,
    state.segments.length
  );
  const expected = state.expected || sent || null;
  const percent =
    expected && expected > 0 ? Math.min(100, Math.round((sent / expected) * 100)) : null;
  const sourceMode =
    job.queue === "distributed"
      ? job.sourceMode || "file"
      : job.inputMode === "remote"
        ? "remote"
        : "file";
  const retained = job.sourceRetained?.workerId ? job.sourceRetained : null;
  const hasSourceFile = fs.existsSync(path.join(jobDir, "source"));
  const hasKey = fs.existsSync(path.join(jobDir, "enc.key"));
  const playlist = fs.existsSync(path.join(jobDir, "master.m3u8"));
  const hasRemote = sourceMode === "remote" && typeof job.sourceRemote?.url === "string";
  let phase = "source";
  if (state.hasAll) phase = "finalize";
  else if (sent > 0) phase = "upload";
  else if (Number(job.convertOutTime) > 0 || Number(job.convertDuration) > 0) phase = "conversion";
  const phaseLabels = {
    finalize: "pendant la finalisation",
    upload: "pendant l'enregistrement du média",
    conversion: "pendant la conversion",
    source: "pendant la préparation de la source",
  };
  const diagnostic = {
    phase,
    phaseLabel: phaseLabels[phase],
    segmentsSent: sent,
    segmentsExpected: expected,
    percent,
    sourceMode,
    sourceAvailable: Boolean(retained || hasSourceFile || hasRemote),
    sourceRetainedOn: retained ? retained.workerName || "worker" : null,
    sourceRetainedSize: retained ? formatDiagnosticSize(retained.size) : null,
    keyPresent: hasKey,
    playlistPresent: playlist,
    resumable: Boolean(resume?.resumable),
  };
  if (diagnostic.resumable) {
    if (state.hasAll && hasKey) {
      diagnostic.reason = `le média est entièrement traité${playlist ? "" : " (la finalisation sera refaite)"}`;
      diagnostic.action = "Clique sur « Reprendre » : le média est finalisé sans renvoyer la vidéo.";
    } else if (state.hasAll && !hasKey) {
      diagnostic.reason = "le média est traité mais un fichier de lecture manque : la conversion peut repartir de la source conservée";
      diagnostic.action = "Clique sur « Reprendre » : la conversion relance depuis la source conservée.";
    } else if (retained) {
      const size = formatDiagnosticSize(retained.size);
      diagnostic.reason = `la vidéo${size ? ` (${size})` : ""} est conservée sur le worker « ${retained.workerName || "worker"} »`;
      diagnostic.action = "Clique sur « Reprendre » : la conversion relance depuis la source conservée, sans renvoyer la vidéo.";
    } else if (hasRemote) {
      diagnostic.reason = "le lien source est conservé dans le job : la conversion peut repartir du lien";
      diagnostic.action = "Clique sur « Reprendre » : la conversion relance depuis le lien source.";
    } else if (hasSourceFile) {
      diagnostic.reason = "la vidéo source est conservée sur le serveur";
      diagnostic.action = "Clique sur « Reprendre » : la conversion relance depuis la source conservée.";
    } else {
      diagnostic.reason = "la reprise est possible depuis les fichiers conservés";
      diagnostic.action = "Clique sur « Reprendre » pour relancer ce contenu.";
    }
  } else {
    diagnostic.reason = resume?.issue || "les données nécessaires ne sont pas disponibles";
    diagnostic.action = "Reprendre est impossible : renvoie la vidéo pour recommencer.";
  }
  return diagnostic;
}

// Taille de la source pour Médias : la taille connue au départ reste
// prioritaire ; pour un job terminé dont la taille était inconnue (playlist
// HLS, lien sans Content-Length), on reprend la somme des octets réellement
// reçus de la source. Aucune mesure : null (la colonne Taille reste « — »).
function mediaSourceSize(job) {
  if (Number.isFinite(job?.size)) return job.size;
  if (job?.status !== "done") return null;
  for (const raw of [job?.downloadReceived, job?.downloadTotal]) {
    if (raw == null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

function contentFromJob(job, libraryByJob = new Map(), { includeSegments = true, queueInfo = null } = {}) {
  const segments = Array.isArray(job.segments) ? job.segments : [];
  const libraryImages = libraryByJob.get(job.id) || [];
  const resume = assessJobResume(job, libraryImages);
  const lateFinalize = isLateFailure(job, libraryImages);
  const lateTotal = Math.max(
    Number(job.segmentsTotal) || 0,
    Number(job.segmentsUploaded) || 0,
    segments.length
  );
  const rawError = job.error || null;
  const oldBlame =
    !rawError || /interrompu le téléchargement|renvoie la vidéo pour recommencer/i.test(rawError);
  const contentError = lateFinalize
    ? resume.resumable
      ? "Le traitement s'est arrêté pendant la finalisation. Le média est conservé : utilise « Reprendre » pour finaliser sans renvoyer la vidéo."
      : "Le traitement s'est arrêté pendant la finalisation."
    : rawError
      ? visitorErrorMessage(rawError, "Le traitement n'a pas abouti. Réessaie ou renvoie la vidéo.")
      : null;
  const segmentName = (segment) =>
    segment.name ||
    (segment.segment ? `${job.id}-${String(segment.segment).replace(/\.ts$/, "")}` : null);
  const buildList = () => {
    const seen = new Set();
    const list = [];
    for (const segment of segments) {
      const name = segmentName(segment);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push({ name });
    }
    for (const image of libraryImages) {
      if (seen.has(image.name)) continue;
      seen.add(image.name);
      list.push({ name: image.name });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  };
  const list = includeSegments ? buildList() : null;
  const countSegments = () => {
    if (list) return list.length;
    const seen = new Set();
    for (const segment of segments) {
      const name = segmentName(segment);
      if (name) seen.add(name);
    }
    for (const image of libraryImages) {
      if (image.name) seen.add(image.name);
    }
    return seen.size;
  };
  // Un seul readdirSync par contenu au lieu d'un existsSync par segment.
  let localFiles = null;
  const hasLocal = (file) => {
    if (!LOCAL_SEGMENT_RE.test(String(file || ""))) return false;
    if (!localFiles) {
      try {
        localFiles = UUID_RE.test(String(job.id))
          ? new Set(fs.readdirSync(path.join(config.outputsDir, job.id)))
          : new Set();
      } catch {
        localFiles = new Set();
      }
    }
    return localFiles.has(file);
  };

  return {
    id: job.id,
    origin: "local",
    name: job.name || `Vidéo ${job.id.slice(0, 8)}`,
    createdAt: job.createdAt || null,
    duration: Number.isFinite(job.duration) ? job.duration : null,
    size: mediaSourceSize(job),
    quality:
      typeof job.quality === "string" && job.quality
        ? job.quality
        : Number.isFinite(job.height) && job.height > 0
          ? `${Math.round(job.height)}p`
          : null,
    resolution:
      typeof job.resolution === "string" && job.resolution
        ? job.resolution
        : Number.isFinite(job.width) && Number.isFinite(job.height) && job.width > 0 && job.height > 0
          ? `${Math.round(job.width)}×${Math.round(job.height)}`
          : null,
    audioTracks: Number.isFinite(job.audioTracks) ? job.audioTracks : null,
    encodeMode: ["copy", "convert"].includes(job.encodeMode) ? job.encodeMode : null,
    encodeLabel: typeof job.encodeLabel === "string" && job.encodeLabel ? job.encodeLabel : null,
    videoAction: ["copy", "convert"].includes(job.videoAction) ? job.videoAction : null,
    audioAction: ["copy", "convert", "none"].includes(job.audioAction) ? job.audioAction : null,
    segDuration: job.segDuration || null,
    status:
      job.status === "done" ? "done" : job.status === "error" ? "error" : "processing",
    stage: job.status === "queued" ? "queued" : job.stage || job.status,
    queuePosition: queueInfo?.position || null,
    queueTotal: queueInfo?.total || null,
    error: contentError,
    segmentsTotal: job.segmentsTotal || countSegments() || null,
    segmentsUploaded: job.segmentsUploaded ?? countSegments(),
    segmentsWithoutImage: segments.filter(
      (segment) =>
        segment?.segment &&
        !segment.webUri &&
        !isBundleSegment(segment) &&
        !isHfSegment(segment) &&
        !hasLocal(segment.segment)
    ).length,
    localSegments: segments.filter(
      (segment) => segment?.segment && hasLocal(segment.segment)
    ).length,
    playerUrl: job.status === "done" && job.playerUrl ? job.playerUrl : null,
    ...(includeSegments ? { segments: list } : {}),
    incomplete: !job.name || job.duration == null,
    archivable:
      job.status === "done" &&
      fs.existsSync(path.join(config.outputsDir, job.id, "master.m3u8")) &&
      fs.existsSync(path.join(config.outputsDir, job.id, "enc.key")),
    resumable: resume.resumable,
    resumeIssue: resume.resumable ? null : resume.issue,
    diagnostic: job.status === "error" ? jobFailureDiagnostic(job, resume) : null,
    backup: publicBackupState(job),
    publicPlayerUrl: null,
  };
}

function publicBackupState(job) {
  const dropbox = job?.dropbox;
  if (!dropbox || typeof dropbox !== "object") return null;
  const status = ["sending", "sent", "error"].includes(dropbox.status) ? dropbox.status : "error";
  const outdated =
    status === "sent" &&
    typeof dropbox.signature === "string" &&
    Boolean(dropbox.signature) &&
    dropbox.signature !== backupSignature(job);
  return {
    status,
    automatic: Boolean(dropbox.automatic),
    restored: Boolean(dropbox.restored),
    outdated,
    path: typeof dropbox.path === "string" ? dropbox.path : null,
    filename: typeof dropbox.filename === "string" ? dropbox.filename : null,
    size: Number.isFinite(dropbox.size) ? dropbox.size : null,
    uploadedAt: Number.isFinite(dropbox.uploadedAt) ? dropbox.uploadedAt : null,
    failedAt: Number.isFinite(dropbox.failedAt) ? dropbox.failedAt : null,
    error:
      typeof dropbox.error === "string"
        ? visitorErrorMessage(dropbox.error, "Le service de sauvegarde est indisponible pour le moment.")
        : null,
  };
}

function contentFromLibrary(id, images, { includeSegments = true } = {}) {
  const sorted = [...images].sort((a, b) => a.name.localeCompare(b.name));
  const first = sorted[0];
  return {
    id,
    origin: "online",
    name: `Vidéo ${id.slice(0, 8)}`,
    createdAt: first?.createdAt ? Date.parse(`${first.createdAt}T00:00:00`) || null : null,
    duration: null,
    size: null,
    quality: null,
    resolution: null,
    audioTracks: null,
    segDuration: null,
    status: "recovered",
    error: null,
    segmentsTotal: sorted.length,
    segmentsUploaded: sorted.length,
    playerUrl: null,
    ...(includeSegments ? { segments: sorted.map((image) => ({ name: image.name })) } : {}),
    incomplete: true,
    archivable: false,
    resumable: false,
    resumeIssue: null,
    backup: null,
    publicPlayerUrl: null,
  };
}

// Contenus locaux (fichiers de suivi) + archives TikTok dont les fichiers
// locaux ont disparu (segments nommés <uuid>-seg_xxxxx), les plus récents d'abord.
// Les listes sont filtrées par propriétaire ; les archives orphelines
// (anciennes images sans job.json) appartiennent à l'admin.
async function collectContents(user, { includeSegments = true } = {}) {
  const allLocalJobs = listJobs();
  const allJobsById = new Map(allLocalJobs.map((job) => [job.id, job]));
  // Un contenu annulé reste dans job.json comme trace terminale, mais il
  // n'apparaît plus dans les listes Médias / Contenus.
  const localJobs = allLocalJobs.filter(
    (job) => ownsJob(job, user) && job.status !== "cancelled"
  );
  const localIds = new Set(allLocalJobs.map((job) => job.id));
  const libraryByJob = new Map();
  let libraryError = null;
  let libraryPending = false;
  let libraryUpdatedAt = null;

  if (config.tiktokConfigured) {
    // Jamais d'attente TikTok ici : la liste répond avec l'instantané mémoire
    // (même ancien). Une lecture en arrière-plan le met à jour, et l'interface
    // recharge la liste une fois le rafraîchissement terminé.
    const snapshot = getLibrarySnapshot();
    libraryUpdatedAt = snapshot.fetchedAt;
    if (!snapshot.fresh) {
      const refresh = refreshLibraryInBackground();
      libraryPending = Boolean(refresh) || snapshot.pending;
    }
    if (snapshot.error && !snapshot.fresh) libraryError = snapshot.error;
    try {
      const images = snapshot.images.filter((image) => !isRecentlyDeleted(image));
      for (const image of images) {
        const match = SEGMENT_IMAGE_RE.exec(image.name || "");
        if (!match) continue;
        const id = match[1].toLowerCase();
        const ownerJob = allJobsById.get(id);
        if (ownerJob) {
          if (!ownsJob(ownerJob, user)) continue;
        } else if (!isAdminUser(user)) {
          continue;
        }
        if (!libraryByJob.has(id)) libraryByJob.set(id, []);
        libraryByJob.get(id).push(image);
      }
    } catch (err) {
      // La liste locale reste disponible même si TikTok ne répond pas.
      libraryError = err.message;
      console.warn("[contents] bibliothèque TikTok indisponible :", err.message);
    }
  }

  const isAdmin = isAdminUser(user);
  const queue = queuePositions(allLocalJobs);
  const contents = localJobs.map((job) => {
    const content = contentFromJob(job, libraryByJob, {
      includeSegments,
      queueInfo: queue.get(job.id) || null,
    });
    // Bouton « Copier le lien m3u8 » : admin uniquement, jamais envoyé aux users.
    if (isAdmin && content.archivable) content.m3u8Direct = true;
    if (content.origin === "local") {
      try {
        const token = ensureItemPublicToken(user.username, content.id);
        content.publicPlayerUrl = `/player.html?job=${encodeURIComponent(content.id)}&t=${encodeURIComponent(token)}`;
        content.publicStatusUrl = `/status.html?job=${encodeURIComponent(content.id)}&t=${encodeURIComponent(token)}`;
      } catch (err) {
        console.warn(`[media ${content.id}] jeton public :`, err.message);
      }
    }
    return content;
  });
  for (const [id, images] of libraryByJob) {
    if (localIds.has(id)) continue;
    contents.push(contentFromLibrary(id, images, { includeSegments }));
  }
  contents.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return {
    contents,
    warning: libraryError ? "Le service de stockage est temporairement indisponible." : null,
    libraryPending,
    libraryUpdatedAt,
    backupConfigured: config.dropboxConfigured,
    backupIntervalMinutes: config.dropboxBackupIntervalMinutes,
  };
}

// Liste des segments d'un contenu (chargée à la demande par l'interface :
// les listes /api/media et /api/contents ne transportent plus les 100 noms).
async function contentSegments(req, id) {
  if (!UUID_RE.test(id)) {
    return { error: [400, "Identifiant de contenu invalide."] };
  }
  const job = getJob(id);
  if (job) {
    if (!ownsJob(job, req.user) || job.status === "cancelled") {
      return { error: [404, "Contenu introuvable."] };
    }
    return { segments: contentFromJob(job, new Map(), { includeSegments: true }).segments };
  }
  if (!isAdminUser(req.user)) return { error: [404, "Contenu introuvable."] };
  let library;
  try {
    library = await listLibraryCached();
  } catch (err) {
    console.error("[contents segments]", err.message);
    return { error: [502, "Le service de stockage est temporairement indisponible."] };
  }
  const prefix = `${id}-seg_`;
  const images = library.filter(
    (image) => String(image.name || "").startsWith(prefix) && !isRecentlyDeleted(image)
  );
  if (images.length === 0) return { error: [404, "Contenu introuvable."] };
  return {
    segments: contentFromLibrary(id, images, { includeSegments: true }).segments,
  };
}

// ---------- Médias : dossiers, fiches, couvertures (par utilisateur) ----------

const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 }, // 2 Mo
});

function mediaAccess(req, contentId) {
  if (!UUID_RE.test(contentId)) {
    return { error: [400, "Identifiant de contenu invalide."] };
  }
  const job = getJob(contentId);
  if (job) {
    if (!ownsJob(job, req.user)) return { error: [404, "Contenu introuvable."] };
    return { job, origin: "local" };
  }
  // Archive TikTok sans job.json : seul l'admin gère ses archives orphelines.
  if (!isAdminUser(req.user)) return { error: [404, "Contenu introuvable."] };
  return { job: null, origin: "online" };
}

function folderPathFor(folders, folderId) {
  if (!folderId) return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const pathItems = [];
  const seen = new Set();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    pathItems.unshift({ id: current.id, name: current.name });
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  return pathItems;
}

function coverMatches(cover, image) {
  if (!cover || !image) return false;
  if (cover.imageName && image.name === cover.imageName) return true;
  if (cover.webUri && image.webUri && cover.webUri === image.webUri) return true;
  if (cover.fileId && image.fileId && String(cover.fileId) === String(image.fileId)) return true;
  return false;
}

function coverTikTokFailure(action, err) {
  const message =
    err?.userMessage || err?.message || "TikTok n'a pas répondu.";
  const wrapped = new Error(`TikTok a refusé de ${action} la couverture : ${message}`);
  wrapped.userMessage = wrapped.message;
  wrapped.statusCode = Number.isFinite(err?.statusCode) ? err.statusCode : 502;
  return wrapped;
}

async function uploadCoverToTikTok(contentId, pngBuffer, source) {
  const imageName = makeCoverImageName(contentId);
  let webUri;
  try {
    webUri = await uploadPng(pngBuffer, imageName);
  } catch (err) {
    throw coverTikTokFailure("enregistrer", err);
  }
  let fileId = null;
  try {
    const images = await listLibrary();
    const found = images.find((image) => image.name === imageName || image.webUri === webUri);
    if (found?.fileId) fileId = found.fileId;
  } catch {
    // file_id sera retrouvé plus tard via web_uri, l'envoi reste valide.
  }
  return {
    imageName,
    webUri,
    ...(fileId ? { fileId } : {}),
    source,
  };
}

async function deleteCoverImageOnTikTok(cover) {
  if (!cover || !config.tiktokConfigured) return { deleted: false, warning: null };
  try {
    const images = await listLibrary();
    const found = images.find((image) => coverMatches(cover, image));
    if (!found) return { deleted: false, warning: null };
    const results = await deleteImages([found.fileId]);
    if (results.some((result) => result.ok)) return { deleted: true, warning: null };
    return {
      deleted: false,
      warning: "L'ancienne couverture n'a pas pu être supprimée pour le moment.",
    };
  } catch (err) {
    return {
      deleted: false,
      warning: "L'ancienne couverture n'a pas pu être supprimée pour le moment.",
    };
  }
}

async function migrateLegacyCover(username, contentId, cover) {
  if (cover?.webUri) return cover;
  const legacyPath = legacyCoverFilePath(contentId);
  let legacyBytes;
  try {
    legacyBytes = await fsp.readFile(legacyPath);
  } catch {
    return cover || null;
  }
  if (!legacyBytes.length) return cover || null;
  if (!config.tiktokConfigured) {
    const error = new Error(
      "Cette ancienne couverture locale n'est pas encore sur TikTok. TikTok n'est pas configuré : renseigne TIKTOK_ORG_ID et TIKTOK_COOKIE, puis redémarre le serveur pour la migrer."
    );
    error.statusCode = 503;
    throw error;
  }
  const pngBuffer = await prepareCoverPng(legacyBytes);
  const meta = await uploadCoverToTikTok(contentId, pngBuffer, cover?.source || "upload");
  setItemCover(username, contentId, meta);
  removeLegacyCoverFile(contentId);
  return getMediaState(username).items[contentId]?.cover || meta;
}

function enrichMediaItem(content, entry, folders, isAdmin) {
  const folderIds = new Set(folders.map((folder) => folder.id));
  const rawFolderId = entry?.folderId && folderIds.has(entry.folderId) ? entry.folderId : null;
  const cover =
    entry?.cover && typeof entry.cover === "object" && !Array.isArray(entry.cover)
      ? entry.cover
      : null;
  const coverUrl =
    cover && (cover.webUri || cover.filename)
      ? `/api/media/${content.id}/cover?v=${cover.updatedAt || 0}`
      : null;
  const item = {
    ...content,
    name:
      content.origin === "online" && typeof entry?.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : content.name,
    description: typeof entry?.description === "string" ? entry.description : "",
    folderId: rawFolderId,
    folderPath: folderPathFor(folders, rawFolderId),
    trashedAt: Number.isFinite(entry?.trashedAt) ? entry.trashedAt : null,
    coverUrl,
    coverUpdatedAt: cover?.updatedAt || null,
    coverMissing: Boolean(cover?.missing),
    coverSource: cover?.source || null,
  };
  if (!isAdmin) delete item.m3u8Direct;
  return item;
}

app.get("/api/media", async (req, res) => {
  const startedAt = performance.now();
  try {
    // ?light=1 : listes sans le tableau complet des segments (chargé par
    // /api/media/:id/segments à l'ouverture de la fiche). Contrat par défaut
    // inchangé pour les tests et les clients existants.
    const light = req.query.light === "1" || req.query.light === "true";
    const collected = await collectContents(req.user, { includeSegments: !light });
    const state = getMediaState(req.user.username);
    const isAdmin = isAdminUser(req.user);
    const items = collected.contents.map((content) =>
      enrichMediaItem(content, state.items[content.id], state.folders, isAdmin)
    );
    const durationMs = Math.round(performance.now() - startedAt);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Server-Timing", `app;dur=${durationMs}`);
    if (durationMs > 1500) console.warn(`[slow] GET /api/media ${durationMs} ms`);
    res.json({
      folders: state.folders,
      items,
      warning: collected.warning,
      libraryPending: collected.libraryPending,
      libraryUpdatedAt: collected.libraryUpdatedAt,
      backupConfigured: collected.backupConfigured,
      backupIntervalMinutes: collected.backupIntervalMinutes,
      user: publicUser(req.user),
    });
  } catch (err) {
    console.error("[media]", err);
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.get("/api/media/:id/segments", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { segments, error } = await contentSegments(req, String(req.params.id || "").toLowerCase());
  if (error) return res.status(error[0]).json({ error: error[1] });
  res.json({ id: req.params.id, segments });
});

app.post("/api/media/folders", express.json(), (req, res) => {
  try {
    const folder = createFolder(req.user.username, {
      name: req.body?.name,
      parentId: req.body?.parentId ?? null,
    });
    res.status(201).json({ ok: true, folder });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.patch("/api/media/folders/:folderId", express.json(), (req, res) => {
  try {
    const folder = renameFolder(req.user.username, req.params.folderId, req.body?.name);
    res.json({ ok: true, folder });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.delete("/api/media/folders/:folderId", (req, res) => {
  try {
    const mode = req.query.contents === "trash" ? "trash" : "unfile";
    const result = deleteFolder(req.user.username, req.params.folderId, mode);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

// Partage public d'un dossier : active, réinitialise ou désactive le lien.
// Seul le propriétaire du dossier peut le gérer ; aucun jeton n'est journalisé.
app.post("/api/media/folders/:folderId/public-share", (req, res) => {
  try {
    const result = enableFolderPublicShare(req.user.username, req.params.folderId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, folderId: result.folderId, shared: true, publicFolderUrl: result.publicFolderUrl });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.post("/api/media/folders/:folderId/public-share/reset", (req, res) => {
  try {
    const result = resetFolderPublicShareToken(req.user.username, req.params.folderId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, folderId: result.folderId, shared: true, publicFolderUrl: result.publicFolderUrl });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.delete("/api/media/folders/:folderId/public-share", (req, res) => {
  try {
    const result = disableFolderPublicShare(req.user.username, req.params.folderId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, folderId: result.folderId, shared: false, publicFolderUrl: null });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.patch("/api/media/:id", express.json(), async (req, res) => {
  const { id } = req.params;
  const access = mediaAccess(req, id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const patch = {};
  let title = null;
  let hasChange = false;

  if (Object.prototype.hasOwnProperty.call(body, "title")) {
    title = typeof body.title === "string" ? body.title.trim() : "";
    if (title.length < 1 || title.length > 120) {
      return res.status(400).json({ error: "Le titre doit contenir entre 1 et 120 caractères." });
    }
    hasChange = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, "description")) {
    if (typeof body.description !== "string") {
      return res.status(400).json({ error: "Description invalide." });
    }
    if (body.description.trim().length > 2000) {
      return res.status(400).json({ error: "La description doit contenir 2000 caractères maximum." });
    }
    patch.description = body.description;
    hasChange = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, "folderId")) {
    const folderId = body.folderId === null || body.folderId === "" ? null : String(body.folderId);
    if (folderId) {
      const state = getMediaState(req.user.username);
      if (!state.folders.some((folder) => folder.id === folderId)) {
        return res.status(404).json({ error: "Dossier introuvable." });
      }
    }
    patch.folderId = folderId;
    hasChange = true;
  }
  if (!hasChange) {
    return res.status(400).json({ error: "Aucune modification demandée." });
  }

  try {
    if (title) {
      if (access.job) {
        const job = getJob(id);
        updateJob(id, { name: title });
        await saveJob(getJob(id) || job);
      } else {
        patch.title = title;
      }
    }
    if (Object.keys(patch).length > 0) updateMediaItem(req.user.username, id, patch);
    res.json({ ok: true, id, title: title || undefined });
  } catch (err) {
    console.error("[media]", err.message);
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.post("/api/media/:id/trash", (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  try {
    trashItem(req.user.username, req.params.id);
    res.json({ ok: true, id: req.params.id });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

app.post("/api/media/:id/restore", (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  try {
    restoreItem(req.user.username, req.params.id);
    res.json({ ok: true, id: req.params.id });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

// Réinitialise le lien de partage public d'un média : nouveau jeton stable,
// anciens jetons de lecture éphémères révoqués.
app.post("/api/media/:id/public-link/reset", (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  if (!access.job) {
    return res.status(409).json({
      error: "Ce contenu n'est pas lisible sur ce serveur : pas de lien public à réinitialiser.",
    });
  }
  try {
    const id = req.params.id.toLowerCase();
    const token = resetPublicShareToken(req.user.username, id);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      id,
      publicPlayerUrl: `/player.html?job=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}`,
      publicStatusUrl: `/status.html?job=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}`,
      ttlSeconds: config.publicPlayTtlSeconds,
    });
  } catch (err) {
    console.error(`[media ${req.params.id}] réinitialisation du lien public :`, err.message);
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

// La couverture n'est plus lue sur le disque local : elle est résolue à la
// demande depuis la bibliothèque TikTok (URL CDN signée fraîche), puis servie
// par tk-cdn. Une ancienne couverture locale est migrée une seule fois.
app.get("/api/media/:id/cover", async (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  const { id } = req.params;
  const state = getMediaState(req.user.username);
  let cover = state.items[id]?.cover || null;
  if (!cover) {
    try {
      const legacyStat = fs.statSync(legacyCoverFilePath(id));
      if (legacyStat.isFile()) {
        cover = { filename: "cover.jpg", updatedAt: Math.round(legacyStat.mtimeMs), source: "upload" };
      }
    } catch {
      // aucune ancienne couverture locale
    }
  }
  if (!cover) {
    return res.status(404).type("text/plain").send("Aucune couverture enregistrée pour ce média.");
  }

  try {
    if (!cover.webUri) {
      cover = await migrateLegacyCover(req.user.username, id, cover);
    }
    if (!cover?.webUri) {
      return res.status(404).type("text/plain").send("Couverture introuvable.");
    }
    let image;
    try {
      // Cache mémoire réservé aux URLs versionnées (?v=) du Dashboard : une
      // requête sans version (API brute, diagnostic) va toujours sur TikTok.
      const useCache = typeof req.query.v === "string";
      image = await fetchCoverImage(cover.webUri, { useCache });
    } catch (err) {
      throw new Error(`Couverture introuvable dans la bibliothèque TikTok (${err.message}).`);
    }
    res.setHeader("Content-Type", image.type);
    // L'URL de couverture porte ?v=<updatedAt> : tant que la version n'a pas
    // changé, le navigateur peut garder l'image sans la redemander.
    const versionParam = typeof req.query.v === "string" ? req.query.v : "";
    const coverVersion = String(cover.updatedAt || 0);
    res.setHeader(
      "Cache-Control",
      versionParam && versionParam === coverVersion
        ? "private, max-age=604800, immutable"
        : "private, max-age=30"
    );
    res.send(image.bytes);
  } catch (err) {
    console.warn(`[media cover ${id}]`, err.message);
    res.setHeader("Cache-Control", "no-store");
    res
      .status(err.statusCode || 502)
      .type("text/plain")
      .send(visitorErrorMessage(err.message, "Couverture indisponible pour le moment."));
  }
});

app.post("/api/media/:id/cover", (req, res) => {
  if (!config.tiktokConfigured) {
    return res.status(503).json({
      error: "Le service de stockage n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  const preAccess = mediaAccess(req, req.params.id);
  if (preAccess.error) return res.status(preAccess.error[0]).json({ error: preAccess.error[1] });
  if (!preAccess.job) {
    return res.status(409).json({
      error: "La couverture n'est disponible que pour un contenu présent sur ce serveur.",
    });
  }
  coverUpload.single("cover")(req, res, async (uploadErr) => {
    if (uploadErr) {
      const message =
        uploadErr.code === "LIMIT_FILE_SIZE"
          ? "Image trop volumineuse (2 Mo maximum)."
          : `Envoi de l'image impossible : ${uploadErr.message}`;
      return res.status(400).json({ error: message });
    }
    const access = mediaAccess(req, req.params.id);
    if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ error: "Aucune image reçue (champ « cover »)." });
    }
    const { id } = req.params;
    const oldCover = getMediaState(req.user.username).items[id]?.cover || null;
    try {
      const pngBuffer = await prepareCoverPng(req.file.buffer);
      const meta = await uploadCoverToTikTok(id, pngBuffer, "upload");
      let entry;
      try {
        entry = setItemCover(req.user.username, id, meta);
      } catch (err) {
        await deleteCoverImageOnTikTok(meta);
        throw err;
      }
      removeLegacyCoverFile(id);
      const warnings = [];
      if (oldCover && oldCover.webUri !== meta.webUri) {
        const cleanup = await deleteCoverImageOnTikTok(oldCover);
        if (cleanup.warning) warnings.push(cleanup.warning);
      }
      res.json({ ok: true, cover: publicCover(entry.cover), warnings });
    } catch (err) {
      console.error("[media cover]", err.message);
      const status = err instanceof MediaError ? err.statusCode : err.statusCode || 502;
      res.status(status).json({
        error: visitorErrorMessage(err.message, "Impossible d'enregistrer la couverture pour le moment. Réessaie plus tard."),
      });
    }
  });
});

app.post(["/api/media/:id/cover/from-video", "/api/media/:id/cover/from-tiktok"], express.json(), async (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  if (!access.job) {
    return res.status(409).json({ error: "Aucune image n'est disponible pour ce contenu." });
  }
  if (!config.tiktokConfigured) {
    return res.status(503).json({
      error: "Le service de stockage n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  const job = getJob(req.params.id);
  await resolveJobSegments(job);
  const segments = (Array.isArray(job.segments) ? job.segments : []).filter((segment) => segment?.webUri);
  if (segments.length === 0) {
    return res.status(409).json({ error: "Ce contenu n'a aucune image associée." });
  }
  const requestedName =
    typeof req.body?.segmentName === "string" ? req.body.segmentName.trim() : null;
  const requestedIndex = Number.isInteger(req.body?.segmentIndex) ? req.body.segmentIndex : 0;
  const segment = requestedName
    ? segments.find((entry) => entry.segment === requestedName || entry.name === requestedName)
    : segments[Math.max(0, Math.min(segments.length - 1, requestedIndex))];
  if (!segment) return res.status(404).json({ error: "Image introuvable pour ce contenu." });

  const { id } = req.params;
  const oldCover = getMediaState(req.user.username).items[id]?.cover || null;
  try {
    const urls = await resolveImageUrls([segment.webUri], {
      scope: jobLibraryDateScope(job),
      scanKey: job.id,
    });
    const cdnUrl = urls.get(segment.webUri);
    if (!cdnUrl) throw new Error("Image TikTok indisponible.");
    const upstream = await fetch(cdnUrl, { signal: AbortSignal.timeout(30_000) });
    if (!upstream.ok) {
      throw new Error(`Téléchargement de l'image TikTok impossible (HTTP ${upstream.status}).`);
    }
    const imageBytes = Buffer.from(await upstream.arrayBuffer());
    if (imageBytes.length > 30 * 1024 * 1024) {
      throw new Error("Image TikTok trop volumineuse pour une couverture.");
    }
    let payload = await extractSegment(imageBytes);
    // Les segments HLS sont chiffrés AES-128-CBC (IV = numéro de séquence).
    // On déchiffre le premier segment pour en extraire une vraie image fixe.
    const isImage =
      (payload[0] === 0xff && payload[1] === 0xd8) ||
      (payload.length >= 8 && payload.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    if (!isImage) {
      try {
        const keyPath = path.join(config.outputsDir, id, "enc.key");
        const key = await fsp.readFile(keyPath);
        if (key.length === 16 && payload.length > 0 && payload.length % 16 === 0) {
          const match = /seg_(\d+)\.ts$/i.exec(segment.segment || "");
          const sequence = match ? Number(match[1]) : Math.max(0, requestedIndex);
          const iv = Buffer.alloc(16);
          iv.writeBigUInt64BE(BigInt(Number.isFinite(sequence) ? sequence : 0), 8);
          const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
          payload = Buffer.concat([decipher.update(payload), decipher.final()]);
        }
      } catch {
        // Payload déjà lisible ou clé absente : on tente la conversion directe.
      }
    }
    let pngBuffer;
    if (isImage) {
      pngBuffer = await prepareCoverPng(payload);
    } else {
      const h264 = extractH264FromTs(payload);
      if (!h264) {
        throw new MediaError("Impossible d'extraire une image fixe depuis ce segment TikTok.", 400);
      }
      pngBuffer = await prepareCoverPngFromH264(h264);
    }
    const meta = await uploadCoverToTikTok(id, pngBuffer, "tiktok");
    let entry;
    try {
      entry = setItemCover(req.user.username, id, meta);
    } catch (err) {
      await deleteCoverImageOnTikTok(meta);
      throw err;
    }
    removeLegacyCoverFile(id);
    const warnings = [];
    if (oldCover && oldCover.webUri !== meta.webUri) {
      const cleanup = await deleteCoverImageOnTikTok(oldCover);
      if (cleanup.warning) warnings.push(cleanup.warning);
    }
    res.json({ ok: true, cover: publicCover(entry.cover), warnings });
  } catch (err) {
    console.error(`[media cover tiktok ${id}]`, err.userMessage || err.message);
    const status = err instanceof MediaError ? err.statusCode : err.statusCode || 502;
    res.status(status >= 400 && status < 600 ? status : 502).json({
      error: visitorErrorMessage(
        err.userMessage || err.message,
        "Impossible d'enregistrer la couverture pour le moment. Réessaie plus tard."
      ),
    });
  }
});

app.delete("/api/media/:id/cover", async (req, res) => {
  const access = mediaAccess(req, req.params.id);
  if (access.error) return res.status(access.error[0]).json({ error: access.error[1] });
  const { id } = req.params;
  try {
    const oldCover = clearItemCover(req.user.username, id);
    removeLegacyCoverFile(id);
    const warnings = [];
    if (oldCover?.webUri) {
      const cleanup = await deleteCoverImageOnTikTok(oldCover);
      if (cleanup.warning) warnings.push(cleanup.warning);
    }
    res.json({ ok: true, warnings });
  } catch (err) {
    res.status(err instanceof MediaError ? err.statusCode : 500).json({
      error: visitorErrorMessage(err.message, "Opération impossible pour le moment. Réessaie plus tard."),
    });
  }
});

function publicCover(cover) {
  if (!cover || typeof cover !== "object") return null;
  return {
    imageName: cover.imageName || null,
    source: cover.source || null,
    updatedAt: Number.isFinite(cover.updatedAt) ? cover.updatedAt : null,
    missing: Boolean(cover.missing),
  };
}

app.get("/api/contents", async (req, res) => {
  const startedAt = performance.now();
  try {
    const light = req.query.light === "1" || req.query.light === "true";
    const {
      contents,
      warning,
      libraryPending,
      libraryUpdatedAt,
      backupConfigured,
      backupIntervalMinutes,
    } = await collectContents(req.user, { includeSegments: !light });
    const durationMs = Math.round(performance.now() - startedAt);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Server-Timing", `app;dur=${durationMs}`);
    if (durationMs > 1500) console.warn(`[slow] GET /api/contents ${durationMs} ms`);
    res.json({
      contents,
      warning,
      libraryPending,
      libraryUpdatedAt,
      backupConfigured,
      backupIntervalMinutes,
      user: publicUser(req.user),
    });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: "Impossible de lire les médias pour le moment. Réessaie plus tard." });
  }
});

app.get("/api/contents/:id/segments", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { segments, error } = await contentSegments(req, String(req.params.id || "").toLowerCase());
  if (error) return res.status(error[0]).json({ error: error[1] });
  res.json({ id: req.params.id, segments });
});

// Lien m3u8 direct (admin seulement) : URL signée, valable 24 h, qui marche
// sans cookie de session dans VLC ou une application externe.
app.get("/api/contents/:id/direct-link", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le lien m3u8 direct est réservé à l'administrateur." });
  }
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }
  const job = getJob(id);
  if (!job || !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  if (job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
    return res.status(409).json({ error: "Ce contenu n'est pas prêt à être lu." });
  }
  if (!fs.existsSync(path.join(config.outputsDir, id, "enc.key"))) {
    return res.status(404).json({ error: "Fichiers du contenu introuvables." });
  }
  const token = createDirectLinkToken(id);
  res.json({
    url: `/hls-direct/${id}/master.m3u8?t=${encodeURIComponent(token)}`,
    expiresInSeconds: Math.floor(DIRECT_LINK_TTL_MS / 1000),
  });
});

// Répare la playlist stockée d'un média (master.m3u8 absent ou invalide) sans
// reconvertir la vidéo : reconstruction depuis les segments déjà envoyés du
// job, validation stricte puis réécriture atomique. La clé AES et les segments
// TikTok ne sont pas modifiés.
app.post("/api/contents/:id/repair-playlist", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id || "").toLowerCase();
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }
  const job = getJob(id);
  if (!job || !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  if (job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
    return res.status(409).json({ error: "Ce contenu n'est pas prêt à être lu." });
  }
  const jobDir = path.join(config.outputsDir, id);
  if (!fs.existsSync(path.join(jobDir, "enc.key"))) {
    return res.status(409).json({
      error: "Un fichier de lecture est absent : il faut renvoyer la vidéo.",
    });
  }
  try {
    const { repaired } = await loadOrRepairStoredPlaylist(job, jobDir);
    const segments = job.segments.length;
    res.json({
      ok: true,
      id,
      repaired,
      valid: true,
      segments,
      message: repaired
        ? "Le média a été finalisé et vérifié sans reconvertir la vidéo."
        : "Le média est déjà prêt à la lecture.",
    });
  } catch (err) {
    console.error(`[repair-playlist ${id}]`, err.message);
    res.status(422).json({
      error: "Impossible de finaliser le média pour le moment. Réessaie plus tard.",
      code: "PLAYLIST_REPAIR_FAILED",
    });
  }
});

app.patch("/api/contents/:id", express.json(), async (req, res) => {
  const { id } = req.params;
  const job = getJob(id);
  if (!job || !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }

  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (name.length < 1 || name.length > 120) {
    return res.status(400).json({ error: "Le nom doit contenir entre 1 et 120 caractères." });
  }

  try {
    updateJob(id, { name });
    await saveJob(job);
    const { contents } = await collectContents(req.user);
    const content = contents.find((item) => item.id === id) || contentFromJob(job);
    res.json({ content });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: "Impossible d'enregistrer ce média pour le moment. Réessaie plus tard." });
  }
});

app.post("/api/contents/:id/resume", requireTiktok, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }
  const owned = getJob(id);
  if (!owned || !ownsJob(owned, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  try {
    const info = await resumeJob(id);
    const job = getJob(id);
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json({ ok: true, id, ...info, job: job ? publicJob(job) : null });
  } catch (err) {
    console.error(`[resume ${id}]`, err.message);
    res.status(err.statusCode || 500).json({
      error: visitorErrorMessage(err.userMessage || err.message, "Impossible de reprendre ce média pour le moment. Réessaie plus tard."),
    });
  }
});

// Envoie un message de test Telegram (réservé à l'administrateur). Le jeton
// du bot n'est jamais renvoyé ni journalisé.
app.post("/api/settings/test-telegram", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le test Telegram est réservé à l'administrateur." });
  }
  if (!config.telegramConfigured) {
    return res.status(503).json({
      error:
        "Telegram n'est pas configuré sur le serveur : ajoute TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID dans les variables d'environnement, puis redémarre le serveur.",
    });
  }
  try {
    const result = await sendTelegramTest();
    if (!result.ok) return res.status(502).json({ error: result.error });
    res.json({ ok: true });
  } catch {
    console.error("[telegram test] envoi impossible.");
    res.status(502).json({ error: "Envoi du message de test Telegram impossible." });
  }
});

// ---------- Workers FFmpeg : gestion réservée à l'administrateur ----------

app.get("/api/workers", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "La gestion des workers est réservée à l'administrateur." });
  }
  try {
    res.json(listWorkersView());
  } catch (err) {
    console.error("[workers]", err.message);
    res.status(500).json({ error: "Impossible de lire les serveurs de traitement pour le moment. Réessaie plus tard." });
  }
});

app.post("/api/workers", express.json(), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "La gestion des workers est réservée à l'administrateur." });
  }
  try {
    const { worker, token } = await createManagedWorker({
      name: req.body?.name,
      concurrency: req.body?.concurrency,
    });
    res.status(201).json({
      ok: true,
      worker,
      token,
      serverUrl: `${req.protocol}://${req.get("host")}`,
    });
  } catch (err) {
    if (err instanceof WorkerError) {
      return res.status(err.statusCode).json({
        error: visitorErrorMessage(err.userMessage || err.message, "Opération impossible pour le moment. Réessaie plus tard."),
      });
    }
    console.error("[workers create]", err.message);
    res.status(500).json({ error: "Impossible d'ajouter ce serveur de traitement pour le moment. Réessaie plus tard." });
  }
});

app.delete("/api/workers/:id", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "La gestion des workers est réservée à l'administrateur." });
  }
  try {
    const result = await deleteManagedWorker(req.params.id);
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerError) {
      return res.status(err.statusCode).json({
        error: visitorErrorMessage(err.userMessage || err.message, "Opération impossible pour le moment. Réessaie plus tard."),
      });
    }
    console.error("[workers delete]", err.message);
    res.status(500).json({ error: "Impossible de retirer ce serveur de traitement pour le moment. Réessaie plus tard." });
  }
});

// Demande la mise à jour d'un worker (id) ou de tous (all: true). Le worker
// concerné applique le paquet à son prochain contact puis renvoie sa version.
app.post("/api/workers/update", express.json(), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "La gestion des workers est réservée à l'administrateur." });
  }
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await requestWorkerUpdate({ id: body.id, all: body.all === true });
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerError) {
      return res.status(err.statusCode).json({
        error: visitorErrorMessage(err.userMessage || err.message, "Opération impossible pour le moment. Réessaie plus tard."),
      });
    }
    console.error("[workers update]", err.message);
    res.status(500).json({ error: "Impossible de mettre à jour ce serveur de traitement pour le moment. Réessaie plus tard." });
  }
});

// Enregistre l'ordre de priorité des workers externes (worker préféré en tête).
app.post("/api/workers/priority", express.json(), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "La gestion des workers est réservée à l'administrateur." });
  }
  try {
    const result = await setWorkerPriority(req.body?.order);
    res.json(result);
  } catch (err) {
    if (err instanceof WorkerError) {
      return res.status(err.statusCode).json({
        error: visitorErrorMessage(err.userMessage || err.message, "Opération impossible pour le moment. Réessaie plus tard."),
      });
    }
    console.error("[workers priority]", err.message);
    res.status(500).json({ error: "Impossible d'enregistrer l'ordre de priorité pour le moment. Réessaie plus tard." });
  }
});

// ---------- Journaux du Dashboard (administrateur) ----------

// Derniers messages du serveur (tampon circulaire en mémoire, jamais de
// fichier), réservés à l'administrateur connecté. Filtres facultatifs :
// `q` (texte), `level` (info, warn, error), `after` (seq > X pour le nouveau),
// `limit`. Les lignes sont renvoyées de la plus récente à la plus ancienne.
app.get("/api/logs", (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Les journaux sont réservés à l'administrateur." });
  }
  const rawLevel = typeof req.query.level === "string" ? req.query.level.trim().toLowerCase() : "";
  let level = null;
  if (rawLevel && rawLevel !== "all" && rawLevel !== "tous") {
    if (!["info", "warn", "error"].includes(rawLevel)) {
      return res.status(400).json({ error: "Niveau de journal invalide (info, warn ou error)." });
    }
    level = rawLevel;
  }
  let after = null;
  if (req.query.after !== undefined && req.query.after !== "") {
    if (!/^\d+$/.test(String(req.query.after))) {
      return res.status(400).json({ error: "Paramètre after invalide." });
    }
    after = Number(req.query.after);
  }
  let limit = null;
  if (req.query.limit !== undefined && req.query.limit !== "") {
    if (!/^\d+$/.test(String(req.query.limit)) || Number(req.query.limit) < 1) {
      return res.status(400).json({ error: "Paramètre limit invalide." });
    }
    limit = Number(req.query.limit);
  }
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
  const result = queryServerLogs({ after, level, q, limit });
  res.json({ ok: true, ...result, level, q });
});

// ---------- Scan complet du catalogue TikTok (administrateur) ----------

// État du scan continu : en cours ou terminé, passages, pages lues, curseur,
// segments restants, pause éventuelle (10009), dernière erreur et détail par
// média (images nommées vues). Le scan continue même si le Dashboard est
// rechargé ou fermé.
app.get(["/api/catalog/sweep", "/api/tiktok/sweep"], (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le scan du catalogue est réservé à l'administrateur." });
  }
  const sweepState = getCatalogSweepState();
  res.json({
    ok: true,
    ...sweepState,
    pauseReason: sweepState.pauseReason ? "limite temporaire du service" : null,
    lastError: sweepState.lastError ? "Erreur temporaire du service." : null,
  });
});

// Bouton « Scan manuel » : relance un balayage complet de la bibliothèque
// depuis la page 1, sans attendre qu'une requête arrive sur un média.
app.post(["/api/catalog/sweep", "/api/tiktok/sweep"], express.json(), (req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le scan du catalogue est réservé à l'administrateur." });
  }
  if (!config.tiktokConfigured) {
    return res.status(503).json({
      error: "Le service de stockage n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  // Sans option, Scan manuel reprend au curseur enregistré. `{ restart: true }`
  // (bouton « Repartir de zéro ») efface proprement les curseurs et repart
  // de la page 1 sans casser le mécanisme de curseur.
  const restart = req.body?.restart === true || req.body?.restart === "true";
  const state = startCatalogSweep({
    reason: "manual",
    restart,
    getTargets: catalogSweepTargets,
  });
  res.json({ ok: true, ...state });
});

// ---------- Stockage du Dashboard (administrateur) ----------

// Rapport d'occupation du disque : tailles, utilité de chaque élément et
// éléments supprimables sans risque. Les chemins sont relatifs à DATA_DIR.
app.get("/api/storage", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le stockage est réservé à l'administrateur." });
  }
  try {
    res.json(await buildStorageReport());
  } catch (err) {
    console.error("[storage]", err.message);
    res.status(500).json({ error: "Impossible de lire le stockage du serveur." });
  }
});

// Libère l'espace : seuls les éléments supprimables (restes de médias prêts ou
// en échec, orphelins et temporaires anciens) sont retirés. Aucune clé, aucun
// fichier de suivi, aucun média prêt ni conversion en cours n'est touché.
app.post("/api/storage/cleanup", express.json(), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le stockage est réservé à l'administrateur." });
  }
  try {
    res.json(await cleanupStorage());
  } catch (err) {
    console.error("[storage cleanup]", err.message);
    res.status(500).json({ error: "Nettoyage du stockage impossible." });
  }
});

// ---------- Nettoyage des anciens médias (bascule ad-site, admin) ----------

// Inventaire avant confirmation : médias anciens tk-cdn, images de la
// bibliothèque classique et images correspondantes de la Creative Library
// TikTok Ads. `?remote=0` évite l'appel lent à Ads Manager (compteurs locaux).
app.get("/api/legacy-cleanup/inventory", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le nettoyage des anciens médias est réservé à l'administrateur." });
  }
  try {
    const includeCreative = String(req.query.remote || "") !== "0";
    const inventory = await buildLegacyCleanupInventory({ includeCreative });
    res.json(neutralCleanupState(inventory));
  } catch (err) {
    console.error("[legacy-cleanup]", err.message);
    res.status(500).json({ error: "Impossible de préparer l'inventaire du nettoyage." });
  }
});

app.get("/api/legacy-cleanup/state", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le nettoyage des anciens médias est réservé à l'administrateur." });
  }
  res.json({ ok: true, state: neutralCleanupState(getLegacyCleanupState()) });
});

// Démarre le nettoyage après double confirmation : le client doit envoyer le
// mode (full ou library) et le mot exact SUPPRIMER. Une seule exécution à la fois.
app.post("/api/legacy-cleanup/start", express.json({ limit: "16kb" }), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: "Le nettoyage des anciens médias est réservé à l'administrateur." });
  }
  const mode = req.body?.mode;
  const confirmation = typeof req.body?.confirmation === "string" ? req.body.confirmation.trim() : "";
  if (confirmation !== "SUPPRIMER") {
    return res.status(400).json({
      error: "Confirmation incorrecte : tape SUPPRIMER en majuscules pour lancer le nettoyage.",
    });
  }
  try {
    const state = await startLegacyCleanup({
      mode,
      hooks: { rememberDeleted },
    });
    res.status(202).json({ ok: true, state: neutralCleanupState(state) });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      error: visitorErrorMessage(err.message, "Nettoyage impossible pour le moment. Réessaie plus tard."),
    });
  }
});

// ---------- Nettoyage des archives restantes et purge Dropbox (admin) ----------

// Inventaire avant confirmation : archives TikTok / jobs sans lecture locale,
// fiches Médias orphelines, images associées et entrées Dropbox sous /tk-cdn
// rattachées à un média absent du tableau de bord. `?remote=0` évite la liste
// Dropbox, `?fresh=1` force une relecture TikTok.
app.get("/api/archive-cleanup/inventory", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({
      error: "Le nettoyage des archives restantes est réservé à l'administrateur.",
    });
  }
  try {
    const includeRemote = String(req.query.remote || "") !== "0";
    const freshLibrary = String(req.query.fresh || "") === "1";
    const retryFull = String(req.query.retry || "") === "1";
    // ?remote=0 : inventaire local immédiat depuis l'instantané mémoire (ne
    //   dépend jamais de TikTok, donc ne bloque jamais l'interface).
    // ?fresh=1 : démarre la lecture complète de la bibliothèque TikTok en
    //   arrière-plan et répond tout de suite (library.pending=true) ; le
    //   Dashboard interroge à nouveau jusqu'à la fin. Après un échec, la
    //   lecture n'est relancée que si ?retry=1 (bouton « Réessayer »).
    // Sans paramètre : attend la lecture complète (API directe, tests).
    const libraryMode =
      freshLibrary ? "start-full" : includeRemote ? "await-full" : "snapshot";
    const inventory = await buildArchiveCleanupInventory({
      includeRemote,
      libraryMode,
      freshLibrary: false,
      retryFull,
    });
    if (inventory && typeof inventory === "object") {
      inventory.warnings = visitorWarnings(inventory.warnings);
      if (inventory.catalog) {
        inventory.catalog = {
          ...inventory.catalog,
          error: inventory.catalog.error
            ? visitorErrorMessage(inventory.catalog.error, "Le service de stockage est temporairement indisponible.")
            : inventory.catalog.error,
        };
      }
      if (typeof inventory.catalogError === "string") {
        inventory.catalogError = visitorErrorMessage(
          inventory.catalogError,
          "Le service de stockage est temporairement indisponible."
        );
      }
      if (inventory.backup) {
        inventory.backup = {
          ...inventory.backup,
          error: inventory.backup.error
            ? visitorErrorMessage(inventory.backup.error, "Le service de sauvegarde est temporairement indisponible.")
            : inventory.backup.error,
        };
      }
    }
    res.json(inventory);
  } catch (err) {
    console.error("[archive-cleanup]", err.message);
    res.status(500).json({ error: "Impossible de préparer l'inventaire du nettoyage." });
  }
});

app.get("/api/archive-cleanup/state", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({
      error: "Le nettoyage des archives restantes est réservé à l'administrateur.",
    });
  }
  res.json({ ok: true, state: neutralCleanupState(getArchiveCleanupState()) });
});

// Démarre le nettoyage après confirmation exacte SUPPRIMER. Une seule
// exécution à la fois ; le travail continue en arrière-plan.
app.post("/api/archive-cleanup/start", express.json({ limit: "16kb" }), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!isAdminUser(req.user)) {
    return res.status(403).json({
      error: "Le nettoyage des archives restantes est réservé à l'administrateur.",
    });
  }
  const confirmation = typeof req.body?.confirmation === "string" ? req.body.confirmation.trim() : "";
  if (confirmation !== "SUPPRIMER") {
    return res.status(400).json({
      error: "Confirmation incorrecte : tape SUPPRIMER en majuscules pour lancer le nettoyage.",
    });
  }
  // libraryMode "snapshot" = plan B : nettoyage limité aux cibles confirmées
  // par la lecture courte, sans lecture complète TikTok.
  const libraryMode = req.body?.libraryMode === "snapshot" ? "snapshot" : "full";
  try {
    const state = await startArchiveCleanup({ hooks: { rememberDeleted }, libraryMode });
    res.status(202).json({ ok: true, state: neutralCleanupState(state) });
  } catch (err) {
    res.status(err.statusCode || 500).json({
      error: visitorErrorMessage(err.message, "Nettoyage impossible pour le moment. Réessaie plus tard."),
    });
  }
});

// Récupère depuis Dropbox la sauvegarde d'état complète (comptes, dossiers,
// fiches, corbeille, couvertures, jobs) et les archives de /tk-cdn absentes
// localement. Réservé à l'administrateur : une seule restauration replace
// l'état de tous les comptes.
let dropboxRestorePromise = null;

function restoreError(message, statusCode = 502) {
  const error = new Error(message);
  error.userMessage = message;
  error.statusCode = statusCode;
  return error;
}

function findLibraryImage(cover, library) {
  if (!cover || !Array.isArray(library)) return null;
  return (
    library.find((image) => {
      if (cover.imageName && image.name === cover.imageName) return true;
      if (cover.webUri && image.webUri && image.webUri === cover.webUri) return true;
      if (cover.fileId && image.fileId && String(cover.fileId) === String(image.fileId)) return true;
      return false;
    }) || null
  );
}

async function restoreJobSnapshots(jobsMap) {
  const restored = [];
  const warnings = [];
  for (const [jobId, snapshot] of jobsMap) {
    if (getJob(jobId)) continue;
    const jobDir = path.join(config.outputsDir, jobId);
    if (fs.existsSync(path.join(jobDir, "job.json"))) continue;
    const job = { ...snapshot, id: jobId };
    if (!job.owner) job.owner = config.admin.user || null;
    if (!["done", "error", "recovered", "cancelled"].includes(job.status)) {
      job.status = "error";
      job.stage = "error";
      job.error = job.error || "Traitement interrompu avant la sauvegarde en ligne.";
      job.finishedAt = job.finishedAt || Date.now();
    }
    if (
      job.status === "done" &&
      (!fs.existsSync(path.join(jobDir, "master.m3u8")) ||
        !fs.existsSync(path.join(jobDir, "enc.key")))
    ) {
      job.status = "error";
      job.stage = "error";
      job.playerUrl = null;
      job.error =
        "Fichiers de lecture absents de la sauvegarde : les données du contenu sont restaurées, mais la vidéo n'est pas lisible.";
      warnings.push(
        `Contenu « ${job.name || `Vidéo ${jobId.slice(0, 8)}`} » : fichiers de lecture absents de la sauvegarde, fiche restaurée en échec sans vidéo lisible.`
      );
    }
    try {
      await fsp.mkdir(jobDir, { recursive: true });
      await fsp.writeFile(path.join(jobDir, "job.json"), JSON.stringify(job, null, 2), "utf8");
      removeJob(jobId);
      restored.push({ id: jobId, name: job.name || null, status: job.status });
    } catch (err) {
      warnings.push(
        `Contenu « ${job.name || `Vidéo ${jobId.slice(0, 8)}`} » : données de job non restaurées (${err.message}).`
      );
    }
  }
  return { restored, warnings };
}

async function restoreCoversFromState(parsedState, library, warnings) {
  const store = exportMediaStore();
  let restored = 0;
  let reuploaded = 0;
  const missing = [];
  for (const space of Object.values(store.users || {})) {
    if (!space || typeof space !== "object") continue;
    for (const [contentId, entry] of Object.entries(space.items || {})) {
      if (!entry?.cover || typeof entry.cover !== "object") continue;
      const cover = entry.cover;
      const label = entry.title || getJob(contentId)?.name || `Vidéo ${contentId.slice(0, 8)}`;
      const image = findLibraryImage(cover, library);
      if (image) {
        entry.cover = {
          ...cover,
          imageName: image.name || cover.imageName || null,
          webUri: image.webUri || cover.webUri || null,
          fileId: image.fileId || cover.fileId || null,
          source: cover.source || "upload",
        };
        if (!entry.cover.imageName) delete entry.cover.imageName;
        if (!entry.cover.webUri) delete entry.cover.webUri;
        if (!entry.cover.fileId) delete entry.cover.fileId;
        delete entry.cover.filename;
        delete entry.cover.missing;
        restored++;
        continue;
      }

      const backupBytes = parsedState.covers.get(contentId);
      if (backupBytes) {
        try {
          const pngBuffer = await prepareCoverPng(backupBytes);
          const meta = await uploadCoverToTikTok(contentId, pngBuffer, cover.source || "upload");
          entry.cover = {
            ...meta,
            updatedAt: Number.isFinite(cover.updatedAt) ? cover.updatedAt : Date.now(),
          };
          restored++;
          reuploaded++;
          warnings.push(
            `Couverture de « ${label} » introuvable : réenvoyée depuis la sauvegarde en ligne.`
          );
          continue;
        } catch (err) {
          entry.cover = { ...cover, missing: true };
          delete entry.cover.filename;
          missing.push({
            contentId,
            name: label,
            error: visitorErrorMessage(err.message, "Image non récupérée pour le moment."),
          });
          warnings.push(
            `Couverture de « ${label} » introuvable et réenvoi impossible. Le reste du média est restauré.`
          );
          continue;
        }
      }

      entry.cover = { ...cover, missing: true };
      delete entry.cover.filename;
      missing.push({ contentId, name: label, error: "Image absente de l'hébergement" });
      warnings.push(
        `Couverture de « ${label} » introuvable : couverture signalée indisponible, le reste du média est restauré.`
      );
    }
  }
  if (Object.keys(store.users || {}).length > 0) {
    importMediaStore(store);
  }
  return { restored, reuploaded, missing };
}

async function recoverFromDropbox(owner) {
  let listing;
  try {
    listing = await listRemoteArchives();
  } catch (err) {
    throw restoreError(
      err?.userMessage || err?.message || "Impossible de lister les archives Dropbox.",
      Number.isFinite(err?.statusCode) ? err.statusCode : 502
    );
  }

  let parsedState = null;
  try {
    const stateBuffer = await downloadRemoteState();
    if (stateBuffer) {
      try {
        parsedState = parseStateArchive(stateBuffer);
      } catch (err) {
        throw restoreError(
          `Sauvegarde d'état Dropbox invalide : ${err.userMessage || err.message}`,
          Number.isFinite(err?.statusCode) ? err.statusCode : 400
        );
      }
    }
  } catch (err) {
    if (err?.userMessage) throw err;
    throw restoreError(
      err?.userMessage || err?.message || "Impossible de télécharger la sauvegarde d'état Dropbox.",
      Number.isFinite(err?.statusCode) ? err.statusCode : 502
    );
  }

  const files = Array.isArray(listing.files) ? listing.files : [];
  const recovered = [];
  const skipped = [];
  const failed = [];
  const warnings = [];

  // La bibliothèque TikTok est un enrichissement optionnel : une erreur de
  // cookie, un mauvais compte ou une image disparue ne doit jamais bloquer la
  // restauration de l'état ni des archives.
  let library = [];
  let libraryError = null;
  try {
    library = await listLibrary();
  } catch (err) {
    libraryError = err?.userMessage || err?.message || "erreur TikTok";
    warnings.push(
      `Bibliothèque TikTok indisponible (${libraryError}). La restauration continue avec les références propres aux archives et à la sauvegarde d'état ; vérifie TIKTOK_ORG_ID et TIKTOK_COOKIE, puis recharge la lecture ou relance la restauration si nécessaire.`
    );
  }
  const byName = new Map(library.map((image) => [image.name, image]));
  const byFileId = new Map(library.map((image) => [String(image.fileId), image]));
  const byWebUri = new Map(
    library.filter((image) => image.webUri).map((image) => [String(image.webUri), image])
  );

  if (parsedState) {
    const archivedOrg =
      typeof parsedState.manifest?.tiktokOrgId === "string"
        ? parsedState.manifest.tiktokOrgId.trim()
        : "";
    if (archivedOrg && config.tiktok.orgId && archivedOrg !== config.tiktok.orgId) {
      warnings.push(
        "La sauvegarde d'état a été créée avec un autre compte TikTok (TIKTOK_ORG_ID différent de celui configuré sur ce serveur). Vérifie TIKTOK_ORG_ID et TIKTOK_COOKIE si des images manquent ; l'état et les contenus sont restaurés depuis Dropbox."
      );
    }
    if (!libraryError) {
      // Recherche ciblée des couvertures au-delà des 1000 images récentes.
      const coverNames = [];
      const coverFileIds = [];
      const coverWebUris = [];
      for (const space of Object.values(parsedState.media?.users || {})) {
        if (!space || typeof space !== "object") continue;
        for (const entry of Object.values(space.items || {})) {
          const cover = entry?.cover;
          if (!cover || typeof cover !== "object") continue;
          if (typeof cover.imageName === "string" && cover.imageName && !coverNames.includes(cover.imageName)) {
            coverNames.push(cover.imageName);
          }
          if (cover.fileId != null && String(cover.fileId) && !coverFileIds.includes(String(cover.fileId))) {
            coverFileIds.push(String(cover.fileId));
          }
          if (typeof cover.webUri === "string" && cover.webUri && !coverWebUris.includes(cover.webUri)) {
            coverWebUris.push(cover.webUri);
          }
        }
      }
      if (coverNames.length > 0 || coverFileIds.length > 0 || coverWebUris.length > 0) {
        try {
          const extra = await lookupLibraryImages({
            names: coverNames,
            fileIds: coverFileIds,
            webUris: coverWebUris,
            seed: library,
          });
          const knownFileIds = new Set(library.map((image) => String(image.fileId)));
          for (const image of extra.images) {
            const key = String(image.fileId);
            if (!knownFileIds.has(key)) {
              knownFileIds.add(key);
              library.push(image);
            }
          }
          for (const [key, value] of extra.byName) if (!byName.has(key)) byName.set(key, value);
          for (const [key, value] of extra.byFileId) if (!byFileId.has(key)) byFileId.set(key, value);
          for (const [key, value] of extra.byWebUri) if (!byWebUri.has(key)) byWebUri.set(key, value);
        } catch (err) {
          console.warn("[dropbox restore] recherche des couvertures :", err.message);
        }
      }
    }
  }

  let usersRestored = 0;
  let workersRestored = 0;
  let mediaCounts = null;
  if (parsedState) {
    // Valide les comptes, le rangement et la configuration des workers avant
    // toute écriture : une sauvegarde invalide ne doit jamais laisser le
    // serveur à moitié restauré.
    let preparedUsers;
    let preparedMedia;
    let preparedWorkers = null;
    try {
      preparedUsers = prepareUsersSnapshot(parsedState.users);
    } catch (err) {
      throw restoreError(`Comptes non restaurés : ${err.message}`, 400);
    }
    try {
      preparedMedia = prepareMediaStore(parsedState.media, exportMediaStore());
    } catch (err) {
      throw restoreError(`Rangement des médias non restauré : ${err.message}`, 400);
    }
    if (parsedState.workers) {
      try {
        preparedWorkers = prepareWorkerStoreSnapshot(parsedState.workers);
      } catch (err) {
        throw restoreError(`Configuration des workers non restaurée : ${err.message}`, 400);
      }
    } else {
      warnings.push(
        "Configuration des workers absente de la sauvegarde d'état (ancienne sauvegarde) : les jetons dédiés ne sont pas restaurés."
      );
    }
    usersRestored = applyUsersSnapshot(preparedUsers).users;
    mediaCounts = applyMediaStore(preparedMedia);
    if (preparedWorkers) {
      try {
        workersRestored = (await restoreWorkerStore(preparedWorkers)).workers;
      } catch (err) {
        warnings.push(`Configuration des workers non enregistrée (${err.message}).`);
      }
    }
  } else if (files.length > 0) {
    warnings.push(
      "Sauvegarde d'état complète absente de Dropbox : seuls les contenus ont été restaurés (comptes, dossiers et fiches non restaurés)."
    );
  }

  const pendingDownloads = [];
  for (const file of files) {
    const id = file.contentId;
    if (id && (getJob(id) || fs.existsSync(path.join(config.outputsDir, id)))) {
      skipped.push({ id, file: file.name, reason: "déjà présent localement" });
      continue;
    }
    if (Number.isFinite(file.size) && file.size > MAX_ARCHIVE_BYTES) {
      failed.push({
        id,
        file: file.name,
        error: "Archive trop volumineuse (10 Mo maximum) : non récupérée.",
      });
      continue;
    }
    pendingDownloads.push(file);
  }

  // Téléchargements Dropbox par lots (3 archives en parallèle), puis import
  // dans l'ordre des fichiers pour garder un résultat déterministe.
  const downloadedArchives = new Map();
  let downloadCursor = 0;
  const downloadWorker = async () => {
    for (;;) {
      const index = downloadCursor++;
      if (index >= pendingDownloads.length) return;
      const file = pendingDownloads[index];
      try {
        downloadedArchives.set(file, await downloadRemoteArchive(file.path));
      } catch (err) {
        console.warn("[dropbox restore archive]", err.userMessage || err.message);
        downloadedArchives.set(file, { error: "Archive non récupérée pour le moment." });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(3, pendingDownloads.length) }, downloadWorker)
  );

  for (const file of pendingDownloads) {
    const id = file.contentId;
    const downloaded = downloadedArchives.get(file);
    if (downloaded && !Buffer.isBuffer(downloaded) && downloaded.error) {
      failed.push({ id, file: file.name, error: downloaded.error });
      continue;
    }
    const buffer = downloaded;

    try {
      const result = await importBackupArchive(
        buffer,
        { byName, byFileId, byWebUri, images: library, available: !libraryError, error: libraryError },
        owner,
        { allowOtherOwners: true }
      );
      for (const item of result.imported) {
        const job = getJob(item.id);
        if (job) {
          const savedDropbox = parsedState?.jobs?.get(item.id)?.dropbox;
          const archived = savedDropbox && typeof savedDropbox === "object" ? savedDropbox : job.dropbox;
          const uploadedAt = Number.isFinite(archived?.uploadedAt)
            ? archived.uploadedAt
            : file.uploadedAt || Date.now();
          const pathValue =
            typeof archived?.path === "string" && archived.path ? archived.path : file.path;
          const filenameValue =
            typeof archived?.filename === "string" && archived.filename
              ? archived.filename
              : file.name;
          const sizeValue = Number.isFinite(archived?.size)
            ? archived.size
            : Number.isFinite(file.size)
              ? file.size
              : buffer.length;
          updateJob(item.id, {
            dropbox: {
              status: "sent",
              automatic: archived?.automatic !== undefined ? Boolean(archived.automatic) : true,
              restored: true,
              path: pathValue,
              filename: filenameValue,
              size: sizeValue,
              uploadedAt,
              error: null,
              signature: backupSignature(job),
            },
          });
          await saveJob(getJob(item.id) || job).catch(() => {});
          ensureMediaEntryForRestoredJob(getJob(item.id) || job);
        }
        forgetDeletedPrefix(`${item.id}-seg_`);
        recovered.push({
          id: item.id,
          name: item.name,
          file: file.name,
          segmentsTotal: item.segmentsTotal,
          missingSegments: item.missingSegments,
          segmentsWithUri: item.segmentsWithUri,
          segmentsWithoutUri: item.segmentsWithoutUri,
          libraryFound: item.libraryFound,
          libraryMatched: item.libraryMatched,
          matchedWithoutUri: item.matchedWithoutUri,
          localSegments: item.localSegments,
        });
      }
      for (const warning of result.warnings || []) warnings.push(warning);
      for (const failure of result.failed || []) {
        failed.push({
          id: failure.id || id,
          file: file.name,
          error: visitorErrorMessage(failure.error, "Récupération impossible pour ce média."),
        });
      }
    } catch (err) {
      console.error("[dropbox restore import]", err.userMessage || err.message);
      failed.push({ id, file: file.name, error: "Récupération impossible pour ce média." });
    }
  }

  let jobsRestored = 0;
  let coversRestored = 0;
  let coversReuploaded = 0;
  let coversMissing = [];
  if (parsedState) {
    const jobResult = await restoreJobSnapshots(parsedState.jobs);
    jobsRestored = jobResult.restored.length;
    warnings.push(...jobResult.warnings);
    const coverResult = await restoreCoversFromState(parsedState, library, warnings);
    coversRestored = coverResult.restored;
    coversReuploaded = coverResult.reuploaded;
    coversMissing = coverResult.missing;
  }
  // Le jeton public de chaque média restauré est aussi rangé avec le contenu.
  syncPublicTokenFiles();
  // Filet de sécurité : une archive restaurée ou déjà présente sans fiche
  // média obtient sa fiche (les fiches existantes ne sont jamais modifiées).
  // Cas d'une sauvegarde d'état antérieure à la création des fiches.
  for (const item of [...recovered, ...skipped]) {
    if (!item?.id) continue;
    const job = getJob(item.id);
    if (job) ensureMediaEntryForRestoredJob(job);
  }
  syncPublicTokenFiles();
  // Les fiches créées pour les archives restaurées comptent dans le résumé :
  // on relit l'état réel de media.json après leur création.
  const finalMedia = mediaStoreSummary();

  if (recovered.length > 0 || parsedState) {
    invalidateLibraryCache();
    void refreshLibraryInBackground();
  }
  return {
    recovered,
    skipped,
    failed,
    warnings,
    total: files.length,
    folderMissing: Boolean(listing.folderMissing),
    stateRestored: parsedState
              ? {
          users: usersRestored,
          folders: finalMedia.folders,
          items: finalMedia.items,
          trashed: finalMedia.trashed,
          covers: coversRestored,
          coversReuploaded,
          coversMissing,
          jobs: jobsRestored,
          workers: workersRestored,
        }
      : null,
  };
}

// Liste les archives Dropbox (/tk-cdn), restaure d'abord l'état complet
// (comptes, dossiers, fiches, corbeille, couvertures) puis les contenus.
app.post(["/api/contents/backup/restore", "/api/contents/dropbox/restore"], async (req, res) => {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({
      error: "La récupération est réservée à l'administrateur.",
    });
  }
  if (!config.dropboxConfigured) {
    return res.status(503).json({
      error: "Le service de sauvegarde n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  if (!config.tiktokConfigured) {
    return res.status(503).json({
      error: "Le service de stockage n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  if (dropboxRestorePromise) {
    return res.status(409).json({
      error: "Une récupération est déjà en cours. Patiente quelques secondes.",
    });
  }

  dropboxRestorePromise = recoverFromDropbox(req.user.username);
  try {
    const result = await dropboxRestorePromise;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      ...result,
      warnings: visitorWarnings(result.warnings),
      failed: (Array.isArray(result.failed) ? result.failed : []).map((entry) =>
        entry && typeof entry === "object"
          ? { ...entry, error: visitorErrorMessage(entry.error, "Récupération impossible pour ce média.") }
          : entry
      ),
      coversMissing: (Array.isArray(result.coversMissing) ? result.coversMissing : []).map((entry) =>
        entry && typeof entry === "object"
          ? { ...entry, error: visitorErrorMessage(entry.error, "Couverture non récupérée pour le moment.") }
          : entry
      ),
    });
  } catch (err) {
    console.error("[dropbox restore]", err.userMessage || err.message);
    res.status(Number.isFinite(err?.statusCode) ? err.statusCode : 502).json({
      error: visitorErrorMessage(
        err.userMessage || err.message,
        "Impossible de récupérer la sauvegarde pour le moment. Réessaie plus tard."
      ),
    });
  } finally {
    dropboxRestorePromise = null;
  }
});

// Sauvegarde manuelle de l'état complet sur Dropbox (admin uniquement).
app.post(["/api/backup/save", "/api/dropbox/backup"], async (req, res) => {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({
      error: "La sauvegarde complète est réservée à l'administrateur.",
    });
  }
  if (!config.dropboxConfigured) {
    return res.status(503).json({
      error: "Le service de sauvegarde n'est pas disponible pour le moment. Réessaie plus tard.",
    });
  }
  try {
    const state = await sendStateToDropbox({ automatic: false, force: true });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, state });
  } catch (err) {
    console.error("[dropbox state backup]", err.userMessage || err.message);
    res.status(Number.isFinite(err?.statusCode) ? err.statusCode : 502).json({
      error: visitorErrorMessage(
        err.userMessage || err.message,
        "Impossible d'enregistrer la sauvegarde pour le moment. Réessaie plus tard."
      ),
    });
  }
});

// Envoie l'archive d'un contenu prêt sur Dropbox (bouton « Envoyer sur Dropbox »).
// Met aussi à jour la sauvegarde d'état complète (comptes, dossiers, médias).
app.post(["/api/contents/:id/backup", "/api/contents/:id/dropbox"], async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }
  const job = getJob(id);
  if (!job || !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable sur ce serveur." });
  }
  try {
    const dropbox = await sendContentToDropbox(id, { automatic: false });
    // La sauvegarde d'état complète (comptes, jobs, couvertures TikTok) peut
    // être lourde : elle part en arrière-plan, sans retenir la réponse. Les
    // changements rapprochés sont regroupés et un état identique n'est pas
    // renvoyé (signature). Aucun avertissement global n'est exposé au client.
    scheduleStateBackup("archive de contenu envoyée", { delayMs: 0 });
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, backup: dropbox, state: null, stateWarning: null, stateScheduled: true });
  } catch (err) {
    console.error(`[dropbox ${id}]`, err.userMessage || err.message);
    const safeDropbox =
      err.dropbox && typeof err.dropbox === "object"
        ? {
            ...err.dropbox,
            error: visitorErrorMessage(
              err.dropbox.error,
              "Le service de sauvegarde est indisponible pour le moment."
            ),
          }
        : null;
    res
      .status(Number.isFinite(err?.statusCode) ? err.statusCode : 502)
      .json({
        error: visitorErrorMessage(
          err.userMessage || err.message,
          "Impossible d'enregistrer la sauvegarde pour le moment. Réessaie plus tard."
        ),
        backup: safeDropbox,
      });
  }
});

// Export d'une ou plusieurs archives de sauvegarde (ZIP).
app.post("/api/contents/archive", express.json(), async (req, res) => {
  const ids = req.body?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > 50 ||
    ids.some((id) => !UUID_RE.test(String(id)))
  ) {
    return res.status(400).json({ error: "Sélection de contenus invalide." });
  }
  for (const id of ids) {
    const job = getJob(String(id).toLowerCase());
    if (!job || !ownsJob(job, req.user)) {
      return res.status(404).json({ error: "Contenu introuvable." });
    }
  }
  try {
    const { buffer, filename } = await buildBackupArchive(ids.map(String));
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", String(buffer.length));
    res.setHeader("Cache-Control", "no-store");
    res.send(buffer);
  } catch (err) {
    console.error("[archive]", err.message);
    res.status(err.statusCode || 500).json({
      error: visitorErrorMessage(err.userMessage || err.message, "Impossible de préparer l'archive pour le moment. Réessaie plus tard."),
    });
  }
});

// Import d'une archive sur le serveur : recrée outputs/<id>/ et rattache les
// segments à la bibliothèque TikTok actuelle (recherche par nom et file_id).
app.post("/api/contents/import", requireTiktok, (req, res) => {
  archiveUpload.single("archive")(req, res, async (uploadErr) => {
    if (uploadErr) {
      const message =
        uploadErr.code === "LIMIT_FILE_SIZE"
          ? "Archive trop volumineuse (10 Mo maximum)."
          : `Envoi de l'archive impossible : ${uploadErr.message}`;
      return res.status(400).json({ error: message });
    }
    const file = req.file;
    if (!file?.buffer?.length) {
      return res.status(400).json({ error: "Aucune archive reçue (champ « archive »)." });
    }
    try {
      const result = await importBackupArchive(file.buffer, null, req.user.username, {
        allowOtherOwners: isAdminUser(req.user),
      });
      for (const item of result.imported) {
        forgetDeletedPrefix(`${item.id}-seg_`);
        const job = getJob(item.id);
        if (job) ensureMediaEntryForRestoredJob(job);
      }
      if (result.imported.length > 0) {
        invalidateLibraryCache();
        void refreshLibraryInBackground();
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        ...result,
        warnings: visitorWarnings(result.warnings),
        failed: (Array.isArray(result.failed) ? result.failed : []).map((entry) =>
          entry && typeof entry === "object"
            ? { ...entry, error: visitorErrorMessage(entry.error, "Import impossible pour ce média.") }
            : entry
        ),
      });
    } catch (err) {
      console.error("[import]", err.message);
      res.status(err.statusCode || 500).json({
        error: visitorErrorMessage(
          err.userMessage || err.message,
          "Impossible d'importer cette archive pour le moment. Réessaie plus tard."
        ),
        failed: (Array.isArray(err.failed) ? err.failed : []).map((entry) =>
          entry && typeof entry === "object"
            ? { ...entry, error: visitorErrorMessage(entry.error, "Import impossible pour ce média.") }
            : entry
        ),
      });
    }
  });
});

// Annule une conversion en cours : le job devient terminal « cancelled » (jamais
// repris), le bail est libéré, le worker est arrêté à son prochain contact
// (410), les fichiers partiels locaux et les segments déjà envoyés sont
// supprimés, et le média est retiré des listes Médias / Contenus.
app.post("/api/contents/:id/cancel", requireTiktok, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user) {
    return res.status(401).json({ error: "Connexion requise." });
  }
  const id = String(req.params.id || "").toLowerCase();
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }
  const job = getJob(id);
  if (!job || (!ownsJob(job, req.user) && !isAdminUser(req.user))) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  if (!ACTIVE_STATUSES.has(job.status)) {
    return res.status(409).json({ error: "Cette conversion n'est pas en cours." });
  }
  try {
    const result = await cancelWorkerJob(job, { reason: "Conversion annulée." });
    // Supprime tous les fichiers partiels locaux du job, sauf le fichier de
    // suivi job.json (trace terminale « cancelled »).
    const jobDir = path.join(config.outputsDir, id);
    let entries = [];
    try {
      entries = await fsp.readdir(jobDir);
    } catch {
      entries = [];
    }
    await Promise.all(
      entries
        .filter((name) => name !== "job.json")
        .map((name) =>
          fsp.rm(path.join(jobDir, name), { recursive: true, force: true }).catch(() => {})
        )
    );
    removeMediaItemEverywhere(id);
    rememberDeleted({ prefix: `${id}-seg_` });
    invalidateLibraryCache();
    if (config.tiktokConfigured) void refreshLibraryInBackground();
    res.json({
      ok: true,
      id,
      status: "cancelled",
      message: "Conversion annulée.",
      deletedRemote: result?.deletedRemote || 0,
    });
  } catch (err) {
    console.error(`[contents cancel ${id}]`, err.message);
    res.status(500).json({
      error: "Annulation impossible pour le moment. Réessaie plus tard.",
    });
  }
});

app.delete("/api/contents/:id", requireTiktok, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }

  const job = getJob(id);
  if (job && !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  if (!job && !isAdminUser(req.user)) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }
  if (job && !["done", "error", "recovered", "cancelled"].includes(job.status)) {
    return res.status(409).json({
      error: "Conversion en cours : attendez la fin avant de supprimer ce contenu.",
    });
  }

  let library;
  try {
    // Cache court (15 s) invalidé à chaque envoi/suppression : évite de relire
    // toutes les pages TikTok avant chaque suppression.
    library = await listLibraryCached();
  } catch (err) {
    console.error("[contents]", err);
    return res.status(502).json({
      error: "Le service de stockage est temporairement indisponible.",
    });
  }

  // Images rattachées à CE contenu uniquement : seules les images dont le nom
  // porte le préfixe <id>-seg_ sont supprimées. Un file_id arbitraire présent
  // dans job.segments ne suffit jamais (archive falsifiée, import, etc.).
  const owned = new Set();
  const prefix = `${id}-seg_`;
  for (const image of library) {
    if (String(image.name || "").startsWith(prefix)) owned.add(String(image.fileId));
  }

  if (!job && owned.size === 0) {
    return res.status(404).json({ error: "Contenu introuvable." });
  }

  let results = [];
  if (owned.size > 0) {
    try {
      results = await deleteImages([...owned]);
    } catch (err) {
      console.error("[contents]", err);
      return res.status(502).json({ error: "Impossible de supprimer ce média pour le moment. Réessaie plus tard." });
    }
    const failed = results.filter((result) => !result.ok);
    if (failed.length > 0) {
      return res.status(502).json({
        error: "La suppression de ce média n'a pas pu être terminée. Réessaie plus tard.",
        results: (Array.isArray(results) ? results : []).map((entry) =>
          entry && typeof entry === "object"
            ? {
                ...entry,
                error:
                  typeof entry.error === "string"
                    ? visitorErrorMessage(entry.error, "Suppression impossible pour ce média.")
                    : entry.error,
              }
            : entry
        ),
      });
    }
  }

  try {
    if (job) {
      removeJob(id);
      removeMediaItemEverywhere(id);
      await fsp.rm(path.join(config.outputsDir, id), { recursive: true, force: true });
    }
    const deletedIds = results.filter((result) => result.ok).map((result) => result.fileId);
    rememberDeleted({ fileIds: deletedIds, prefix: `${id}-seg_` });
    if (deletedIds.length > 0) {
      // La bibliothèque en cache est relue en arrière-plan ; les images
      // supprimées restent masquées immédiatement par isRecentlyDeleted.
      void refreshLibraryInBackground();
    }
    res.json({ ok: true, id, deletedImages: results.length });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: "Impossible de supprimer ce média pour le moment. Réessaie plus tard." });
  }
});

// File d'envoi multi-fichiers du Dashboard : enregistre de petits jobs en
// attente (nom, taille, lien public, place dans la file) sans stocker aucune
// vidéo sur le serveur. Le navigateur envoie ensuite chaque fichier l'un après
// l'autre en flux ; le worker le traite sans que le disque de Wispbyte grossisse.
app.post(
  "/api/upload-queue",
  requireTiktok,
  express.json({ limit: "64kb" }),
  async (req, res) => {
    const rawFiles = Array.isArray(req.body?.files) ? req.body.files : [];
    if (rawFiles.length === 0 || rawFiles.length > 50) {
      return res.status(400).json({ error: "Sélectionne entre 1 et 50 vidéos à mettre en file." });
    }
    if (isDistributedMode() && !canAcceptDistributedUpload()) {
      return res.status(503).json({
        error:
          "Aucun worker n'est joignable pour recevoir les vidéos. Vérifie qu'un worker est en ligne (ou active le worker local), puis réessaie.",
      });
    }
    const files = [];
    for (const raw of rawFiles) {
      const name =
        typeof raw?.name === "string" && raw.name.trim()
          ? path.basename(raw.name.trim()).slice(0, 200)
          : "";
      const size = Number(raw?.size);
      if (!name) {
        return res.status(400).json({ error: "Nom de fichier manquant dans la file." });
      }
      if (!Number.isFinite(size) || size <= 0 || size > 8 * 1024 * 1024 * 1024) {
        return res.status(400).json({ error: `Taille invalide pour « ${name} » (8 Go maximum).` });
      }
      files.push({ name, size: Math.round(size) });
    }
    const requested = Math.round(Number(req.body?.seg) || 6);
    const seg = Math.max(2, Math.min(10, requested));
    try {
      const jobs = await enqueuePendingUploads(files, seg, {
        owner: req.user?.username || null,
      });
      res.status(202).json({
        ok: true,
        jobs: jobs.map((job) => ({
          jobId: job.id,
          name: job.name,
          size: job.size,
          ...publicUrlsForJob(job),
        })),
      });
    } catch (err) {
      const status = Number.isFinite(err?.statusCode)
        ? err.statusCode
        : err?.code === "ENOSPC"
          ? 507
          : 500;
      console.warn(`[file] mise en attente impossible : ${err?.userMessage || err?.message || "erreur inconnue"}`);
      res.status(status).json({
        error: visitorErrorMessage(
          err?.userMessage || err?.message,
          "Impossible de mettre cette vidéo en file pour le moment. Réessaie plus tard."
        ),
      });
    }
  }
);

// Le navigateur signale que la file est toujours ouverte (onglet actif) :
// un job en attente sans heartbeat depuis 5 minutes est déclaré abandonné.
app.post(
  "/api/upload-queue/heartbeat",
  express.json({ limit: "16kb" }),
  (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 100) : [];
    const now = Date.now();
    let touched = 0;
    for (const rawId of ids) {
      if (typeof rawId !== "string" || !UUID_RE.test(rawId)) continue;
      const job = getJob(rawId);
      if (!job || !ownsJob(job, req.user)) continue;
      if (job.sourceMode !== "pending-upload" || job.status !== "queued") continue;
      updateJob(job.id, { pendingUploadSeen: now });
      touched++;
    }
    res.json({ ok: true, touched });
  }
);

// Annule un fichier de la file qui n'a pas pu être envoyé : il reste visible
// dans Contenus avec la raison, au lieu de bloquer la place suivante.
app.post(
  "/api/upload-queue/:id/cancel",
  express.json({ limit: "16kb" }),
  async (req, res) => {
    const id = String(req.params.id || "").toLowerCase();
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Identifiant invalide." });
    const job = getJob(id);
    if (!job || !ownsJob(job, req.user)) {
      return res.status(404).json({ error: "Traitement introuvable." });
    }
    if (job.sourceMode === "pending-upload" && job.status === "queued") {
      const reason =
        typeof req.body?.error === "string" && req.body.error.trim()
          ? req.body.error.trim().slice(0, 300)
          : "Vidéo retirée de la file avant son envoi.";
      updateJob(id, {
        status: "error",
        stage: "error",
        error: reason,
        finishedAt: Date.now(),
        pendingUploadSeen: null,
      });
      await saveJob(getJob(id) || job).catch(() => {});
    }
    res.json({ ok: true });
  }
);

app.post("/upload", requireTiktok, upload.single("video"), async (req, res) => {
  if (!req.file?.jobId) {
    return res.status(400).json({ error: "Aucune vidéo reçue (champ « video »)." });
  }
  const job = getJob(req.file.jobId);
  res.status(202).json({ jobId: req.file.jobId, ...publicUrlsForJob(job) });
});

// Ajout d'un média par lien : le serveur télécharge le lien (avec Referer et
// Origin optionnels), puis le flux suit le pipeline habituel.
app.post(
  "/upload-url",
  requireTiktok,
  express.json({ limit: "32kb" }),
  async (req, res) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url : "";
    const requested = Math.round(Number(req.body?.seg ?? req.query.seg) || 6);
    const seg = Math.max(2, Math.min(10, requested));
    const requestedId =
      typeof req.body?.id === "string"
        ? req.body.id
        : typeof req.query.id === "string"
          ? req.query.id
          : null;
    const logUrl = remoteUrlForLog(rawUrl);
    console.log(`[lien] ouverture du lien : ${logUrl}`);
    if (isDistributedMode()) {
      // Mode distribué : le serveur vérifie seulement le lien (en-têtes, type,
      // taille annoncée) puis transmet l'URL au worker. Aucun téléchargement du
      // média sur le disque du serveur, même pour une vidéo de plusieurs Go.
      let probe;
      try {
        probe = await probeRemoteMedia(rawUrl, {
          referer: req.body?.referer,
          origin: req.body?.origin,
          idleTimeoutMs: config.remote.idleTimeoutMs,
          totalTimeoutMs: config.remote.totalTimeoutMs,
          allowPrivateHosts: config.remote.allowPrivateHosts,
        });
      } catch (err) {
        console.warn(
          `[lien] téléchargement impossible (${logUrl}) : ${err?.userMessage || err?.message || "erreur inconnue"}`
        );
        if (err instanceof RemoteMediaError) {
          return res.status(err.statusCode).json({
            error: visitorErrorMessage(err.message, "Impossible de lire ce lien pour le moment. Vérifie le lien puis réessaie."),
          });
        }
        throw err;
      }
      const sourceLog = remoteUrlForLog(probe.finalUrl);
      const meta = {
        name: probe.name,
        size: probe.size,
        owner: req.user?.username || null,
        remote: true,
        remoteSource: {
          url: probe.finalUrl,
          kind: probe.kind,
          size: probe.size,
          referer: probe.referer,
          origin: probe.origin,
        },
      };
      try {
        const { job } = await enqueueRemoteJob(seg, meta, requestedId);
        console.log(
          `[job ${job.id}] lien mis en file pour un worker : ${sourceLog} (${probe.kind === "hls" ? "playlist HLS, taille inconnue" : probe.size ? formatRemoteBytes(probe.size) : "taille inconnue"}) — aucun téléchargement sur le serveur`
        );
        res.status(202).json({ jobId: job.id, ...publicUrlsForJob(job) });
      } catch (err) {
        const status = Number.isFinite(err?.statusCode)
          ? err.statusCode
          : err?.code === "ENOSPC"
            ? 507
            : 502;
        console.warn(
          `[lien] mise en file impossible (${sourceLog}) : ${err?.userMessage || err?.message || "erreur inconnue"}`
        );
        res.status(status).json({
          error: visitorErrorMessage(
            err?.userMessage || err?.message,
            "Impossible de mettre ce lien en file pour le moment. Réessaie plus tard."
          ),
        });
      }
      return;
    }
    let remote;
    try {
      remote = await openRemoteMedia(rawUrl, {
        referer: req.body?.referer,
        origin: req.body?.origin,
        idleTimeoutMs: config.remote.idleTimeoutMs,
        totalTimeoutMs: config.remote.totalTimeoutMs,
        allowPrivateHosts: config.remote.allowPrivateHosts,
      });
    } catch (err) {
      console.warn(
        `[lien] téléchargement impossible (${logUrl}) : ${err?.userMessage || err?.message || "erreur inconnue"}`
      );
      if (err instanceof RemoteMediaError) {
        return res.status(err.statusCode).json({
          error: visitorErrorMessage(err.message, "Impossible de lire ce lien pour le moment. Vérifie le lien puis réessaie."),
        });
      }
      throw err;
    }
    const sourceUrl = remoteUrlForLog(remote.finalUrl);
    const meta = {
      name: remote.name,
      size: remote.size,
      owner: req.user?.username || null,
      remote: true,
      sourceUrl,
      sourceKind: remote.kind,
    };
    try {
      const startPipeline = isDistributedMode()
        ? enqueueJobFromStream
        : startJobFromStream;
      const startedAt = Date.now();
      const { job, uploadDone } = await startPipeline(
        remote.stream,
        seg,
        meta,
        requestedId
      );
      console.log(
        `[job ${job.id}] téléchargement du lien démarré : ${sourceUrl} (${remote.kind === "hls" ? "playlist HLS, taille inconnue" : remote.size ? formatRemoteBytes(remote.size) : "taille inconnue"})`
      );
      // Le téléchargement continue en arrière-plan : la progression est suivie
      // par /api/jobs/:id et /api/status. Les erreurs passent le job en échec.
      uploadDone.then(
        (bytes) => {
          const elapsed = Math.max(0, (Date.now() - startedAt) / 1000);
          console.log(
            `[job ${job.id}] téléchargement du lien terminé : ${formatRemoteBytes(bytes)} en ${formatRemoteDuration(Math.round(elapsed))}${bytes > 0 ? ` (${formatRemoteBytes(bytes / Math.max(elapsed, 0.001))}/s)` : ""}.`
          );
        },
        (err) => {
          console.warn(
            `[job ${job.id}] téléchargement du lien échoué : ${err?.userMessage || err?.message || "erreur inconnue"}`
          );
        }
      );
      res.status(202).json({ jobId: job.id, ...publicUrlsForJob(job) });
    } catch (err) {
      try {
        remote.stream.destroy();
      } catch {}
      const status = Number.isFinite(err?.statusCode)
        ? err.statusCode
        : err?.code === "ENOSPC"
          ? 507
          : 502;
      console.warn(
        `[lien] téléchargement impossible (${sourceUrl}) : ${err?.userMessage || err?.message || "erreur inconnue"}`
      );
      res.status(status).json({
        error: visitorErrorMessage(
          err?.userMessage || err?.message,
          "Impossible de télécharger ce lien pour le moment. Réessaie plus tard."
        ),
      });
    }
  }
);

app.get("/api/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job || !ownsJob(job, req.user)) {
    return res.status(404).json({ error: "Traitement introuvable." });
  }
  // La file ne concerne que les jobs encore en attente : inutile de relire la
  // liste complète des contenus à chaque sondage d'une conversion en cours.
  const queue = job.status === "queued" ? queuePositions(listJobs()).get(job.id) : null;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ...publicJob(job),
    ...(queue ? { queuePosition: queue.position, queueTotal: queue.total } : {}),
    ...publicUrlsForJob(job),
  });
});

// ---------- Status : suivi en direct de toutes les conversions ----------

app.get("/api/status", async (req, res) => {
  try {
    const now = Date.now();
    // Même instantané mémoire que les listes Médias et Contenus : jamais
    // d'attente TikTok, une seule lecture partagée en arrière-plan (fini le
    // rafraîchissement forcé toutes les 20 s qui relisait 20 pages TikTok).
    const snapshot = config.tiktokConfigured ? getLibrarySnapshot() : null;
    // Une lecture seulement si aucun instantané n'existe encore (démarrage) :
    // les sondages Status au repos ne relancent jamais TikTok.
    if (snapshot && !snapshot.loaded) refreshLibraryInBackground();

    const allLocalJobs = listJobs();
    const localIds = new Set(allLocalJobs.map((job) => job.id));
    const localJobs = allLocalJobs.filter((job) => ownsJob(job, req.user));
    const queue = queuePositions(allLocalJobs);
    const jobs = localJobs.map((job) => {
      const base = publicJob(job, now);
      const place = queue.get(job.id);
      return place ? { ...base, queuePosition: place.position, queueTotal: place.total } : base;
    });

    const archivesByJob = new Map();
    if (isAdminUser(req.user) && snapshot) {
      for (const image of snapshot.images) {
        if (isRecentlyDeleted(image)) continue;
        const match = SEGMENT_IMAGE_RE.exec(image.name || "");
        if (!match) continue;
        const id = match[1].toLowerCase();
        if (localIds.has(id)) continue;
        if (!archivesByJob.has(id)) archivesByJob.set(id, []);
        archivesByJob.get(id).push(image);
      }
    }
    for (const [id, images] of archivesByJob) {
      const sorted = [...images].sort((a, b) =>
        String(a.name).localeCompare(String(b.name))
      );
      const first = sorted[0];
      jobs.push({
        id,
        name: `Vidéo ${id.slice(0, 8)}`,
        origin: "online",
        status: "recovered",
        stage: "recovered",
        stageLabel: "Archive",
        stageHint: "Fichiers locaux absents : média retrouvé dans l'hébergement",
        active: false,
        percent: 100,
        etaSeconds: 0,
        elapsedSeconds: null,
        speed: null,
        duration: null,
        size: null,
        segDuration: null,
        segmentsTotal: sorted.length,
        segmentsEstimated: sorted.length,
        segmentsGenerated: sorted.length,
        segmentsUploaded: sorted.length,
        error: null,
        playerUrl: null,
        createdAt: first?.createdAt ? Date.parse(`${first.createdAt}T00:00:00`) || null : null,
        finishedAt: null,
        incomplete: true,
      });
    }

    jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const activeJobs = jobs.filter((job) => job.active);
    // « Récentes » borné : les 20 dernières conversions terminées ou archives.
    const recentJobs = jobs.filter((job) => !job.active).slice(0, 20);
    const activeCount = activeJobs.length;
    const warnings = [];
    if (snapshot?.error && !snapshot.fresh) {
      warnings.push("Le service de stockage est temporairement indisponible.");
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      now,
      publisherConfigured: config.tiktokConfigured,
      activeCount,
      jobs: [...activeJobs, ...recentJobs],
      warnings,
    });
  } catch (err) {
    console.error("[status]", err);
    res.status(500).json({ error: "Impossible de lire l'état des traitements pour le moment. Réessaie plus tard." });
  }
});

// Bibliothèque TikTok : liste et suppression des images envoyées.
app.get("/api/library", requireTiktok, async (req, res) => {
  try {
    const images = (await listLibraryCached()).filter((image) => !isRecentlyDeleted(image));
    res.setHeader("Cache-Control", "no-store");
    res.json({ images: libraryImagesForUser(images, req.user) });
  } catch (err) {
    console.error("[library]", err);
    res.status(502).json({ error: "Le service de stockage est temporairement indisponible." });
  }
});

app.delete("/api/library", requireTiktok, express.json(), async (req, res) => {
  const ids = req.body?.ids;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > 100 ||
    ids.some((id) => !/^\d+$/.test(String(id)))
  ) {
    return res.status(400).json({ error: "Liste d'identifiants invalide." });
  }
  try {
    const library = await listLibrary();
    const allowed = new Set(
      libraryImagesForUser(library, req.user).map((image) => String(image.fileId))
    );
    const requested = ids.map(String);
    if (requested.some((id) => !allowed.has(id))) {
      return res.status(403).json({
        error: "Tu ne peux pas supprimer une image qui n'appartient pas à ton compte.",
      });
    }
    const results = await deleteImages(requested);
    const deletedIds = results.filter((result) => result.ok).map((result) => result.fileId);
    if (deletedIds.length > 0) {
      rememberDeleted({ fileIds: deletedIds });
      // Relecture unique en arrière-plan : le flux SSE prévient le Dashboard
      // quand la liste TikTok est à jour (les images supprimées restent
      // masquées par isRecentlyDeleted pendant ce temps).
      void refreshLibraryInBackground();
    }
    res.json({ results });
  } catch (err) {
    console.error("[library]", err);
    res.status(502).json({ error: "Le service de stockage est temporairement indisponible." });
  }
});

// La playlist est réécrite à la demande avec des URLs CDN signées et à jour.
app.get("/hls/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  const job = getJob(jobId);
  if (!job || !ownsJob(job, req.user) || !job?.segments?.length || !job.token) {
    return res.status(404).end("Introuvable");
  }
  // Segment .ts rangé avec le contenu (archive qui contient ses propres
  // segments) : servi directement, sans passer par la bibliothèque TikTok.
  if (file !== "master.m3u8") {
    const target = localSegmentPath(job.id, file);
    if (target && fs.existsSync(target)) {
      res.setHeader("Content-Type", "video/mp2t");
      res.setHeader("Cache-Control", "no-store");
      return res.sendFile(target);
    }
    const hfEntry = Array.isArray(job.segments)
      ? job.segments.find((segment) => segment?.segment === file && isHfSegment(segment))
      : null;
    if (hfEntry) return respondHfSegment(job, hfEntry, req, res);
    return res.status(404).end("Introuvable");
  }
  const playlistPath = path.join(config.outputsDir, job.id, "master.m3u8");

  try {
    if (isBundleJob(job)) {
      const bundleInfo = bundleUrlsForJob(job);
      if (bundleInfo.expired.length > 0) {
        const message = adSiteExpiredMessage(job, bundleInfo);
        console.warn(`[hls ${jobId}] ${message}`);
        return sendPlaylistJsonError(res, 422, message, "ADSITE_URL_EXPIRED");
      }
      logAdSiteExpiryWarning(job, bundleInfo);
      const { playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(
        job,
        path.dirname(playlistPath)
      );
      const playlist = rewritePlaylist(storedPlaylist, job, {
        keyUri: `/key/${jobId}?k=${encodeURIComponent(job.token)}`,
        bundleUrls: bundleInfo.urls,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Pragma", "no-cache");
      return res.send(playlist);
    }
    if (isHfJob(job)) {
      // Segments sur Hugging Face : la playlist pointe vers la route tk-cdn
      // qui lit chaque segment avec le jeton côté serveur.
      const { playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(
        job,
        path.dirname(playlistPath)
      );
      const segmentUrls = {};
      for (const segment of job.segments) {
        if (!segment?.segment) continue;
        segmentUrls[segment.segment] = `/hls/${jobId}/${encodeURIComponent(segment.segment)}`;
      }
      const playlist = rewritePlaylist(storedPlaylist, job, {
        keyUri: `/key/${jobId}?k=${encodeURIComponent(job.token)}`,
        segmentUrls,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Pragma", "no-cache");
      return res.send(playlist);
    }
    await resolveJobSegments(job);
    const issue = missingSegmentIssue(job);
    if (issue) {
      console.warn(`[hls ${jobId}] ${issue}`);
      return sendPlaylistJsonError(res, 422, issue, "SEGMENTS_UNAVAILABLE");
    }
    const localSegments = localSegmentSet(job.id);
    const remoteUris = job.segments
      .filter((segment) => !localSegments.has(segment.segment))
      .map((segment) => segment.webUri);
    const urls =
      remoteUris.length > 0
        ? await resolveImageUrls(remoteUris, {
            scope: jobLibraryDateScope(job),
            scanKey: job.id,
          })
        : new Map();
    const segmentUrls = {};
    for (const segment of job.segments) {
      if (localSegments.has(segment.segment)) {
        segmentUrls[segment.segment] = `/hls/${job.id}/${encodeURIComponent(segment.segment)}`;
        continue;
      }
      const cdnUrl = urls.get(segment.webUri);
      if (!cdnUrl) throw new Error("Segment indisponible.");
      segmentUrls[segment.segment] = cdnUrl;
    }
    const { playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(job, path.dirname(playlistPath));
    const playlist = rewritePlaylist(storedPlaylist, job, {
      keyUri: `/key/${jobId}?k=${encodeURIComponent(job.token)}`,
      segmentUrls,
    });
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.send(playlist);
  } catch (err) {
    console.error(`[hls ${jobId}] playlist indisponible :`, err.message);
    sendPlaylistJsonError(res, 422, `Impossible de préparer la playlist : ${err.message}`);
  }
});

// ---------- Lien m3u8 direct (admin uniquement, sans cookie) ----------

// Le jeton signé est limité à ce contenu ; il n'ouvre que les contenus de
// l'admin. Aucun lien, jeton ou clé n'est écrit dans les logs.
function checkDirectAccess(req, res, jobId) {
  if (req.user && !isAdminUser(req.user)) {
    res.status(403).end("Accès réservé à l'administrateur.");
    return null;
  }
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (!verifyDirectLinkToken(token, jobId)) {
    res.status(403).end("Lien invalide ou expiré.");
    return null;
  }
  const job = getJob(jobId);
  if (!job || !ownsJob(job, { username: config.admin.user })) {
    res.status(404).end("Introuvable");
    return null;
  }
  return { job, token };
}

// Playlist réécrite : segments et clé pointent vers tk-cdn (le lecteur externe
// n'a pas de cookie et ne peut pas décoder les PNG TikTok tout seul).
app.get("/hls-direct/:jobId/master.m3u8", async (req, res) => {
  const { jobId } = req.params;
  const access = checkDirectAccess(req, res, jobId);
  if (!access) return;
  const { job, token } = access;
  if (job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0 || !job.token) {
    return res.status(404).end("Introuvable");
  }
  try {
    const query = encodeURIComponent(token);
    if (isBundleJob(job)) {
      const bundleInfo = bundleUrlsForJob(job);
      if (bundleInfo.expired.length > 0) {
        const message = adSiteExpiredMessage(job, bundleInfo);
        console.warn(`[hls-direct ${jobId}] ${message}`);
        return sendPlaylistJsonError(res, 422, message, "ADSITE_URL_EXPIRED");
      }
      logAdSiteExpiryWarning(job, bundleInfo);
      const { playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(
        job,
        path.join(config.outputsDir, jobId)
      );
      const playlist = rewritePlaylist(storedPlaylist, job, {
        keyUri: `/hls-direct/${jobId}/key?t=${query}`,
        bundleUrls: bundleInfo.urls,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.send(playlist);
    }
    const segmentUrls = {};
    for (const segment of job.segments) {
      segmentUrls[segment.segment] = `/hls-direct/${jobId}/${encodeURIComponent(segment.segment)}?t=${query}`;
    }
    const { playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(
      job,
      path.join(config.outputsDir, jobId)
    );
    const playlist = rewritePlaylist(storedPlaylist, job, {
      keyUri: `/hls-direct/${jobId}/key?t=${query}`,
      segmentUrls,
    });
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch (err) {
    console.error(`[hls-direct ${jobId}] playlist indisponible :`, err?.message || err);
    sendPlaylistJsonError(res, 422, "Impossible de préparer la playlist.");
  }
});

// Clé AES du lien direct : le jeton admin suffit, pas de cookie.
app.get("/hls-direct/:jobId/key", (req, res) => {
  const { jobId } = req.params;
  const access = checkDirectAccess(req, res, jobId);
  if (!access) return;
  if (!access.job.token) return res.status(404).end("Introuvable");
  const keyPath = path.join(config.outputsDir, jobId, "enc.key");
  if (!fs.existsSync(keyPath)) return res.status(404).end("Introuvable");
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(keyPath);
});

// Segments du lien direct : récupère le PNG TikTok, extrait le .ts et le sert.
app.get("/hls-direct/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  const access = checkDirectAccess(req, res, jobId);
  if (!access) return;
  const { job } = access;
  const entry = Array.isArray(job.segments)
    ? job.segments.find((segment) => segment.segment === file)
    : null;
  if (!entry) return res.status(404).end("Introuvable");
  const localTarget = localSegmentPath(job.id, file);
  if (localTarget && fs.existsSync(localTarget)) {
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "no-store");
    return res.sendFile(localTarget);
  }
  if (isHfSegment(entry)) return respondHfSegment(job, entry, req, res);
  if (!entry.webUri) await resolveJobSegments(job);
  if (!entry?.webUri) {
    return res
      .status(502)
      .type("text/plain")
      .end(
        missingSegmentIssue(job) ||
          "Image du segment introuvable dans la bibliothèque TikTok : vérifie TIKTOK_ORG_ID et TIKTOK_COOKIE."
      );
  }

  try {
    const urls = await resolveImageUrls([entry.webUri], {
      scope: jobLibraryDateScope(job),
      scanKey: job.id,
    });
    const cdnUrl = urls.get(entry.webUri);
    if (!cdnUrl) return res.status(502).end("Segment indisponible.");
    const upstream = await fetch(cdnUrl);
    if (!upstream.ok) return res.status(502).end("Segment indisponible.");
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const payload = await extractSegment(bytes);
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Content-Length", String(payload.length));
    res.setHeader("Cache-Control", "no-store");
    res.send(payload);
  } catch {
    console.error(`[hls-direct ${jobId}] segment indisponible`);
    res.status(502).end("Segment indisponible.");
  }
});

// Clé AES-128 : le jeton de la playlist est vérifié.
app.get("/key/:jobId", (req, res) => {
  const { jobId } = req.params;
  const job = getJob(jobId);
  if (!job || !ownsJob(job, req.user) || !job.token) {
    return res.status(404).end("Introuvable");
  }

  const supplied = Buffer.from(String(req.query.k || ""));
  const expected = Buffer.from(job.token);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(403).end("Jeton invalide");
  }

  const keyPath = path.join(config.outputsDir, jobId, "enc.key");
  if (!fs.existsSync(keyPath)) return res.status(404).end("Introuvable");

  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(keyPath);
});

// ---------- Lecteur public : jetons de lecture éphémères liés à l'IP ----------

// La playlist et la clé n'acceptent QUE les jetons éphémères créés à
// l'ouverture du player. Le jeton stable du lien de partage n'est jamais
// accepté ici. Sans jeton : 401 ; jeton faux, d'un autre média ou lié à une
// autre IP : 403 ; jeton expiré (4 h) : 410 ; média retiré ou en corbeille :
// 404. Aucun jeton n'est écrit dans les logs. Toutes les réponses sont sans cache.
// Les segments, eux, ne passent jamais par tk-cdn : la playlist pointe
// directement sur le CDN TikTok (voir la route master.m3u8 ci-dessous).
function checkPublicPlayback(req, res, rawJobId) {
  const jobId = String(rawJobId || "").toLowerCase();
  if (!UUID_RE.test(jobId)) {
    sendPublicTextError(res, 404, "Média introuvable ou retiré.");
    return null;
  }
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (!token) {
    sendPublicTextError(res, 401, "Jeton de lecture manquant : ouvre le player public pour en obtenir un.");
    return null;
  }
  const access = verifyPublicPlayToken(jobId, token, clientIpFromRequest(req));
  if (access.status === "expired") {
    sendPublicTextError(
      res,
      410,
      "Jeton de lecture expiré (4 heures). Recharge le player pour en obtenir un nouveau."
    );
    return null;
  }
  if (access.status === "ip-mismatch") {
    sendPublicTextError(res, 403, "Jeton de lecture refusé : il est lié à une autre adresse IP.");
    return null;
  }
  if (access.status !== "ok") {
    sendPublicTextError(
      res,
      403,
      "Jeton de lecture invalide ou expiré. Recharge le player pour en obtenir un nouveau."
    );
    return null;
  }
  const found = findMediaEntryById(jobId);
  if (!found || Number.isFinite(found.entry?.trashedAt)) {
    sendPublicTextError(res, 404, "Ce média n'est plus disponible (corbeille ou supprimé).");
    return null;
  }
  const job = getJob(jobId);
  if (!job || !ownsJob(job, { username: found.username })) {
    sendPublicTextError(res, 404, "Vidéo introuvable ou retirée.");
    return null;
  }
  if (job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) {
    sendPublicTextError(res, 404, "Cette vidéo n'est pas prête à être lue.");
    return null;
  }
  return { job, jobId, token };
}

// Attente maximale du manifeste public avant de répondre 503 : reste sous le
// timeout de 8 s de hls.js (manifestLoadTimeOut).
const PLAYLIST_PREPARE_WAIT_MS = 6000;

function waitAtMost(promise, ms) {
  if (ms <= 0) return Promise.resolve();
  let timer = null;
  return Promise.race([
    promise.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Progression lisible pour le 422 « préparation en cours » : pages lues,
// segments restants, curseur, pause éventuelle (code 10009) et compteurs du
// média demandé. Utilisée par le JSON et par le message affiché au player.
function playlistProgressInfo({ mediaMissing = null, mediaTotal = null, jobId = null } = {}) {
  const sweep = getCatalogSweepState();
  const diag = getUrlResolutionState();
  const rate = getScanRateLimitState();
  const now = Date.now();
  const pagesRead = Math.max(Number(sweep.pagesRead) || 0, Number(diag.scannedPages) || 0);
  const mediaEntry = jobId
    ? (sweep.media || []).find((entry) => entry.id === String(jobId))
    : null;
  const remainingSegments = Math.max(
    Number(sweep.remainingSegments) || 0,
    mediaMissing != null ? Number(mediaMissing) || 0 : 0,
    Number(diag.missing) || 0
  );
  const totalSegments = Math.max(
    Number(sweep.totalSegments) || 0,
    mediaTotal != null ? Number(mediaTotal) || 0 : 0
  );
  const pausedUntil = Math.max(
    Number(sweep.pausedUntil) || 0,
    rate.blocked ? now + rate.remainingMs : 0
  );
  const pauseSeconds = pausedUntil > now ? Math.max(1, Math.ceil((pausedUntil - now) / 1000)) : 0;
  const sweepCursor = Number.isFinite(Number(sweep.cursor)) ? Number(sweep.cursor) : 1;
  // Hors scan catalogue (simple requête du player), le curseur du passage en
  // cours est estimé d'après les pages déjà lues par le worker.
  const cursor = sweep.running
    ? sweepCursor
    : Math.max(sweepCursor, (Number(diag.scannedPages) || 0) + 1);
  return {
    sweepRunning: Boolean(sweep.running),
    pagesRead,
    cursor,
    lastPage: sweep.lastPage || null,
    passes: sweep.passes || 0,
    remainingSegments,
    totalSegments,
    mediaRemaining: mediaMissing != null ? Number(mediaMissing) || 0 : mediaEntry?.remaining ?? null,
    mediaTotal: mediaTotal != null ? Number(mediaTotal) || 0 : mediaEntry?.total ?? null,
    mediaNamedImages: mediaEntry?.namedImages ?? null,
    coverageComplete: Boolean(sweep.libraryComplete),
    paused: pauseSeconds > 0,
    pauseSeconds,
    pauseReason: pauseSeconds > 0 ? "limite temporaire du service" : null,
    pausedUntil: pauseSeconds > 0 ? pausedUntil : 0,
    lastError: null,
  };
}

// Remplace le 503 muet « Préparation de la vidéo en cours » : un 422 JSON
// clair avec la progression (pages lues, curseur, segments restants, pause
// éventuelle) pour que le player et l'utilisateur sachent ce qui tourne.
function sendPlaylistPreparing(res, jobOrId = null, extra = {}) {
  const jobId =
    typeof jobOrId === "string" ? jobOrId : jobOrId?.id ? String(jobOrId.id) : null;
  const progress = playlistProgressInfo({ ...extra, jobId });
  const pauseText = progress.paused
    ? ` Nouvel essai dans ${progress.pauseSeconds} s.`
    : "";
  const message = `Préparation de la vidéo en cours.${pauseText} Nouvelle tentative automatique…`;
  res.setHeader("Retry-After", "2");
  sendPlaylistJsonError(res, 422, message.slice(0, 480), "URLS_PENDING", {
    progress,
    retryAfterSeconds: 2,
  });
}

// Playlist publique éphémère : la clé porte le jeton de lecture éphémère
// (jamais le jeton stable du lien de partage). Les segments pointent
// directement sur les URLs signées et fraîches du CDN TikTok, résolues à
// chaque demande (les URLs TikTok expirent au bout d'environ 24 h). Aucun
// octet vidéo ne transite par tk-cdn.
app.get("/api/public/player/:jobId/master.m3u8", async (req, res) => {
  const access = checkPublicPlayback(req, res, req.params.jobId);
  if (!access) return;
  const { job, jobId, token } = access;
  const jobDir = path.join(config.outputsDir, jobId);
  if (!fs.existsSync(path.join(jobDir, "enc.key"))) {
    return sendPublicTextError(res, 404, "Vidéo introuvable ou retirée.");
  }
  const entries = Array.isArray(job.segments)
    ? job.segments.filter((segment) => segment?.segment)
    : [];
  if (entries.length === 0) {
    return sendPublicTextError(res, 404, "Vidéo introuvable ou retirée.");
  }
  // La playlist stockée est lue et réparée AVANT la résolution des URLs
  // TikTok : un master.m3u8 corrompu est réécrit même si TikTok échoue
  // ensuite, et les deux causes d'erreur restent distinctes.
  let storedPlaylist;
  try {
    ({ playlist: storedPlaylist } = await loadOrRepairStoredPlaylist(job, jobDir));
  } catch (repairErr) {
    const message = `Playlist du média illisible et impossible à reconstruire depuis les segments : ${repairErr.message}`;
    console.error(`[public player ${jobId}] ${message}`);
    return sendPlaylistJsonError(res, 422, message, "PLAYLIST_REPAIR_FAILED");
  }
  // Bundles ad-site : les segments sont déjà dans des fichiers .image signés
  // (~1 an) ; la playlist est réécrite avec leurs URLs sans aucune recherche
  // dans la bibliothèque Creative, et les plages #EXT-X-BYTERANGE sont gardées.
  if (isBundleJob(job)) {
    const bundleInfo = bundleUrlsForJob(job);
    if (bundleInfo.expired.length > 0) {
      const message = adSiteExpiredMessage(job, bundleInfo);
      console.warn(`[public player ${jobId}] ${message}`);
      return sendPlaylistJsonError(res, 422, message, "ADSITE_URL_EXPIRED");
    }
    logAdSiteExpiryWarning(job, bundleInfo);
    const queryBundle = encodeURIComponent(token);
    try {
      const playlist = rewritePlaylist(storedPlaylist, job, {
        keyUri: `/api/public/player/${jobId}/key?t=${queryBundle}`,
        bundleUrls: bundleInfo.urls,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Pragma", "no-cache");
      return res.send(playlist);
    } catch (err) {
      console.error(`[public player ${jobId}] bundle ad-site indisponible :`, err.message);
      return sendPlaylistJsonError(
        res,
        422,
        `Impossible de préparer la playlist : ${err.message}`,
        "PLAYLIST_UNAVAILABLE"
      );
    }
  }
  // Segments Hugging Face : la playlist pointe uniquement vers les routes
  // tk-cdn (segments et clé avec le jeton de lecture éphémère lié à l'IP).
  // Aucune URL ni jeton Hugging Face n'apparaît dans la playlist.
  if (isHfJob(job)) {
    const queryHf = encodeURIComponent(token);
    try {
      const segmentUrls = {};
      for (const segment of entries) {
        segmentUrls[segment.segment] = `/api/public/player/${jobId}/${encodeURIComponent(segment.segment)}?t=${queryHf}`;
      }
      const playlist = rewritePlaylist(storedPlaylist, job, {
        keyUri: `/api/public/player/${jobId}/key?t=${queryHf}`,
        segmentUrls,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Pragma", "no-cache");
      return res.send(playlist);
    } catch (err) {
      console.error(`[public player ${jobId}] segments Hugging Face indisponibles :`, err.message);
      return sendPlaylistJsonError(
        res,
        422,
        `Impossible de préparer la playlist : ${err.message}`,
        "PLAYLIST_UNAVAILABLE"
      );
    }
  }
  // Le player hls.js abandonne au bout de 8 s : on répond toujours avant.
  // Si les URLs TikTok ne sont pas encore prêtes, le serveur répond 503
  // aussitôt (le scan continue en arrière-plan) au lieu de laisser la requête
  // bloquée jusqu'au timeout du navigateur.
  const startedAt = Date.now();
  const localSegments = localSegmentSet(jobId);
  if (entries.some((segment) => !segment.webUri && !localSegments.has(segment.segment))) {
    await waitAtMost(resolveJobSegments(job), 2500);
  }
  const issue = missingSegmentIssue(job);
  if (issue) {
    if (segmentLookupPending.has(job.id)) return sendPlaylistPreparing(res, job);
    console.warn(`[public player ${jobId}] ${issue}`);
    return sendPlaylistJsonError(res, 422, issue, "SEGMENTS_UNAVAILABLE");
  }

  try {
    const remoteUris = entries
      .filter((segment) => !localSegments.has(segment.segment))
      .map((segment) => segment.webUri);
    const waitMs = Math.max(0, PLAYLIST_PREPARE_WAIT_MS - (Date.now() - startedAt));
    const resolution =
      remoteUris.length > 0
        ? await resolveImageUrlsBounded(remoteUris, {
            waitMs,
            scope: jobLibraryDateScope(job),
            scanKey: job.id,
          })
        : { urls: new Map(), missing: [], resolving: false };
    if (resolution.missing.length > 0) {
      const diagNeed = getUrlResolutionState();
      const rateNeed = getScanRateLimitState();
      // Nécessité : une lecture publique a besoin d'URLs manquantes. Si la
      // recherche est encore en cours ou s'est arrêtée sur le délai, le scan
      // complet reprend au curseur enregistré (6 pages par passage, pause) et
      // pourra couvrir toute la bibliothèque sans redémarrer de la page 1.
      const needSweep =
        !rateNeed.blocked &&
        !diagNeed.emptyLibrary &&
        !diagNeed.shapeIssue &&
        !diagNeed.duplicatePage &&
        (resolution.resolving || diagNeed.timedOut);
      if (needSweep) startCatalogSweepOnNeed();
      // Recherche encore en cours : 422 URLS_PENDING avec la progression. Si
      // elle s'est seulement arrêtée sur le délai, le scan de nécessité démarre
      // en arrière-plan au curseur mais la réponse reste le 422 clair initial.
      if (resolution.resolving) {
        return sendPlaylistPreparing(res, job, {
          mediaMissing: resolution.missing.length,
          mediaTotal: remoteUris.length,
        });
      }
      const message = urlResolutionIssue(
        resolution.missing.length,
        remoteUris.length,
        getUrlResolutionState(),
        jobId
      );
      console.warn(`[public player ${jobId}] ${message}`);
      return sendPlaylistJsonError(res, 422, message, "URLS_UNAVAILABLE");
    }
    const urls = resolution.urls;
    const query = encodeURIComponent(token);
    const segmentUrls = {};
    for (const segment of entries) {
      if (localSegments.has(segment.segment)) {
        // Segment .ts fourni par l'archive : servi par tk-cdn, sans TikTok.
        segmentUrls[segment.segment] = `/api/public/player/${jobId}/${encodeURIComponent(segment.segment)}?t=${query}`;
        continue;
      }
      const cdnUrl = urls.get(segment.webUri);
      if (!cdnUrl) {
        const message = `Segment indisponible : URL TikTok absente pour ${segment.segment}. Recharge la page.`;
        console.warn(`[public player ${jobId}] ${message}`);
        return sendPlaylistJsonError(res, 422, message, "URLS_UNAVAILABLE");
      }
      segmentUrls[segment.segment] = cdnUrl;
    }
    const playlist = rewritePlaylist(storedPlaylist, job, {
      keyUri: `/api/public/player/${jobId}/key?t=${query}`,
      segmentUrls,
    });
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.send(playlist);
  } catch (err) {
    console.error(`[public player ${jobId}] playlist indisponible :`, err.message);
    sendPlaylistJsonError(
      res,
      422,
      `Impossible de préparer la playlist : ${err.message}`,
      "PLAYLIST_UNAVAILABLE"
    );
  }
});

// Clé AES publique : uniquement avec un jeton de lecture éphémère valide.
app.get("/api/public/player/:jobId/key", (req, res) => {
  const access = checkPublicPlayback(req, res, req.params.jobId);
  if (!access) return;
  if (!access.job.token) {
    return sendPublicTextError(res, 404, "Vidéo introuvable ou retirée.");
  }
  const keyPath = path.join(config.outputsDir, access.jobId, "enc.key");
  if (!fs.existsSync(keyPath)) {
    return sendPublicTextError(res, 404, "Vidéo introuvable ou retirée.");
  }
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.sendFile(keyPath);
});

// Segments .ts servis par tk-cdn avec le jeton de lecture éphémère : soit le
// fichier local rangé avec le contenu (archive), soit un segment chiffré
// stocké sur Hugging Face que tk-cdn va chercher avec le jeton côté serveur.
// Les segments TikTok historiques restent lus directement sur le CDN TikTok.
app.get("/api/public/player/:jobId/:file", async (req, res, next) => {
  const file = String(req.params.file || "");
  if (!LOCAL_SEGMENT_RE.test(file)) return next();
  const rawJobId = String(req.params.jobId || "").toLowerCase();
  const existing = localSegmentPath(rawJobId, file);
  if (existing && fs.existsSync(existing)) {
    const access = checkPublicPlayback(req, res, req.params.jobId);
    if (!access) return;
    const target = localSegmentPath(access.jobId, file);
    if (!target || !fs.existsSync(target)) return next();
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.sendFile(target);
    return;
  }
  const job = getJob(rawJobId);
  const hfEntry =
    job && Array.isArray(job.segments)
      ? job.segments.find((segment) => segment?.segment === file && isHfSegment(segment))
      : null;
  if (!hfEntry) return next();
  const access = checkPublicPlayback(req, res, req.params.jobId);
  if (!access) return;
  const finalEntry = Array.isArray(access.job.segments)
    ? access.job.segments.find((segment) => segment?.segment === file && isHfSegment(segment))
    : null;
  if (!finalEntry) return next();
  await respondHfSegment(access.job, finalEntry, req, res);
});

// Les autres segments publics ne passent jamais par tk-cdn : la playlist pointe
// sur les URLs du CDN TikTok, le navigateur décode le PNG dans son service
// worker et déchiffre le segment avec la clé AES fournie par /key.
app.all("/api/public/player/:jobId/:file", (req, res) =>
  sendPublicTextError(
    res,
    404,
    "Les segments ne passent pas par tk-cdn : ils sont lus directement depuis le CDN TikTok."
  )
);

// ---------- Partage public d'un dossier ----------

// En-têtes communs des pages et API publiques d'un dossier partagé : jamais de
// cache, pas de fuite du jeton dans le Referer, indexation refusée.
function setPublicFolderHeaders(res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sendPublicFolderPageError(res, status, message) {
  message = visitorErrorMessage(message, "Impossible d'afficher ce partage pour le moment. Réessaie plus tard.");
  setPublicFolderHeaders(res);
  res.status(status).type("html").send(assets.rewriteHtml(renderPublicFolderError(message)));
}

function sharedFolderLabel(access, folderId) {
  if (folderId === access.folder.id) return "";
  const byId = new Map((access.folders || []).map((folder) => [folder.id, folder]));
  const names = [];
  const seen = new Set();
  let current = byId.get(folderId);
  while (current && current.id !== access.folder.id && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parentId ? byId.get(current.parentId) : null;
  }
  return names.join(" › ") || "Sous-dossier";
}

// Une vidéo n'est visible dans un dossier partagé que si elle est prête, non
// supprimée, non mise à la corbeille, encore rangée dans le dossier partagé
// (ou un de ses sous-dossiers) et que ses fichiers de lecture existent.
function sharedFolderItemFromState(access, token, state, rawId) {
  const id = String(rawId || "").toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const entry = state.items?.[id];
  if (!entry || Number.isFinite(entry.trashedAt) || !entry.folderId) return null;
  if (!access.folderIds.has(entry.folderId)) return null;
  const job = getJob(id);
  if (!job || !ownsJob(job, { username: access.username })) return null;
  if (job.status !== "done" || !Array.isArray(job.segments) || job.segments.length === 0) return null;
  const jobDir = path.join(config.outputsDir, id);
  if (!fs.existsSync(path.join(jobDir, "enc.key"))) {
    return null;
  }
  const title =
    typeof job.name === "string" && job.name.trim() ? job.name.trim() : `Vidéo ${id.slice(0, 8)}`;
  return {
    id,
    title,
    duration: Number.isFinite(job.duration) ? job.duration : null,
    folderId: entry.folderId,
    createdAt: Number.isFinite(job.createdAt) ? job.createdAt : 0,
    entry,
    job,
    coverUrl:
      entry.cover && typeof entry.cover === "object" && entry.cover.webUri
        ? `/api/public/folder/${encodeURIComponent(token)}/cover/${encodeURIComponent(id)}`
        : null,
  };
}

function sharedFolderVideos(access, token) {
  const state = getMediaState(access.username);
  const items = [];
  for (const id of Object.keys(state.items || {})) {
    const item = sharedFolderItemFromState(access, token, state, id);
    if (!item) continue;
    items.push({
      id: item.id,
      title: item.title,
      duration: item.duration,
      folderId: item.folderId,
      createdAt: item.createdAt,
      coverUrl: item.coverUrl,
    });
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || a.title.localeCompare(b.title, "fr"));
  return items;
}

function sharedFolderSections(access, items) {
  const sections = [];
  const rootItems = items.filter((item) => item.folderId === access.folder.id);
  if (rootItems.length > 0) {
    sections.push({ label: "Dans ce dossier", items: rootItems });
  }
  const byFolder = new Map();
  for (const item of items) {
    if (item.folderId === access.folder.id) continue;
    if (!byFolder.has(item.folderId)) byFolder.set(item.folderId, []);
    byFolder.get(item.folderId).push(item);
  }
  const subSections = [...byFolder.entries()]
    .map(([folderId, list]) => ({ label: sharedFolderLabel(access, folderId), items: list }))
    .sort((a, b) => a.label.localeCompare(b.label, "fr", { sensitivity: "base", numeric: true }));
  sections.push(...subSections);
  return sections;
}

// Page publique d'un dossier partagé : liste en lecture seule des vidéos prêtes.
// Aucun jeton stable de média, aucune description ni donnée privée n'y figure.
app.get("/partage", (req, res) =>
  sendPublicFolderPageError(
    res,
    404,
    "Lien de partage incomplet. Ouvre le lien complet transmis par le propriétaire du dossier."
  )
);

app.get("/partage/:token", (req, res) => {
  const token = String(req.params.token || "");
  const access = findPublicFolderAccess(token);
  if (access.status !== "ok") {
    return sendPublicFolderPageError(
      res,
      404,
      "Ce lien de partage n'existe plus ou a été révoqué. Demande un nouveau lien à la personne qui te l'a envoyé."
    );
  }
  setPublicFolderHeaders(res);
  try {
    const items = sharedFolderVideos(access, token);
    const sections = sharedFolderSections(access, items);
    return res.type("html").send(
      assets.rewriteHtml(
        renderPublicFolderPage({
          folderName: access.folder.name,
          token,
          sections,
          videoCount: items.length,
        })
      )
    );
  } catch (err) {
    console.error("[folder share] page indisponible :", err.message);
    return sendPublicFolderPageError(res, 500, "Impossible d'afficher ce partage pour le moment.");
  }
});

// Lecture d'une vidéo d'un dossier partagé : crée un jeton de lecture éphémère
// neuf, lié au média, à l'IP et au partage du dossier, puis sert le player
// public existant. Le jeton du dossier n'est jamais accepté pour la playlist.
app.get("/partage/:token/video/:jobId", async (req, res) => {
  const token = String(req.params.token || "");
  const access = findPublicFolderAccess(token);
  if (access.status !== "ok") {
    return sendPublicFolderPageError(
      res,
      404,
      "Ce lien de partage n'existe plus ou a été révoqué. Demande un nouveau lien à la personne qui te l'a envoyé."
    );
  }
  const state = getMediaState(access.username);
  const item = sharedFolderItemFromState(access, token, state, req.params.jobId);
  if (!item) {
    return sendPublicFolderPageError(
      res,
      404,
      "Cette vidéo n'est pas disponible dans ce dossier partagé (retirée, en corbeille ou pas encore prête)."
    );
  }
  const play = createPublicPlayToken(
    item.id,
    access.username,
    clientIpFromRequest(req),
    Date.now(),
    { folderId: access.folder.id, folderToken: token }
  );
  if (!play) {
    return sendPublicFolderPageError(
      res,
      403,
      "Impossible de créer une session de lecture pour cette adresse IP."
    );
  }
  warmJobPlayback(item.job);
  setPublicFolderHeaders(res);
  try {
    const html = assets.readHtml(playerPagePath);
    if (!html) throw new Error("Page du player introuvable.");
    const playConfig = JSON.stringify({
      job: item.id,
      token: play.token,
      expiresAt: play.expiresAt,
      ttlSeconds: config.publicPlayTtlSeconds,
      backUrl: `/partage/${encodeURIComponent(token)}`,
    }).replace(/</g, "\\u003c");
    const injected = html.replace(
      "<!--TK_PLAY_CONFIG-->",
      `<script>window.TK_PUBLIC_PLAY = ${playConfig};</script>`
    );
    return res.type("html").send(injected);
  } catch {
    console.error("[folder share player] page indisponible");
    return sendPublicFolderPageError(res, 500, "Impossible d'afficher le lecteur pour le moment.");
  }
});

// Couverture d'un média du dossier partagé : servie uniquement avec le jeton
// du dossier et si le média est toujours prêt dans son sous-arbre.
app.get("/api/public/folder/:token/cover/:jobId", async (req, res) => {
  setPublicFolderHeaders(res);
  const token = String(req.params.token || "");
  const access = findPublicFolderAccess(token);
  if (access.status !== "ok") {
    return res.status(404).type("text/plain").send("Lien de partage invalide ou révoqué.");
  }
  const state = getMediaState(access.username);
  const item = sharedFolderItemFromState(access, token, state, req.params.jobId);
  if (!item) return res.status(404).type("text/plain").send("Vidéo introuvable dans ce partage.");
  const cover = item.entry?.cover;
  if (!cover || typeof cover !== "object" || !cover.webUri) {
    return res.status(404).type("text/plain").send("Aucune couverture enregistrée pour cette vidéo.");
  }
  try {
    const image = await fetchCoverImage(cover.webUri);
    res.setHeader("Content-Type", image.type);
    res.setHeader("Cache-Control", "no-store, max-age=0");
    return res.send(image.bytes);
  } catch (err) {
    console.warn("[folder share cover]", err.message);
    return res.status(502).type("text/plain").send("Couverture indisponible.");
  }
});

// Gestion des erreurs (dont celles de multer).
app.use((err, req, res, next) => {
  if (err?.code === "ENOSPC" || /no space left on device/i.test(String(err?.message || ""))) {
    if (req.file?.path) {
      fsp.rm(req.file.path, { force: true }).catch(() => {});
    }
    return res.status(507).json({
      error:
        "Espace disque insuffisant sur le serveur : la vidéo n'a pas pu être traitée. Libère de l'espace puis réessaie.",
    });
  }
  if (err instanceof multer.MulterError) {
    if (req.file?.path) {
      fsp.rm(req.file.path, { force: true }).catch(() => {});
    }
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "La vidéo dépasse la limite de 8 Go."
        : `Erreur d'envoi : ${err.message}`;
    return res.status(400).json({ error: message });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Requête invalide." });
  }
  if (Number.isFinite(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    if (err.statusCode === 503) res.setHeader("Connection", "close");
    return res.status(err.statusCode).json({
      error: visitorErrorMessage(
        err.userMessage || err.message,
        "Le traitement a échoué pour le moment. Réessaie plus tard."
      ),
    });
  }
  console.error(err);
  res.status(500).json({ error: "Erreur interne du serveur." });
});

// Purge périodique des jetons de lecture éphémères expirés.
const playTokenPurgeTimer = setInterval(() => purgeExpiredPublicPlayTokens(), 10 * 60 * 1000);
playTokenPurgeTimer.unref?.();
purgeExpiredPublicPlayTokens();

// Recopie les jetons publics connus de media.json dans outputs/<id>/public-token
// pour que le lien d'un média existant survive à une perte ou un remplacement
// du magasin (redéploiement avec volume partiel, restauration plus ancienne).
try {
  const syncedTokens = syncPublicTokenFiles();
  if (syncedTokens > 0) {
    console.log(`[media] jeton public copié avec le contenu pour ${syncedTokens} média(s).`);
  }
} catch (err) {
  console.warn("[media] copie des jetons publics avec les contenus :", err.message);
}

// Dashboard sans configuration locale des workers (redéploiement, nouveau
// serveur, volume perdu) : restaure workers.json depuis la sauvegarde Dropbox
// avant d'accepter le moindre worker, pour que les jetons existants restent
// valides.
if (config.dropboxConfigured) {
  try {
    const restored = await restoreWorkersFromRemoteState();
    if (restored.restored) {
      console.log(
        `[dropbox] configuration des workers restaurée depuis ${STATE_FILENAME} : ${restored.workers} worker(s).`
      );
    }
  } catch (err) {
    console.warn(
      "[dropbox] restauration de la configuration des workers au démarrage impossible :",
      err.userMessage || err.message
    );
  }
}

// Démarre la file distribuée : reprise des jobs interrompus, surveillance des
// baux des workers et worker local intégré (si WORKER_LOCAL n'est pas désactivé).
await startWorkerManager({ runLocalJob: runQueuedLocalJob }).catch((err) => {
  console.warn("Gestionnaire de workers indisponible :", err.message);
});

// Tampon réseau plus grand (512 Ko au lieu de 16 Ko) : un envoi relayé vers un
// worker distant n'attend plus une vidange du socket à chaque petit bloc, ce
// qui limitait le débit sur une connexion à latence élevée.
const httpServer = http.createServer({ highWaterMark: 512 * 1024 }, app);
httpServer.listen(config.port, config.host, () => {
  console.log(`Serveur démarré sur http://${config.host}:${config.port} (données : ${config.dataDir})`);
  console.log(
    config.corsOrigins.length > 0
      ? `CORS du player public autorisé pour : ${config.corsOrigins.join(", ")}`
      : "CORS du player public : aucune origine autorisée (CORS_ORIGINS vide ou invalide)."
  );
  if (!config.publicStatus.key) {
    console.warn(
      "PUBLIC_STATUS_KEY non défini : /api/public/status est refusée par défaut (401). Définis une clé pour autoriser la liste."
    );
  } else {
    console.log(
      `Liste publique /api/public/status : clé API requise, limite ${config.publicStatus.rateLimit} requêtes par minute et par IP.`
    );
  }
  try {
    const pkg = workerPackageInfo({ root: config.root });
    console.log(
      `Paquet worker prêt : version ${pkg.version} (${pkg.size} octets), bail de ${config.workers.leaseSeconds} s, heartbeat toutes les ${Math.round(heartbeatIntervalMs() / 1000)} s.`
    );
  } catch (err) {
    console.warn(`Paquet worker indisponible : ${err.message}`);
  }
  if (config.workers.distributedSetting === "on") {
    console.log(
      `File distribuée active (WORKER_DISTRIBUTED=on), worker local ${config.workers.localEnabled ? "activé" : "désactivé"}.`
    );
  }
  if (!config.tiktokConfigured) {
    console.warn(
      "Attention : TikTok n'est pas configuré (TIKTOK_ORG_ID / TIKTOK_COOKIE). L'envoi de vidéos est désactivé."
    );
  }
  if (config.workers.token && config.workers.token.length < 24) {
    console.warn(
      "Attention : WORKER_TOKEN est court (moins de 24 caractères). Utilise un jeton long et aléatoire, ou les jetons dédiés créés dans l'onglet Workers."
    );
  }
  if (!config.dropboxConfigured) {
    console.log(
      "Dropbox n'est pas configuré (DROPBOX_APP_KEY / DROPBOX_APP_SECRET / DROPBOX_REFRESH_TOKEN) : la sauvegarde Dropbox est désactivée."
    );
  } else {
    startDropboxScheduler();
    console.log(
      `Sauvegarde Dropbox automatique active : toutes les ${config.dropboxBackupIntervalMinutes} min, avec rattrapage au démarrage.`
    );
  }
  // Battement de cœur des liens TikTok : premier passage différé puis toutes
  // les 30 min (réglable), au maximum 10 médias par passage.
  if (startMediaUrlRefresh()) {
    console.log(
      `Rafraîchissement des liens TikTok actif : tous les ${config.mediaUrlRefreshIntervalMinutes} min, ${config.mediaUrlRefreshBatchSize} média(s) maximum par passage, premier passage dans ${config.mediaUrlRefreshInitialDelaySeconds} s.`
    );
  }
  // Précompression gzip/brotli des assets en arrière-plan (sans bloquer le
  // démarrage ni les premières requêtes).
  void assets.warm();
  // Aucun scan du catalogue au démarrage : un redémarrage ne relance rien tout
  // seul. Le scan complet ne démarre que sur le bouton Scan manuel ou en cas
  // de nécessité (lecture publique / réparation / rafraîchissement ayant
  // besoin d'URLs manquantes), en reprenant au curseur enregistré sur disque.
  // Première lecture TikTok en arrière-plan : le premier Dashboard trouve un
  // instantané prêt sans attendre TikTok dans les routes de liste (sautée
  // tant que le scan catalogue prioritaire est en cours).
  void refreshLibraryInBackground();
});
// Un envoi de 5 à 8 Go peut dépasser 5 minutes. Le délai maximal de réception
// d'une requête HTTP (300 s par défaut avec Node) est désactivé ; les en-têtes
// restent protégés par headersTimeout (60 s par défaut).
httpServer.requestTimeout = 0;
