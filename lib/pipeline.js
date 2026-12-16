// Traitement d'une vidéo : conversion HLS AES-128, camouflage PNG, envoi TikTok.
// En cas d'échec d'envoi, les segments chiffrés et la liste des segments déjà
// envoyés restent sur le disque pour permettre une reprise depuis Contenus.
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import {
  checkDiskSpace,
  DiskSpaceError,
  estimateVideoBytes,
  formatDiskSpaceError,
  getFreeBytes,
  RUNTIME_RESERVE_BYTES,
} from "./disk.js";
import { sendContentToDropbox } from "./dropbox.js";
import { runFfmpeg } from "./ffmpeg.js";
import { createJob, getJob, saveJob, updateJob, UUID_RE } from "./jobs.js";
import { embedSegment } from "./png.js";
import { deleteImages, listLibrary, uploadPng } from "./tiktok.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Contenus en cours de reprise (verrou court avant le passage en statut actif).
const resumingJobs = new Set();

function listLocalSegments(jobDir) {
  try {
    return fs.readdirSync(jobDir).filter((name) => SEGMENT_RE.test(name)).sort();
  } catch {
    return [];
  }
}

function countGeneratedSegments(jobDir) {
  return listLocalSegments(jobDir).length;
}

// Pause entre deux images : plus longue pour les gros contenus, afin de
// laisser TikTok digérer les envois et d'éviter les erreurs 10009.
function interSegmentDelayMs(total) {
  if (total >= 60) return 600;
  if (total >= 20) return 350;
  return 150;
}

function resumeError(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function fileSize(filePath) {
  try {
    return (await fsp.stat(filePath)).size;
  } catch {
    return null;
  }
}

// Retire les segments et la playlist d'une conversion arrêtée (disque plein).
// La vidéo d'origine, enc.key et job.json restent pour pouvoir reprendre.
async function removeConversionArtifacts(jobDir) {
  try {
    const names = await fsp.readdir(jobDir);
    for (const name of names) {
      if (SEGMENT_RE.test(name) || name === "master.m3u8" || name === "enc.keyinfo") {
        await fsp.rm(path.join(jobDir, name), { force: true }).catch(() => {});
      }
    }
  } catch {
    // dossier déjà absent ou illisible
  }
}

async function failJob(job, err) {
  const rawBase = err?.userMessage || err?.message || String(err || "");
  const base = String(rawBase).trim() || "Le traitement a échoué (raison inconnue).";
  const message =
    err?.attempts > 1 && !err?.userMessage
      ? `${base} — échec après ${err.attempts} essais automatiques.`
      : base;
  console.error(`[job ${job.id}] ${message}`);
  if (err?.detail) console.error(String(err.detail).slice(-1500));
  updateJob(job.id, {
    status: "error",
    stage: "error",
    error: message,
    finishedAt: Date.now(),
    retry: null,
  });
  await saveJob(getJob(job.id) || job).catch(() => {});
}

async function moveFile(source, destination) {
  try {
    await fsp.rename(source, destination);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    await fsp.copyFile(source, destination);
    await fsp.rm(source, { force: true });
  }
}

// Crée une clé AES et le fichier keyinfo lus par FFmpeg.
async function prepareKey(jobId, jobDir) {
  const key = randomBytes(16);
  const token = randomBytes(16).toString("base64url");
  const keyPath = path.join(jobDir, "enc.key");
  await fsp.writeFile(keyPath, key);
  const keyInfoPath = path.join(jobDir, "enc.keyinfo");
  await fsp.writeFile(keyInfoPath, `/key/${jobId}?k=${token}\n${keyPath}\n`);
  return token;
}

export async function startJob(inputPath, segDuration, meta = {}, requestedId = null) {
  const candidate =
    typeof requestedId === "string" && UUID_RE.test(requestedId) ? requestedId : null;
  const id =
    candidate &&
    !getJob(candidate) &&
    !fs.existsSync(path.join(config.outputsDir, candidate))
      ? candidate
      : randomUUID();
  const jobDir = path.join(config.outputsDir, id);

  // Contrôle de l'espace disque avant de démarrer : on refuse tout de suite
  // si l'espace estimé (segments + marge) n'est pas disponible. Un suivi en
  // échec avec le message lisible reste visible dans Status et Contenus.
  const inputSize = Number.isFinite(meta.size) ? meta.size : await fileSize(inputPath);
  try {
    await checkDiskSpace(inputSize, { dir: config.outputsDir });
  } catch (err) {
    if (err?.code === "DISK_FULL") {
      await fsp.mkdir(jobDir, { recursive: true });
      const token = randomBytes(16).toString("base64url");
      createJob(id, token);
      updateJob(id, {
        name: meta.name || null,
        size: inputSize,
        segDuration,
        owner: meta.owner || null,
        status: "error",
        stage: "error",
        error: err.userMessage,
        finishedAt: Date.now(),
      });
      await saveJob(getJob(id) || { id }).catch((saveErr) =>
        console.warn(`[job ${id}] suivi refus disque :`, saveErr.message)
      );
      await fsp.rm(inputPath, { force: true }).catch(() => {});
    }
    throw err;
  }

  await fsp.mkdir(jobDir, { recursive: true });

  // La vidéo d'origine est gardée dans le dossier du contenu : elle permet de
  // repartir de zéro si les segments locaux disparaissent avant une reprise.
  const sourcePath = path.join(jobDir, "source");
  await moveFile(inputPath, sourcePath);

  const token = await prepareKey(id, jobDir);
  const job = createJob(id, token);
  updateJob(id, {
    name: meta.name || null,
    size: Number.isFinite(meta.size) ? meta.size : null,
    segDuration,
    owner: meta.owner || null,
  });
  await saveJob(job).catch((err) => console.warn(`[job ${id}] snapshot initial :`, err.message));

  runFreshJob(job, jobDir, segDuration).catch(async (err) => {
    await failJob(job, err);
  });

  return job;
}

// Somme des EXTINF de la playlist : durée finale de la vidéo.
async function readPlaylistDuration(playlistPath) {
  try {
    const content = await fsp.readFile(playlistPath, "utf8");
    let total = 0;
    for (const match of content.matchAll(/#EXTINF:([\d.]+)/g)) {
      total += Number(match[1]) || 0;
    }
    return total > 0 ? Math.round(total * 100) / 100 : null;
  } catch {
    return null;
  }
}

// Associe à chaque segment le file_id TikTok de son image (si déjà listé).
async function attachFileIds(job) {
  if (!job.segments?.length || !config.tiktokConfigured) return;
  try {
    const images = await listLibrary();
    const byName = new Map(images.map((img) => [img.name, img.fileId]));
    for (const segment of job.segments) {
      const fileId = byName.get(segment.name);
      if (fileId) segment.fileId = fileId;
    }
  } catch (err) {
    console.warn(`[job ${job.id}] file_id TikTok non récupérés :`, err.message);
  }
}

async function persist(job, label) {
  await saveJob(job).catch((err) => console.warn(`[job ${job.id}] sauvegarde ${label} :`, err.message));
}

// Une fois la vidéo terminée, seuls master.m3u8, enc.key et job.json restent utiles.
async function cleanupDoneFiles(jobDir) {
  try {
    const names = await fsp.readdir(jobDir);
    for (const name of names) {
      if (SEGMENT_RE.test(name) || name === "source" || name === "enc.keyinfo") {
        await fsp.rm(path.join(jobDir, name), { force: true }).catch(() => {});
      }
    }
  } catch (err) {
    console.warn(`[pipeline] nettoyage ${jobDir} :`, err.message);
  }
}

async function convertJob(job, jobDir, segDuration) {
  const sourcePath = path.join(jobDir, "source");
  updateJob(job.id, {
    status: "converting",
    stage: "converting",
    error: null,
    finishedAt: null,
    retry: null,
    convertStartedAt: Date.now(),
    convertOutTime: 0,
    convertSpeed: null,
    segmentsGenerated: 0,
    segmentsTotal: 0,
    segmentsUploaded: 0,
    segments: [],
    playerUrl: null,
  });
  await persist(job, "conversion");

  const playlistPath = path.join(jobDir, "master.m3u8");

  // Deuxième vérification juste avant FFmpeg : l'espace libre a pu changer
  // depuis l'envoi de la vidéo.
  const sourceSize =
    (await fileSize(sourcePath)) ?? (Number.isFinite(job.size) ? job.size : null);
  await checkDiskSpace(sourceSize, { dir: jobDir });

  let ffmpegError = null;
  try {
    await runFfmpeg(
      [
        "-y",
        "-i",
        sourcePath,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-profile:v",
        "main",
        "-crf",
        "21",
        "-pix_fmt",
        "yuv420p",
        "-force_key_frames",
        `expr:gte(t,n_forced*${segDuration})`,
        "-sc_threshold",
        "0",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ac",
        "2",
        "-hls_time",
        String(segDuration),
        "-hls_playlist_type",
        "vod",
        "-hls_segment_filename",
        path.join(jobDir, "seg_%05d.ts"),
        "-hls_key_info_file",
        path.join(jobDir, "enc.keyinfo"),
        "-hls_flags",
        "independent_segments",
        "-progress",
        "pipe:1",
        "-nostats",
        playlistPath,
      ],
      {
        onMeta(duration) {
          updateJob(job.id, { convertDuration: duration, duration });
        },
        onProgress({ outTime, speed }) {
          updateJob(job.id, {
            convertOutTime: outTime,
            convertSpeed: speed,
            segmentsGenerated: countGeneratedSegments(jobDir),
          });
        },
        // Surveille l'espace libre pendant l'encodage : si le disque se
        // remplit, FFmpeg est arrêté proprement avec un message clair.
        async shouldStop() {
          const freeBytes = await getFreeBytes(jobDir);
          if (freeBytes == null) return null;
          const current = getJob(job.id) || job;
          const duration = Number(current.convertDuration);
          const outTime = Number(current.convertOutTime) || 0;
          const ratio = duration > 0 ? Math.min(1, outTime / duration) : 0;
          const remainingBytes = sourceSize
            ? Math.ceil(estimateVideoBytes(sourceSize) * (1 - ratio))
            : 0;
          const neededNow = remainingBytes + RUNTIME_RESERVE_BYTES;
          if (freeBytes >= neededNow) return null;
          return new DiskSpaceError(
            formatDiskSpaceError({ freeBytes, neededBytes: neededNow, phase: "during" }),
            { freeBytes, neededBytes: neededNow, phase: "during" }
          );
        },
      }
    );
  } catch (err) {
    ffmpegError = err;
  }

  if (ffmpegError) {
    const isDiskError =
      ffmpegError?.code === "DISK_FULL" ||
      ffmpegError?.code === "ENOSPC" ||
      /no space left|espace disque insuffisant/i.test(String(ffmpegError?.message || ""));
    if (isDiskError) {
      // Libère les segments partiels pour ne pas laisser le disque plein ;
      // la vidéo d'origine, la clé et job.json restent pour « Reprendre ».
      await removeConversionArtifacts(jobDir);
      if (ffmpegError.code === "DISK_FULL") throw ffmpegError;
      const freeBytes = await getFreeBytes(jobDir);
      const message =
        freeBytes != null
          ? formatDiskSpaceError({
              freeBytes,
              neededBytes: RUNTIME_RESERVE_BYTES,
              phase: "during",
            })
          : "Espace disque insuffisant pendant la conversion : la conversion a été arrêtée. Libère de l'espace sur le serveur puis reprends le contenu.";
      throw new DiskSpaceError(message, { freeBytes, phase: "during" });
    }
    throw ffmpegError;
  }

  const segments = listLocalSegments(jobDir);
  if (segments.length === 0) throw new Error("FFmpeg n'a produit aucun segment.");

  const duration = (await readPlaylistDuration(playlistPath)) || job.convertDuration || null;
  updateJob(job.id, {
    status: "uploading",
    stage: "uploading",
    segmentsTotal: segments.length,
    segmentsGenerated: segments.length,
    segmentsUploaded: 0,
    segments: [],
    duration,
    convertOutTime: job.convertDuration || duration || job.convertOutTime,
    convertSpeed: null,
    uploadStartedAt: Date.now(),
    retry: null,
  });
  await persist(job, "début envoi");
  return segments;
}

async function uploadSegmentsAndFinish(job, jobDir, segments) {
  const uploaded = Array.isArray(job.segments) ? job.segments : [];
  const uploadedNames = new Set(
    uploaded.filter((entry) => entry?.segment && entry?.webUri).map((entry) => entry.segment)
  );
  const total = segments.length;
  const delayMs = interSegmentDelayMs(total);

  for (const segment of segments) {
    if (uploadedNames.has(segment)) continue;

    const tsPath = path.join(jobDir, segment);
    let tsBuffer;
    try {
      tsBuffer = await fsp.readFile(tsPath);
    } catch {
      const missing = new Error(
        `Le segment local ${segment} est introuvable : reprise impossible.`
      );
      missing.userMessage = missing.message;
      throw missing;
    }
    const png = embedSegment(tsBuffer);
    const name = `${job.id}-${segment.replace(/\.ts$/, "")}`;

    const webUri = await uploadPng(png, name, {
      onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
        updateJob(job.id, {
          status: "uploading",
          stage: "retrying",
          retry: {
            attempt,
            maxAttempts,
            delayMs: waitMs,
            label,
            code: Number.isFinite(error?.code) ? error.code : null,
            message: error?.message || null,
            segment,
            at: Date.now(),
          },
        });
        await persist(job, "nouvelle tentative");
      },
    });

    uploaded.push({ segment, name, webUri });
    uploadedNames.add(segment);
    updateJob(job.id, {
      status: "uploading",
      stage: "uploading",
      retry: null,
      segments: uploaded,
      segmentsUploaded: uploaded.length,
    });
    await persist(job, "segment envoyé");

    if (total - uploaded.length > 0) await sleep(delayMs);
  }

  updateJob(job.id, {
    status: "finalizing",
    stage: "finalizing",
    retry: null,
    segments: uploaded,
    segmentsUploaded: uploaded.length,
    finalizingStartedAt: Date.now(),
  });
  await persist(job, "finalisation");

  await attachFileIds(job);

  // La playlist garde les noms de segments ; les URLs signées sont ajoutées
  // au moment où le serveur la sert (elles expirent au bout d'environ 24 h).
  const playerUrl = `/player.html?job=${job.id}`;
  updateJob(job.id, {
    status: "done",
    stage: "done",
    playerUrl,
    segments: uploaded,
    duration: job.duration ?? null,
    finishedAt: Date.now(),
    retry: null,
  });

  // Métadonnées persistantes pour retrouver la vidéo après un redémarrage.
  await persist(job, "finale");
}

async function runUploadAndCleanup(job, jobDir, segments) {
  let completed = false;
  try {
    await uploadSegmentsAndFinish(job, jobDir, segments);
    completed = true;
  } finally {
    if (completed) await cleanupDoneFiles(jobDir);
  }
  // Sauvegarde automatique de l'archive sur Dropbox (si configuré).
  // Un échec Dropbox n'enlève jamais le statut « prêt » du contenu.
  if (completed && config.dropboxConfigured) {
    try {
      await sendContentToDropbox(job.id, { automatic: true });
    } catch (err) {
      console.warn(`[job ${job.id}] sauvegarde Dropbox :`, err.message);
    }
  }
}

async function runFreshJob(job, jobDir, segDuration) {
  const segments = await convertJob(job, jobDir, segDuration);
  await runUploadAndCleanup(job, jobDir, segments);
}

// Reprend un contenu en échec depuis Contenus.
// - Si les segments locaux sont complets : l'envoi reprend au premier segment
//   non envoyé, sans refaire la conversion ni renvoyer les segments déjà là.
// - Sinon : les anciens segments TikTok sont retirés et la conversion repart de zéro.
export async function resumeJob(id) {
  const job = getJob(id);
  if (!job) throw resumeError("Contenu introuvable.", 404);
  if (resumingJobs.has(id)) throw resumeError("Reprise déjà en cours pour ce contenu.", 409);
  if (["queued", "converting", "uploading", "finalizing"].includes(job.status)) {
    throw resumeError("Conversion déjà en cours pour ce contenu.", 409);
  }
  if (job.status !== "error") {
    throw resumeError("Seul un contenu en échec peut être repris.", 409);
  }

  resumingJobs.add(id);
  try {
    const jobDir = path.join(config.outputsDir, id);
    if (!fs.existsSync(jobDir)) {
      throw resumeError("Dossier du contenu introuvable : reprise impossible.", 404);
    }

    const segDuration = Number(job.segDuration) || 6;
    const expectedTotal = Number(job.segmentsTotal) || 0;
    const uploaded = (Array.isArray(job.segments) ? job.segments : []).filter(
      (entry) => entry?.segment && entry?.webUri
    );
    const uploadedNames = new Set(uploaded.map((entry) => entry.segment));
    const localSegments = listLocalSegments(jobDir);
    const hasPlaylist = fs.existsSync(path.join(jobDir, "master.m3u8"));
    const hasKey = fs.existsSync(path.join(jobDir, "enc.key"));
    const canContinue =
      expectedTotal > 0 &&
      hasPlaylist &&
      hasKey &&
      localSegments.length === expectedTotal &&
      uploaded.length < expectedTotal;

    if (canContinue) {
      updateJob(id, {
        status: "uploading",
        stage: "uploading",
        error: null,
        finishedAt: null,
        retry: null,
        finalizingStartedAt: null,
        uploadStartedAt: job.uploadStartedAt || Date.now(),
        segments: uploaded,
        segmentsGenerated: expectedTotal,
        segmentsUploaded: uploaded.length,
      });
      const activeJob = getJob(id);
      await saveJob(activeJob);
      resumingJobs.delete(id);

      void runUploadAndCleanup(activeJob, jobDir, localSegments).catch(async (err) => {
        await failJob(activeJob, err);
      });

      return {
        mode: "continue",
        resumedFrom: uploaded.length + 1,
        total: expectedTotal,
        alreadySent: uploaded.length,
      };
    }

    // Segments locaux incomplets ou absents : on repart de zéro avec la vidéo
    // d'origine, après avoir retiré les anciens segments TikTok de ce contenu.
    const sourcePath = path.join(jobDir, "source");
    if (!fs.existsSync(sourcePath)) {
      throw resumeError(
        "Impossible de reprendre : les segments locaux et la vidéo d'origine ne sont plus disponibles. Supprime ce contenu et renvoie la vidéo.",
        409
      );
    }

    const oldUploaded = Array.isArray(job.segments) ? job.segments : [];
    const hadSent =
      oldUploaded.length > 0 ||
      (Number(job.segmentsTotal) > 0 && Number(job.segmentsUploaded) > 0);
    if (hadSent) {
      let library;
      try {
        library = await listLibrary();
      } catch (err) {
        throw resumeError(
          `Impossible de reprendre : nettoyage TikTok impossible (${err.message}).`,
          502
        );
      }
      const prefix = `${id}-seg_`;
      const owned = new Set();
      for (const entry of oldUploaded) {
        if (entry?.fileId) owned.add(String(entry.fileId));
      }
      for (const image of library) {
        if (String(image.name || "").startsWith(prefix)) owned.add(String(image.fileId));
      }
      if (owned.size > 0) {
        const results = await deleteImages([...owned]);
        const failed = results.find((result) => !result.ok);
        if (failed) {
          throw resumeError(
            `Impossible de reprendre : suppression des anciens segments TikTok incomplète (${failed.error}).`,
            502
          );
        }
      }
    }

    for (const name of localSegments) {
      await fsp.rm(path.join(jobDir, name), { force: true });
    }
    await fsp.rm(path.join(jobDir, "master.m3u8"), { force: true });
    await fsp.rm(path.join(jobDir, "enc.keyinfo"), { force: true });

    const token = await prepareKey(id, jobDir);
    updateJob(id, {
      token,
      status: "converting",
      stage: "converting",
      error: null,
      finishedAt: null,
      retry: null,
      segments: [],
      segmentsTotal: 0,
      segmentsGenerated: 0,
      segmentsUploaded: 0,
      convertDuration: null,
      convertOutTime: 0,
      convertSpeed: null,
      duration: null,
      convertStartedAt: Date.now(),
      uploadStartedAt: null,
      finalizingStartedAt: null,
      playerUrl: null,
      restartedAt: Date.now(),
    });
    const activeJob = getJob(id);
    await saveJob(activeJob);
    resumingJobs.delete(id);

    void runFreshJob(activeJob, jobDir, segDuration).catch(async (err) => {
      await failJob(activeJob, err);
    });

    return { mode: "restart", resumedFrom: 1, total: 0, alreadySent: 0 };
  } catch (err) {
    resumingJobs.delete(id);
    throw err;
  }
}
