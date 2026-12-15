// Traitement d'une vidéo : conversion HLS AES-128, camouflage PNG, envoi TikTok.
import { randomBytes, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { runFfmpeg } from "./ffmpeg.js";
import { createJob, getJob, saveJob, updateJob } from "./jobs.js";
import { embedSegment } from "./png.js";
import { listLibrary, uploadPng } from "./tiktok.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;

export async function startJob(inputPath, segDuration, meta = {}) {
  const id = randomUUID();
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
    console.error(`[job ${id}]`, err);
    updateJob(id, { status: "error", error: err.message || String(err) });
    await saveJob(getJob(id) || job).catch(() => {});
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

async function runJob(job, jobDir, inputPath, segDuration) {
  try {
    updateJob(job.id, { status: "converting" });
    await saveJob(job).catch(() => {});

    const playlistPath = path.join(jobDir, "master.m3u8");

    await runFfmpeg([
      "-y",
      "-i", inputPath,
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "main",
      "-crf", "21",
      "-pix_fmt", "yuv420p",
      "-force_key_frames", `expr:gte(t,n_forced*${segDuration})`,
      "-sc_threshold", "0",
      "-c:a", "aac",
      "-b:a", "128k",
      "-ac", "2",
      "-hls_time", String(segDuration),
      "-hls_playlist_type", "vod",
      "-hls_segment_filename", path.join(jobDir, "seg_%05d.ts"),
      "-hls_key_info_file", path.join(jobDir, "enc.keyinfo"),
      "-hls_flags", "independent_segments",
      "-progress", "pipe:1",
      "-nostats",
      playlistPath,
    ]);

    const segments = (await fsp.readdir(jobDir))
      .filter((name) => SEGMENT_RE.test(name))
      .sort();
    if (segments.length === 0) throw new Error("FFmpeg n'a produit aucun segment.");

    const duration = await readPlaylistDuration(playlistPath);
    updateJob(job.id, { status: "uploading", segmentsTotal: segments.length, duration });

    // Tableau partagé : mis à jour au fil de l'eau pour que la suppression
    // connaisse les segments déjà envoyés même si le traitement échoue.
    const uploaded = [];
    updateJob(job.id, { segments: uploaded });
    for (const segment of segments) {
      const tsPath = path.join(jobDir, segment);
      const png = embedSegment(await fsp.readFile(tsPath));
      const name = `${job.id}-${segment.replace(/\.ts$/, "")}`;

      const webUri = await uploadPng(png, name);
      uploaded.push({ segment, name, webUri });
      await fsp.rm(tsPath, { force: true });

      updateJob(job.id, { segmentsUploaded: uploaded.length });
    }

    await attachFileIds(job);

    // La playlist garde les noms de segments ; les URLs signées sont ajoutées
    // au moment où le serveur la sert (elles expirent au bout d'environ 24 h).
    const playerUrl = `/player.html?job=${job.id}`;
    updateJob(job.id, { status: "done", playerUrl, segments: uploaded, duration });

    // Métadonnées persistantes pour retrouver la vidéo après un redémarrage.
    await saveJob(job);
  } finally {
    await fsp.rm(inputPath, { force: true });
  }
}
