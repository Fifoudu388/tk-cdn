import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import express from "express";
import multer from "multer";
import { config } from "./lib/config.js";
import { getJob, publicJob } from "./lib/jobs.js";
import { startJob } from "./lib/pipeline.js";
import { deleteImages, listLibrary, resolveImageUrls } from "./lib/tiktok.js";

for (const dir of [config.outputsDir, config.tmpDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const app = express();

const upload = multer({
  dest: config.tmpDir,
  limits: { fileSize: 4 * 1024 * 1024 * 1024, files: 1 }, // 4 Go
});

app.use(express.static(config.publicDir));

// hls.js servi localement (pas de dépendance à un CDN externe pour le lecteur).
app.get("/vendor/hls.min.js", (req, res) => {
  res.sendFile(path.join(config.root, "node_modules", "hls.js", "dist", "hls.min.js"));
});

app.get("/api/config", (req, res) => {
  res.json({ tiktokConfigured: config.tiktokConfigured });
});

function requireTiktok(req, res, next) {
  if (!config.tiktokConfigured) {
    return res.status(503).json({
      error:
        "TikTok n'est pas configuré. Renseignez TIKTOK_ORG_ID et TIKTOK_COOKIE dans le fichier .env, puis relancez le serveur.",
    });
  }
  next();
}

app.post("/upload", requireTiktok, upload.single("video"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Aucune vidéo reçue (champ « video »)." });
  }
  try {
    const requested = Math.round(Number(req.body.seg) || 6);
    const seg = Math.max(2, Math.min(10, requested));
    const job = await startJob(req.file.path, seg);
    res.status(202).json({ jobId: job.id });
  } catch (err) {
    console.error(err);
    await fsp.rm(req.file.path, { force: true }).catch(() => {});
    res.status(500).json({ error: `Impossible de démarrer le traitement : ${err.message}` });
  }
});

app.get("/api/jobs/:id", (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: "Traitement introuvable." });
  res.json(publicJob(job));
});

// Bibliothèque TikTok : liste et suppression des images envoyées.
app.get("/api/library", requireTiktok, async (req, res) => {
  try {
    res.json({ images: await listLibrary() });
  } catch (err) {
    console.error("[library]", err);
    res.status(502).json({ error: err.message });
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
    const results = await deleteImages(ids.map(String));
    res.json({ results });
  } catch (err) {
    console.error("[library]", err);
    res.status(502).json({ error: err.message });
  }
});

// La playlist est réécrite à la demande avec des URLs CDN signées et à jour.
app.get("/hls/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  const job = getJob(jobId);
  if (file !== "master.m3u8" || !job?.segments?.length) {
    return res.status(404).end("Introuvable");
  }
  const playlistPath = path.join(config.outputsDir, jobId, "master.m3u8");
  if (!fs.existsSync(playlistPath)) return res.status(404).end("Introuvable");

  try {
    const urls = await resolveImageUrls(job.segments.map((segment) => segment.webUri));
    let playlist = await fsp.readFile(playlistPath, "utf8");
    for (const segment of job.segments) {
      playlist = playlist.split(segment.segment).join(urls.get(segment.webUri));
    }
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-cache");
    res.send(playlist);
  } catch (err) {
    console.error(`[hls ${jobId}]`, err);
    res.status(502).end(`Impossible de préparer la playlist : ${err.message}`);
  }
});

// Clé AES-128 : le jeton de la playlist est vérifié.
app.get("/key/:jobId", (req, res) => {
  const { jobId } = req.params;
  const job = getJob(jobId);
  if (!job?.token) return res.status(404).end("Introuvable");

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

// Gestion des erreurs (dont celles de multer).
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "La vidéo dépasse la limite de 4 Go."
        : `Erreur d'envoi : ${err.message}`;
    return res.status(400).json({ error: message });
  }
  console.error(err);
  res.status(500).json({ error: "Erreur interne du serveur." });
});

app.listen(config.port, () => {
  console.log(`Serveur démarré sur http://localhost:${config.port}`);
  if (!config.tiktokConfigured) {
    console.warn(
      "Attention : TikTok n'est pas configuré (TIKTOK_ORG_ID / TIKTOK_COOKIE). L'envoi de vidéos est désactivé."
    );
  }
});
