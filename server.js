import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import express from "express";
import multer from "multer";
import { config } from "./lib/config.js";
import { getJob, listJobs, publicJob, removeJob, saveJob, updateJob, UUID_RE } from "./lib/jobs.js";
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
        "TikTok n'est pas configuré. Renseignez TIKTOK_ORG_ID et TIKTOK_COOKIE (variables d'environnement ou fichier .env), puis relancez le serveur.",
    });
  }
  next();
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

// ---------- Contenus envoyés ----------

function contentFromJob(job, libraryByJob = new Map()) {
  const segments = Array.isArray(job.segments) ? job.segments : [];
  const seen = new Set();
  const list = [];
  for (const segment of segments) {
    const name =
      segment.name ||
      (segment.segment ? `${job.id}-${String(segment.segment).replace(/\.ts$/, "")}` : null);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    list.push({ name });
  }
  for (const image of libraryByJob.get(job.id) || []) {
    if (seen.has(image.name)) continue;
    seen.add(image.name);
    list.push({ name: image.name });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));

  return {
    id: job.id,
    origin: "local",
    name: job.name || `Vidéo ${job.id.slice(0, 8)}`,
    createdAt: job.createdAt || null,
    duration: Number.isFinite(job.duration) ? job.duration : null,
    size: Number.isFinite(job.size) ? job.size : null,
    segDuration: job.segDuration || null,
    status:
      job.status === "done" ? "done" : job.status === "error" ? "error" : "processing",
    error: job.error || null,
    segmentsTotal: job.segmentsTotal || list.length || null,
    segmentsUploaded: job.segmentsUploaded ?? list.length,
    playerUrl: job.status === "done" && job.playerUrl ? job.playerUrl : null,
    segments: list,
    incomplete: !job.name || job.duration == null,
  };
}

function contentFromLibrary(id, images) {
  const sorted = [...images].sort((a, b) => a.name.localeCompare(b.name));
  const first = sorted[0];
  return {
    id,
    origin: "library",
    name: `Vidéo ${id.slice(0, 8)}`,
    createdAt: first?.createdAt ? Date.parse(`${first.createdAt}T00:00:00`) || null : null,
    duration: null,
    size: null,
    segDuration: null,
    status: "recovered",
    error: null,
    segmentsTotal: sorted.length,
    segmentsUploaded: sorted.length,
    playerUrl: null,
    segments: sorted.map((image) => ({ name: image.name })),
    incomplete: true,
  };
}

// Contenus locaux (fichiers de suivi) + archives TikTok dont les fichiers
// locaux ont disparu (segments nommés <uuid>-seg_xxxxx), les plus récents d'abord.
async function collectContents() {
  const localJobs = listJobs();
  const localIds = new Set(localJobs.map((job) => job.id));
  const libraryByJob = new Map();

  if (config.tiktokConfigured) {
    try {
      const images = await listLibrary();
      for (const image of images) {
        const match = SEGMENT_IMAGE_RE.exec(image.name || "");
        if (!match) continue;
        const id = match[1].toLowerCase();
        if (!libraryByJob.has(id)) libraryByJob.set(id, []);
        libraryByJob.get(id).push(image);
      }
    } catch (err) {
      // La liste locale reste disponible même si TikTok ne répond pas.
      console.warn("[contents] bibliothèque TikTok indisponible :", err.message);
    }
  }

  const contents = localJobs.map((job) => contentFromJob(job, libraryByJob));
  for (const [id, images] of libraryByJob) {
    if (localIds.has(id)) continue;
    contents.push(contentFromLibrary(id, images));
  }
  contents.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return contents;
}

app.get("/api/contents", async (req, res) => {
  try {
    res.json({ contents: await collectContents() });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/contents/:id", express.json(), async (req, res) => {
  const { id } = req.params;
  const job = getJob(id);
  if (!job) return res.status(404).json({ error: "Contenu introuvable." });

  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (name.length < 1 || name.length > 120) {
    return res.status(400).json({ error: "Le nom doit contenir entre 1 et 120 caractères." });
  }

  try {
    updateJob(id, { name });
    await saveJob(job);
    const contents = await collectContents();
    const content = contents.find((item) => item.id === id) || contentFromJob(job);
    res.json({ content });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/contents/:id", requireTiktok, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    return res.status(400).json({ error: "Identifiant de contenu invalide." });
  }

  const job = getJob(id);
  let library;
  try {
    library = await listLibrary();
  } catch (err) {
    console.error("[contents]", err);
    return res.status(502).json({
      error: `Impossible de vérifier la bibliothèque TikTok : ${err.message}`,
    });
  }

  // Images rattachées à CE contenu uniquement : file_id enregistrés + images
  // dont le nom porte l'identifiant du contenu. Les autres sont ignorées.
  const owned = new Set();
  for (const segment of job?.segments || []) {
    if (segment.fileId) owned.add(String(segment.fileId));
  }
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
      return res.status(502).json({ error: `Suppression TikTok impossible : ${err.message}` });
    }
    const failed = results.filter((result) => !result.ok);
    if (failed.length > 0) {
      return res.status(502).json({
        error: `Suppression TikTok incomplète : ${failed[0].error}`,
        results,
      });
    }
  }

  try {
    if (job) {
      removeJob(id);
      await fsp.rm(path.join(config.outputsDir, id), { recursive: true, force: true });
    }
    res.json({ ok: true, id, deletedImages: results.length });
  } catch (err) {
    console.error("[contents]", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/upload", requireTiktok, upload.single("video"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Aucune vidéo reçue (champ « video »)." });
  }
  try {
    const requested = Math.round(Number(req.body.seg) || 6);
    const seg = Math.max(2, Math.min(10, requested));
    const job = await startJob(req.file.path, seg, {
      name: cleanFileName(req.file.originalname),
      size: req.file.size,
    });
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

app.listen(config.port, config.host, () => {
  console.log(`Serveur démarré sur http://${config.host}:${config.port} (données : ${config.dataDir})`);
  if (!config.tiktokConfigured) {
    console.warn(
      "Attention : TikTok n'est pas configuré (TIKTOK_ORG_ID / TIKTOK_COOKIE). L'envoi de vidéos est désactivé."
    );
  }
});
