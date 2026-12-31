// Nettoyage complet des anciens médias tk-cdn (segments dans la bibliothèque
// TikTok classique) et de leurs images, pour basculer vers le stockage
// ad-site. Les contenus déjà en bundles ad-site et leurs images (y compris
// leurs couvertures) ne sont jamais touchés.
//
// Deux modes :
//  - "full" : supprime les anciens contenus tk-cdn, leurs images de la
//    bibliothèque Business et les images correspondantes de la Creative
//    Library TikTok Ads (session Ads Manager) ;
//  - "library" : vide seulement la Creative Library TikTok Ads (toutes les
//    images sauf celles protégées des contenus ad-site / en cours).
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { getJob, listJobs, removeJob } from "./jobs.js";
import { exportMediaStore, removeMediaItemEverywhere } from "./media.js";
import { isBundleJob } from "./playlist.js";
import {
  adsManagerCleanupConfig,
  deleteAdSiteCreativeBatch,
  deleteImages,
  invalidateImageUrls,
  invalidateLibraryCache,
  listAdSiteCreativeLibrary,
  lookupLibraryImages,
  normalizeAdSiteWebUri,
  refreshLibraryInBackground,
} from "./tiktok.js";

const STATE_FILE = path.join(config.dataDir, "data", "legacy-cleanup.json");
const FINISHED_JOB_STATUSES = new Set(["done", "error", "recovered"]);
const MAX_LOG_LINES = 400;
const MAX_FAILURES = 300;
const CLASSIC_DELETE_CHUNK = 40;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

function normalizeImageName(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.(png|jpe?g|webp|gif|image|ts)$/i, "");
}

function imageWebUri(raw) {
  return normalizeAdSiteWebUri(raw);
}

function isActiveJob(job) {
  if (!job) return false;
  if (job.completing) return true;
  return !FINISHED_JOB_STATUSES.has(String(job.status || ""));
}

function isAdSiteJob(job) {
  if (!job) return false;
  if (job.storage === "adsite" || job.storage === "hf" || isBundleJob(job)) return true;
  if (Array.isArray(job.bundles) && job.bundles.length > 0) return true;
  return (
    Array.isArray(job.segments) &&
    job.segments.some((segment) => segment?.bundle || segment?.storage === "adsite")
  );
}

function segmentNameFor(jobId, segment) {
  if (typeof segment?.name === "string" && segment.name.trim()) return segment.name.trim();
  const file = typeof segment?.segment === "string" ? segment.segment.replace(/\.ts$/i, "") : "";
  return file ? `${jobId}-${file}` : "";
}

function collectCovers() {
  const covers = new Map();
  try {
    const store = exportMediaStore();
    for (const space of Object.values(store?.users || {})) {
      if (!space || typeof space !== "object") continue;
      for (const [contentId, entry] of Object.entries(space.items || {})) {
        if (entry?.cover && typeof entry.cover === "object") {
          covers.set(String(contentId).toLowerCase(), entry.cover);
        }
      }
    }
  } catch {
    // media.json absent ou illisible : aucun cover à traiter
  }
  return covers;
}

function analyzeLocalLegacy() {
  const covers = collectCovers();
  const jobs = listJobs();
  const legacyJobs = [];
  const skippedActive = [];
  const adsiteJobs = [];
  const images = [];
  const seenImages = new Set();
  const targets = {
    jobIds: new Set(),
    webUris: new Set(),
    names: new Set(),
  };
  const protectedSets = {
    jobIds: new Set(),
    webUris: new Set(),
    names: new Set(),
    fileIds: new Set(),
  };

  const addProtectedImage = ({ name, webUri, fileId }) => {
    const normalizedWebUri = imageWebUri(webUri);
    if (normalizedWebUri) protectedSets.webUris.add(normalizedWebUri);
    const normalizedName = normalizeImageName(name);
    if (normalizedName) protectedSets.names.add(normalizedName);
    if (fileId != null && String(fileId)) protectedSets.fileIds.add(String(fileId));
  };

  const protectJob = (job) => {
    if (!job?.id) return;
    const jobId = String(job.id).toLowerCase();
    protectedSets.jobIds.add(jobId);
    for (const bundle of Array.isArray(job.bundles) ? job.bundles : []) {
      addProtectedImage({
        name: bundle?.name || (bundle?.id ? `${jobId}-${bundle.id}.image` : ""),
        webUri: bundle?.webUri || bundle?.url,
        fileId: bundle?.fileId,
      });
    }
    for (const segment of Array.isArray(job.segments) ? job.segments : []) {
      addProtectedImage({
        name: segmentNameFor(job.id, segment),
        webUri: segment?.webUri,
        fileId: segment?.fileId,
      });
    }
    const cover = covers.get(jobId);
    if (cover) {
      addProtectedImage({
        name: cover.imageName || cover.name || "",
        webUri: cover.webUri,
        fileId: cover.fileId,
      });
    }
  };

  for (const job of jobs) {
    if (!job?.id) continue;
    if (isAdSiteJob(job)) {
      adsiteJobs.push({ id: job.id, name: job.name || job.id, owner: job.owner || null, status: job.status || null });
      protectJob(job);
      continue;
    }
    const segments = Array.isArray(job.segments) ? job.segments : [];
    const classicSegments = segments.filter(
      (segment) => segment && !segment.bundle && segment.storage !== "adsite"
    );
    if (classicSegments.length === 0) continue;

    if (isActiveJob(job)) {
      skippedActive.push({ id: job.id, name: job.name || job.id, owner: job.owner || null, status: job.status || null });
      protectJob(job);
      continue;
    }

    const jobId = String(job.id).toLowerCase();
    targets.jobIds.add(jobId);
    const jobImageKeys = [];
    const addImage = (kind, { name, webUri, fileId }) => {
      const normalizedWebUri = imageWebUri(webUri);
      const normalizedName = normalizeImageName(name);
      if (!normalizedName && !normalizedWebUri && !fileId) return;
      if (normalizedName) targets.names.add(normalizedName);
      if (normalizedWebUri) targets.webUris.add(normalizedWebUri);
      const key = normalizedWebUri
        ? `u:${normalizedWebUri}`
        : fileId != null && String(fileId)
          ? `f:${String(fileId)}`
          : `n:${normalizedName}`;
      if (seenImages.has(key)) return;
      seenImages.add(key);
      const record = {
        jobId,
        kind,
        name: String(name || "").trim(),
        webUri: String(webUri || "").trim(),
        normalizedWebUri,
        fileId: fileId != null && String(fileId) ? String(fileId) : null,
      };
      images.push(record);
      jobImageKeys.push(key);
    };

    for (const segment of classicSegments) {
      addImage("segment", {
        name: segmentNameFor(job.id, segment),
        webUri: segment.webUri,
        fileId: segment.fileId,
      });
    }
    const cover = covers.get(jobId);
    if (cover) {
      addImage("cover", {
        name: cover.imageName || cover.name || "",
        webUri: cover.webUri,
        fileId: cover.fileId,
      });
    }

    legacyJobs.push({
      id: job.id,
      name: job.name || job.id,
      owner: job.owner || null,
      status: job.status || null,
      createdAt: job.createdAt || null,
      segmentCount: classicSegments.length,
      imageCount: jobImageKeys.length,
    });
  }

  legacyJobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return {
    jobs: legacyJobs,
    mediaCount: legacyJobs.length,
    images,
    imageCount: images.length,
    segmentCount: images.filter((image) => image.kind === "segment").length,
    coverCount: images.filter((image) => image.kind === "cover").length,
    skippedActive,
    activeCount: skippedActive.length,
    adsiteJobs,
    adsiteCount: adsiteJobs.length,
    targets,
    protected: protectedSets,
  };
}

function isProtectedCreativeImage(image, local) {
  if (!image) return false;
  const webUri = imageWebUri(image.webUri);
  if (webUri && local.protected.webUris.has(webUri)) return true;
  const name = normalizeImageName(image.name);
  if (name && local.protected.names.has(name)) return true;
  const rawName = String(image.name || "").toLowerCase();
  for (const jobId of local.protected.jobIds) {
    if (rawName.startsWith(`${jobId}-`) || name.startsWith(`${jobId}-`)) return true;
  }
  return false;
}

function isLegacyCreativeMatch(image, local) {
  if (!image || isProtectedCreativeImage(image, local)) return false;
  const webUri = imageWebUri(image.webUri);
  if (webUri && local.targets.webUris.has(webUri)) return true;
  const name = normalizeImageName(image.name);
  if (name && local.targets.names.has(name)) return true;
  for (const jobId of local.targets.jobIds) {
    if (name.startsWith(`${jobId}-`)) return true;
  }
  return false;
}

function sanitizeErrorText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

// Inventaire affiché avant la confirmation. Avec includeCreative=false, aucune
// requête Ads Manager n'est faite (compteurs locaux seulement).
export async function buildLegacyCleanupInventory({ includeCreative = true } = {}) {
  const local = analyzeLocalLegacy();
  const adsStatus = adsManagerCleanupConfig();
  const creative = {
    configured: adsStatus.configured,
    available: false,
    pending: Boolean(includeCreative && false),
    missing: adsStatus.missing,
    error: null,
    total: null,
    protected: null,
    legacyMatches: null,
    wipeTargets: null,
    pagesRead: 0,
    truncated: false,
    listedAt: null,
  };

  if (!includeCreative) {
    creative.pending = true;
  } else if (!adsStatus.configured) {
    creative.pending = false;
    creative.error = `Session Ads Manager non configurée : ${adsStatus.missing.join(", ")} manquant(s).`;
    creative.total = 0;
    creative.protected = 0;
    creative.legacyMatches = 0;
    creative.wipeTargets = 0;
  } else {
    try {
      const listed = await listAdSiteCreativeLibrary();
      creative.available = true;
      creative.pending = false;
      creative.pagesRead = listed.pagesRead;
      creative.truncated = Boolean(listed.truncated);
      creative.listedAt = Date.now();
      let protectedCount = 0;
      let legacyMatches = 0;
      for (const image of listed.images) {
        if (isProtectedCreativeImage(image, local)) protectedCount += 1;
        else if (isLegacyCreativeMatch(image, local)) legacyMatches += 1;
      }
      creative.total = listed.images.length;
      creative.protected = protectedCount;
      creative.legacyMatches = legacyMatches;
      creative.wipeTargets = Math.max(0, listed.images.length - protectedCount);
    } catch (err) {
      creative.available = false;
      creative.pending = false;
      creative.error = sanitizeErrorText(err?.message || "Lecture de la Creative Library impossible.");
      creative.total = null;
      creative.protected = null;
      creative.legacyMatches = null;
      creative.wipeTargets = null;
    }
  }

  return {
    ok: true,
    generatedAt: Date.now(),
    config: {
      adsConfigured: adsStatus.configured,
      adsMissing: adsStatus.missing,
      classicConfigured: Boolean(config.tiktokConfigured),
    },
    legacy: {
      mediaCount: local.mediaCount,
      segmentCount: local.segmentCount,
      coverCount: local.coverCount,
      imageCount: local.imageCount,
      activeCount: local.activeCount,
      adsiteCount: local.adsiteCount,
      media: local.jobs.slice(0, 50),
      activeMedia: local.skippedActive.slice(0, 20),
    },
    creativeLibrary: creative,
    counts: {
      media: local.mediaCount,
      segments: local.segmentCount,
      images: local.imageCount,
      activeMedia: local.activeCount,
      adsiteMedia: local.adsiteCount,
      creativeTotal: creative.total,
      creativeProtected: creative.protected,
      creativeLegacy: creative.legacyMatches,
      creativeWipe: creative.wipeTargets,
    },
  };
}

// ---------- État et journal du dernier nettoyage ----------

function emptyProgress() {
  return {
    mediaTotal: 0,
    mediaDone: 0,
    mediaFailed: 0,
    mediaSkipped: 0,
    creativeListed: 0,
    creativeListTotal: null,
    creativeTotal: 0,
    creativeDone: 0,
    creativeFailed: 0,
    creativeSkippedProtected: 0,
    classicTotal: 0,
    classicDone: 0,
    classicFailed: 0,
    classicUnresolved: 0,
    skippedActive: 0,
    skippedAdSite: 0,
  };
}

function emptyState() {
  return {
    running: false,
    mode: null,
    phase: "idle",
    startedAt: null,
    finishedAt: null,
    progress: emptyProgress(),
    log: [],
    result: null,
    error: null,
  };
}

let state = null;
let stateLoaded = false;

function loadStateFromDisk() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (!raw || typeof raw !== "object") throw new Error("état illisible");
    state = {
      ...emptyState(),
      ...raw,
      progress: { ...emptyProgress(), ...(raw.progress || {}) },
      log: Array.isArray(raw.log) ? raw.log.slice(-MAX_LOG_LINES) : [],
      running: false,
      phase: raw.running ? "error" : raw.phase || "idle",
    };
    if (raw.running) {
      state.error = "Nettoyage interrompu par un redémarrage du serveur.";
    }
  } catch {
    state = emptyState();
  }
}

function snapshot() {
  loadStateFromDisk();
  return JSON.parse(JSON.stringify(state));
}

async function persistState() {
  try {
    await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tmp, STATE_FILE);
  } catch (err) {
    console.warn(`[legacy-cleanup] écriture du journal impossible : ${err.message}`);
  }
}

function addLog(level, text) {
  loadStateFromDisk();
  const message = String(text || "").trim();
  if (!message) return;
  state.log.push({ at: Date.now(), level, text: message });
  if (state.log.length > MAX_LOG_LINES) {
    state.log.splice(0, state.log.length - MAX_LOG_LINES);
  }
  if (level === "error") console.error(`[legacy-cleanup] ${message}`);
  else if (level === "warn") console.warn(`[legacy-cleanup] ${message}`);
  else console.log(`[legacy-cleanup] ${message}`);
}

export function getLegacyCleanupState() {
  return snapshot();
}

function makeRunError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Démarre un nettoyage en arrière-plan (une seule exécution à la fois). Renvoie
// immédiatement l'état pour que l'interface suive la progression par sondage.
export async function startLegacyCleanup({ mode, hooks = {} } = {}) {
  loadStateFromDisk();
  if (mode !== "full" && mode !== "library") {
    throw makeRunError("Mode de nettoyage invalide (full ou library attendu).", 400);
  }
  if (state.running) {
    throw makeRunError("Un nettoyage est déjà en cours. Attendez la fin avant de relancer.", 409);
  }
  state = {
    ...emptyState(),
    running: true,
    mode,
    phase: "preparing",
    startedAt: Date.now(),
  };
  addLog(
    "info",
    mode === "full"
      ? "Nettoyage complet demandé : anciens médias tk-cdn et images TikTok associées."
      : "Vidage de la Creative Library TikTok Ads demandé (sans toucher à tk-cdn)."
  );
  // Démarre la tâche au tour suivant : la réponse HTTP renvoie toujours un
  // état « en cours » que l'interface suit ensuite par sondage.
  setTimeout(() => {
    runTask(mode, hooks).catch(async (err) => {
      loadStateFromDisk();
      state.running = false;
      state.finishedAt = Date.now();
      state.phase = "error";
      state.error = sanitizeErrorText(err?.message || "Nettoyage interrompu.");
      addLog("error", `Nettoyage interrompu : ${state.error}`);
      state.result = {
        mode,
        error: state.error,
        progress: { ...state.progress },
      };
      await persistState();
    });
  }, 0);
  return snapshot();
}

function chunkList(list, size) {
  const chunks = [];
  const step = Math.max(1, Number(size) || 1);
  for (let index = 0; index < list.length; index += step) {
    chunks.push(list.slice(index, index + step));
  }
  return chunks;
}

async function runTask(mode, hooks) {
  loadStateFromDisk();
  const failures = [];
  const addFailure = (failure) => {
    if (failures.length < MAX_FAILURES) failures.push(failure);
  };

  const local = analyzeLocalLegacy();
  state.phase = "inventory";
  state.progress.mediaTotal = mode === "full" ? local.mediaCount : 0;
  state.progress.skippedActive = local.activeCount;
  state.progress.skippedAdSite = local.adsiteCount;
  addLog(
    "info",
    `Inventaire local : ${local.mediaCount} ancien(s) média(s) supprimable(s), ${local.segmentCount} segment(s) et ${local.coverCount} couverture(s) d'images anciennes ; ${local.activeCount} conversion(s) en cours protégée(s), ${local.adsiteCount} contenu(s) ad-site protégé(s).`
  );
  if (local.skippedActive.length > 0) {
    addLog(
      "warn",
      `Conversions en cours ignorées : ${local.skippedActive
        .slice(0, 20)
        .map((job) => job.id)
        .join(", ")}${local.skippedActive.length > 20 ? "…" : ""}`
    );
  }

  const adsStatus = adsManagerCleanupConfig();
  let creativeList = null;
  let creativeError = null;
  if (mode === "library" && !adsStatus.configured) {
    throw new Error(
      `Impossible de vider la Creative Library : ${adsStatus.missing.join(", ")} manquant(s).`
    );
  }
  if (!adsStatus.configured) {
    creativeError = `Session Ads Manager non configurée : ${adsStatus.missing.join(", ")} manquant(s).`;
    addLog(
      "warn",
      `${creativeError} La suppression des images de la Creative Library TikTok Ads est ignorée.`
    );
  } else {
    state.phase = "listing-creative";
    addLog(
      "info",
      "Lecture lente de la Creative Library TikTok Ads (pagination par petites pages, pause entre les pages)…"
    );
    try {
      creativeList = await listAdSiteCreativeLibrary({
        onPage: ({ pagesRead, total, fetched }) => {
          state.progress.creativeListed = fetched;
          state.progress.creativeListTotal = total;
          if (pagesRead === 1) {
            addLog(
              "info",
              `Creative Library : page 1 lue (${fetched} image(s)${total !== null ? ` sur ${total}` : ""}).`
            );
          } else if (pagesRead % 10 === 0) {
            addLog("info", `Creative Library : ${pagesRead} pages lues (${fetched} image(s)).`);
          }
        },
      });
      addLog(
        "info",
        `Creative Library TikTok Ads : ${creativeList.images.length} image(s) lue(s) en ${creativeList.pagesRead} page(s)${
          creativeList.truncated ? " (liste incomplète : limite de pages atteinte)" : ""
        }.`
      );
    } catch (err) {
      creativeError = sanitizeErrorText(err?.message || "Lecture de la Creative Library impossible.");
      addLog("error", `Lecture de la Creative Library impossible : ${creativeError}`);
      if (mode === "library") throw err;
      creativeList = null;
    }
  }

  let creativeTargets = [];
  if (creativeList) {
    const protectedCount = creativeList.images.filter((image) => isProtectedCreativeImage(image, local)).length;
    const legacyMatched = creativeList.images.filter((image) => isLegacyCreativeMatch(image, local));
    creativeTargets =
      mode === "library"
        ? creativeList.images.filter((image) => !isProtectedCreativeImage(image, local))
        : legacyMatched;
    state.progress.creativeTotal = creativeTargets.length;
    state.progress.creativeSkippedProtected = protectedCount;
    if (mode === "library") {
      addLog(
        "info",
        `Images à vider dans la Creative Library : ${creativeTargets.length} (${protectedCount} image(s) ad-site ou en cours protégée(s) ignorée(s)).`
      );
    } else {
      const unrelated = Math.max(0, creativeList.images.length - protectedCount - legacyMatched.length);
      addLog(
        "info",
        `Images de la Creative Library correspondant aux anciens médias : ${creativeTargets.length} (${protectedCount} protégée(s) ad-site, ${unrelated} autre(s) non concernée(s)).`
      );
    }
  }

  // ---- Phase 1 : suppression des images de la Creative Library TikTok Ads ----
  if (creativeTargets.length > 0) {
    state.phase = "creative-delete";
    const ads = config.tiktok?.adSite || {};
    const batchSize = Math.max(1, Number(ads.deleteBatchSize) || 10);
    const delayMs = Math.max(0, Number(ads.deleteDelayMs) || 0);
    const batches = chunkList(creativeTargets, batchSize);
    addLog(
      "info",
      `Suppression de ${creativeTargets.length} image(s) dans la Creative Library TikTok Ads par lots de ${batchSize}${
        delayMs > 0 ? `, pause de ${Math.round(delayMs / 100) / 10} s entre les lots` : ""
      }…`
    );
    let aborted = false;
    let abortReason = null;
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex];
      if (aborted) break;
      addLog(
        "info",
        `Creative Library — lot ${batchIndex + 1}/${batches.length} : ${batch.length} image(s) (${state.progress.creativeDone}/${state.progress.creativeTotal} faites)…`
      );
      let batchDeleted = false;
      try {
        await deleteAdSiteCreativeBatch(batch.map((image) => image.id));
        batchDeleted = true;
      } catch (err) {
        const errorText = sanitizeErrorText(err?.message || "suppression refusée");
        if (err?.session || err?.rateLimited) {
          aborted = true;
          abortReason = errorText;
          addLog(
            "error",
            `Creative Library — arrêt du lot ${batchIndex + 1} : ${errorText}`
          );
          for (const image of batch) {
            state.progress.creativeFailed += 1;
            addFailure({ stage: "creative", id: image.id, name: image.name, error: errorText });
          }
        } else {
          addLog(
            "warn",
            `Creative Library — lot ${batchIndex + 1} refusé (${errorText}) : nouvel essai image par image…`
          );
          for (const image of batch) {
            if (aborted) {
              state.progress.creativeFailed += 1;
              addFailure({ stage: "creative", id: image.id, name: image.name, error: abortReason || errorText });
              continue;
            }
            try {
              await deleteAdSiteCreativeBatch([image.id]);
              state.progress.creativeDone += 1;
            } catch (oneErr) {
              const oneText = sanitizeErrorText(oneErr?.message || "suppression refusée");
              state.progress.creativeFailed += 1;
              addFailure({ stage: "creative", id: image.id, name: image.name, error: oneText });
              addLog(
                "error",
                `Creative Library — image ${image.name || image.id} non supprimée : ${oneText}`
              );
              if (oneErr?.session || oneErr?.rateLimited) {
                aborted = true;
                abortReason = oneText;
              }
            }
            if (delayMs > 0 && !aborted) await sleep(delayMs);
          }
        }
      }
      if (batchDeleted) {
        state.progress.creativeDone += batch.length;
        addLog(
          "info",
          `Creative Library — lot ${batchIndex + 1}/${batches.length} supprimé (${state.progress.creativeDone}/${state.progress.creativeTotal}).`
        );
      }
      if (aborted) {
        addLog(
          "error",
          `Creative Library — suppression interrompue : ${abortReason || "erreur TikTok"}. Les images restantes ne sont pas supprimées.`
        );
        break;
      }
      if (delayMs > 0 && batchIndex < batches.length - 1) await sleep(delayMs);
    }
    const remaining =
      state.progress.creativeTotal - state.progress.creativeDone - state.progress.creativeFailed;
    if (remaining > 0) {
      state.progress.creativeFailed += remaining;
      addFailure({
        stage: "creative",
        error: `${remaining} image(s) non traitée(s) après l'arrêt : ${abortReason || "erreur TikTok"}`,
      });
      addLog("error", `${remaining} image(s) de la Creative Library non traitée(s) (arrêt).`);
    }
  } else if (creativeList) {
    addLog(
      "info",
      mode === "library"
        ? "Creative Library : aucune image à supprimer (bibliothèque vide ou entièrement protégée)."
        : "Creative Library : aucune image ne correspond aux anciens médias."
    );
  }

  // ---- Phase 2 : images de la bibliothèque TikTok classique (Business) ----
  let classicDeletedIds = [];
  if (mode === "full" && local.imageCount > 0) {
    state.phase = "resolving-classic";
    const knownFileIds = new Set();
    for (const image of local.images) {
      if (image.fileId) knownFileIds.add(String(image.fileId));
    }
    const unresolved = local.images.filter((image) => !image.fileId && (image.webUri || image.name));
    if (unresolved.length > 0 && config.tiktokConfigured) {
      addLog(
        "info",
        `Recherche de ${unresolved.length} image(s) ancienne(s) dans la bibliothèque TikTok classique…`
      );
      try {
        const lookup = await lookupLibraryImages({
          names: unresolved.map((image) => image.name).filter(Boolean),
          webUris: unresolved.map((image) => image.webUri).filter(Boolean),
          timeoutMs: Math.max(Number(config.tiktokScanTimeoutMs) || 15000, 30_000),
        });
        const byWebUri = new Map();
        const byName = new Map();
        for (const found of Array.isArray(lookup.images) ? lookup.images : []) {
          if (!found?.fileId) continue;
          if (found.webUri) byWebUri.set(imageWebUri(found.webUri), String(found.fileId));
          if (found.name) byName.set(normalizeImageName(found.name), String(found.fileId));
        }
        let resolvedCount = 0;
        for (const image of unresolved) {
          const fileId =
            (image.normalizedWebUri && byWebUri.get(image.normalizedWebUri)) ||
            (image.name && byName.get(normalizeImageName(image.name))) ||
            null;
          if (fileId) {
            image.fileId = fileId;
            knownFileIds.add(fileId);
            resolvedCount += 1;
          }
        }
        addLog(
          "info",
          `Bibliothèque classique : ${resolvedCount}/${unresolved.length} image(s) retrouvée(s) par nom ou web_uri (${lookup.scannedPages || 0} page(s) lues).`
        );
      } catch (err) {
        addLog(
          "warn",
          `Recherche dans la bibliothèque classique impossible : ${sanitizeErrorText(err?.message || err)}`
        );
      }
    }
    const classicFileIds = [...knownFileIds].filter(
      (fileId) => !local.protected.fileIds.has(String(fileId))
    );
    state.progress.classicUnresolved = local.images.filter((image) => !image.fileId).length;
    state.progress.classicTotal = classicFileIds.length;
    if (!config.tiktokConfigured && classicFileIds.length > 0) {
      addLog(
        "warn",
        "TikTok Business non configuré (TIKTOK_ORG_ID/TIKTOK_COOKIE) : les images de la bibliothèque classique ne sont pas supprimées."
      );
    } else if (classicFileIds.length > 0) {
      state.phase = "classic-delete";
      addLog(
        "info",
        `Suppression de ${classicFileIds.length} image(s) dans la bibliothèque TikTok classique (Business)…`
      );
      const chunks = chunkList(classicFileIds, CLASSIC_DELETE_CHUNK);
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index];
        let results = null;
        try {
          results = await deleteImages(chunk);
        } catch (err) {
          const errorText = sanitizeErrorText(err?.message || "suppression refusée");
          addLog("error", `Bibliothèque classique — lot ${index + 1}/${chunks.length} refusé : ${errorText}`);
          state.progress.classicFailed += chunk.length;
          for (const fileId of chunk) addFailure({ stage: "classic", fileId, error: errorText });
          continue;
        }
        for (const result of Array.isArray(results) ? results : []) {
          if (result.ok) {
            state.progress.classicDone += 1;
            classicDeletedIds.push(String(result.fileId));
          } else {
            state.progress.classicFailed += 1;
            addFailure({
              stage: "classic",
              fileId: result.fileId,
              error: sanitizeErrorText(result.error || "suppression refusée"),
            });
          }
        }
        if (index === 0 || (index + 1) % 5 === 0 || index === chunks.length - 1) {
          addLog(
            "info",
            `Bibliothèque classique — ${state.progress.classicDone}/${state.progress.classicTotal} image(s) supprimée(s)${state.progress.classicFailed ? `, ${state.progress.classicFailed} échec(s)` : ""}.`
          );
        }
        if (index < chunks.length - 1) await sleep(100);
      }
      if (classicDeletedIds.length > 0) {
        hooks.rememberDeleted?.({ fileIds: classicDeletedIds });
        const webUris = local.images.map((image) => image.webUri).filter(Boolean);
        if (webUris.length > 0) invalidateImageUrls(webUris);
      }
    } else {
      addLog("info", "Bibliothèque classique : aucune image à supprimer.");
    }
  }

  // ---- Phase 3 : suppression des anciens contenus dans tk-cdn ----
  if (mode === "full" && local.jobs.length > 0) {
    state.phase = "local-delete";
    addLog(
      "info",
      `Suppression de ${local.jobs.length} ancien(s) média(s) dans tk-cdn (contenus, fiches et fichiers locaux)…`
    );
    for (const legacyJob of local.jobs) {
      const id = legacyJob.id;
      try {
        const current = getJob(id);
        if (current && (isAdSiteJob(current) || isActiveJob(current))) {
          state.progress.mediaSkipped += 1;
          addLog(
            "warn",
            `Média ${legacyJob.name || id} ignoré : il utilise maintenant le stockage ad-site ou un traitement est en cours.`
          );
          continue;
        }
        removeJob(id);
        removeMediaItemEverywhere(id);
        await fsp.rm(path.join(config.outputsDir, id), { recursive: true, force: true });
        state.progress.mediaDone += 1;
        const jobFileIds = local.images
          .filter((image) => image.jobId === id && image.fileId)
          .map((image) => String(image.fileId));
        hooks.rememberDeleted?.({ fileIds: jobFileIds, prefix: `${id}-seg_` });
        addLog(
          "info",
          `Média « ${legacyJob.name || id} » supprimé de tk-cdn (${state.progress.mediaDone}/${state.progress.mediaTotal}).`
        );
      } catch (err) {
        state.progress.mediaFailed += 1;
        const errorText = sanitizeErrorText(err?.message || "suppression impossible");
        addFailure({ stage: "local", id, name: legacyJob.name, error: errorText });
        addLog("error", `Média « ${legacyJob.name || id} » non supprimé : ${errorText}`);
      }
    }
  }

  if (mode === "full" && (classicDeletedIds.length > 0 || creativeTargets.length > 0)) {
    try {
      invalidateLibraryCache();
      if (classicDeletedIds.length > 0) void refreshLibraryInBackground();
    } catch {
      // rafraîchissement facultatif
    }
  }

  state.phase = "done";
  state.running = false;
  state.finishedAt = Date.now();
  state.error = null;
  const summary =
    mode === "full"
      ? `${state.progress.mediaDone} média(s) tk-cdn supprimé(s)${state.progress.mediaFailed ? `, ${state.progress.mediaFailed} échec(s)` : ""} ; ${state.progress.creativeDone} image(s) Creative Library supprimée(s)${state.progress.creativeFailed ? `, ${state.progress.creativeFailed} échec(s)` : ""} ; ${state.progress.classicDone} image(s) classique(s) supprimée(s)${state.progress.classicFailed ? `, ${state.progress.classicFailed} échec(s)` : ""}.`
      : `${state.progress.creativeDone} image(s) supprimée(s) de la Creative Library${state.progress.creativeFailed ? `, ${state.progress.creativeFailed} échec(s)` : ""}.`;
  state.result = {
    mode,
    mediaDeleted: state.progress.mediaDone,
    mediaFailed: state.progress.mediaFailed,
    mediaSkipped: state.progress.mediaSkipped,
    creativeDeleted: state.progress.creativeDone,
    creativeFailed: state.progress.creativeFailed,
    creativeSkippedProtected: state.progress.creativeSkippedProtected,
    creativeError,
    classicDeleted: state.progress.classicDone,
    classicFailed: state.progress.classicFailed,
    classicUnresolved: state.progress.classicUnresolved,
    skippedActive: state.progress.skippedActive,
    skippedAdSite: state.progress.skippedAdSite,
    failures: failures.slice(0, MAX_FAILURES),
    failuresTotal: failures.length,
    progress: { ...state.progress },
    summary,
  };
  addLog("info", `Nettoyage terminé : ${summary}`);
  await persistState();
  hooks.onFinished?.(snapshot());
}
