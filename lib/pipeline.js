// Traitement d'une vidéo : conversion HLS AES-128, camouflage PNG, envoi TikTok.
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { runFfmpeg } from "./ffmpeg.js";
import { createJob, getJob, saveJob, updateJob, UUID_RE } from "./jobs.js";
import { embedSegment } from "./png.js";
import { listLibrary, uploadPng } from "./tiktok.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;

function countGeneratedSegments(jobDir) {
  try {
    let count = 0;
    for (const name of fs.readdirSync(jobDir)) {
      if (SEGMENT_RE.test(name)) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

async function failJob(job, err) {
  const message = err?.userMessage || err?.message || String(err);
  console.error(`[job ${job.id}] ${message}`);
  if (err?.detail) console.error(String(err.detail).slice(-1500));
  updateJob(job.id, {
    status: "error",
    stage: "error",
    error: message,
    finishedAt: Date.now(),
  });
  await saveJob(getJob(job.id) || job).catch(() => {});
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
  await fsp.mkdir(jobDir, { recursive: true });

  const key = randomBytes(16);
  const token = randomBytes(16).toString("base64url");
  const keyPath = path.join(jobDir, "enc.key");
  await fsp.writeFile(keyPath, key);

  // Fichier lu par FFmpeg : URL de la clé, chemin local de la clé.
  const keyInfoPath = path.join(jobDir, "enc.keyinfo");
  await fsp.writeFile(keyInfoPath, `/key/${id}?k=${token}\n${keyPath}\n`);

  const job = createJob(id, token);
  updateJob(id, {
    name: meta.name || null,
    size: Number.isFinite(meta.size) ? meta.size : null,
    segDuration,
  });
  await saveJob(job).catch((err) => console.warn(`[job ${id}] snapshot initial :`, err.message));

  runJob(job, jobDir, inputPath, segDuration).catch(async (err) => {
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

async function runJob(job, jobDir, inputPath, segDuration) {
  try {
    updateJob(job.id, {
      status: "converting",
      stage: "converting",
      convertStartedAt: Date.now(),
      convertOutTime: 0,
      convertSpeed: null,
      segmentsGenerated: 0,
    });
    await persist(job, "conversion");

    const playlistPath = path.join(jobDir, "master.m3u8");

    await runFfmpeg(
      [
        "-y",
        "-i",
        inputPath,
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
      }
    );

    const segments = (await fsp.readdir(jobDir))
      .filter((name) => SEGMENT_RE.test(name))
      .sort();
    if (segments.length === 0) throw new Error("FFmpeg n'a produit aucun segment.");

    const duration = (await readPlaylistDuration(playlistPath)) || job.convertDuration || null;
    updateJob(job.id, {
      status: "uploading",
      stage: "uploading",
      segmentsTotal: segments.length,
      segmentsGenerated: segments.length,
      segmentsUploaded: 0,
      duration,
      convertOutTime: job.convertDuration || duration || job.convertOutTime,
      convertSpeed: null,
      uploadStartedAt: Date.now(),
    });

    // Tableau partagé : mis à jour au fil de l'eau pour que la suppression
    // connaisse les segments déjà envoyés même si le traitement échoue.
    const uploaded = [];
    updateJob(job.id, { segments: uploaded });
    await persist(job, "début envoi");

    for (const segment of segments) {
      const tsPath = path.join(jobDir, segment);
      const png = embedSegment(await fsp.readFile(tsPath));
      const name = `${job.id}-${segment.replace(/\.ts$/, "")}`;

      const webUri = await uploadPng(png, name);
      uploaded.push({ segment, name, webUri });
      await fsp.rm(tsPath, { force: true });

      updateJob(job.id, { segmentsUploaded: uploaded.length });
    }

    updateJob(job.id, {
      status: "finalizing",
      stage: "finalizing",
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
      duration,
      finishedAt: Date.now(),
    });

    // Métadonnées persistantes pour retrouver la vidéo après un redémarrage.
    await persist(job, "finale");
  } finally {
    await fsp.rm(inputPath, { force: true });
  }
}
