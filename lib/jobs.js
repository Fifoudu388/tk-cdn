// Suivi des traitements : en mémoire pendant le traitement, puis relu depuis
// outputs/<id>/job.json pour que les vidéos restent lisibles après un redémarrage.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const jobs = new Map();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
