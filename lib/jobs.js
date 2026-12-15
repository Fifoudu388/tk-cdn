// Suivi des traitements : en mémoire pendant le traitement, puis relu depuis
// outputs/<id>/job.json pour que les vidéos restent lisibles après un redémarrage.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

const jobs = new Map();
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createJob(id, token) {
  const job = {
    id,
    token,
    status: "queued",
    segmentsTotal: 0,
    segmentsUploaded: 0,
    error: null,
    playerUrl: null,
    createdAt: Date.now(),
    name: null,
    size: null,
    duration: null,
    segDuration: null,
    segments: [],
  };
  jobs.set(id, job);
  return job;
}

export function getJob(id) {
  if (!UUID_RE.test(id)) return null;
  if (jobs.has(id)) return jobs.get(id);

  const metaPath = path.join(config.outputsDir, id, "job.json");
  try {
    const job = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (job?.id === id) {
      jobs.set(id, job);
      return job;
    }
  } catch {
    // Travail inconnu ou incomplet
  }
  return null;
}

export function updateJob(id, patch) {
  const job = jobs.get(id);
  if (job) Object.assign(job, patch);
  return job;
}

export function removeJob(id) {
  jobs.delete(id);
}

// Écrit l'état courant du traitement dans outputs/<id>/job.json.
export async function saveJob(job) {
  if (!job?.id || !UUID_RE.test(job.id)) return;
  const jobDir = path.join(config.outputsDir, job.id);
  await fsp.mkdir(jobDir, { recursive: true });
  await fsp.writeFile(path.join(jobDir, "job.json"), JSON.stringify(job, null, 2), "utf8");
}

// Liste tous les contenus : mémoire (traitements en cours) + fichiers de suivi
// présents dans outputs/*/job.json (anciens contenus compris).
export function listJobs() {
  const found = new Map();

  for (const job of jobs.values()) found.set(job.id, job);

  let entries = [];
  try {
    entries = fs.readdirSync(config.outputsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name) || found.has(entry.name)) continue;
    const metaPath = path.join(config.outputsDir, entry.name, "job.json");
    try {
      const job = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!job || job.id !== entry.name) continue;
      // Un traitement non terminé relu du disque après un redémarrage est interrompu.
      if (!["done", "error"].includes(job.status)) {
        found.set(entry.name, {
          ...job,
          status: "error",
          error: job.error || "Traitement interrompu.",
        });
      } else {
        found.set(entry.name, job);
      }
    } catch {
      // job.json absent ou illisible : on ignore ce dossier.
    }
  }

  return [...found.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    segmentsTotal: job.segmentsTotal,
    segmentsUploaded: job.segmentsUploaded,
    error: job.error,
    playerUrl: job.playerUrl,
    createdAt: job.createdAt,
  };
}
