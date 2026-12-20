// Mesure locale de la mémoire du Dashboard : simule des contenus terminés
// (job.json avec leurs segments), des sondages répétés comme Status/Workers et
// des lectures de fiches. Sert à comparer avant/après les correctifs mémoire.
// Usage : node --expose-gc scripts/memory-load.mjs [nombre_de_jobs]
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const JOB_COUNT = Math.max(1, Number(process.argv[2]) || 60);
const SEGMENTS_PER_JOB = 400;
const POLLS = 300;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tkcdn-mem-"));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_USER = "admin";
process.env.ADMIN_PASSWORD = "admin-pass-memory-test";
process.env.DROPBOX_APP_KEY = "";
process.env.DROPBOX_APP_SECRET = "";
process.env.DROPBOX_REFRESH_TOKEN = "";
process.env.TIKTOK_ORG_ID = "";
process.env.TIKTOK_COOKIE = "";
process.env.WORKER_LOCAL = "0";
process.env.WORKER_DISTRIBUTED = "off";

function mb(value) {
  return `${(value / 1024 / 1024).toFixed(1)} Mo`;
}

function measure() {
  if (typeof global.gc === "function") global.gc();
  const usage = process.memoryUsage();
  return { heapUsed: usage.heapUsed, rss: usage.rss };
}

function writeJobs(outputsDir) {
  const now = Date.now();
  for (let i = 0; i < JOB_COUNT; i++) {
    const id = crypto.randomUUID();
    const dir = path.join(outputsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const segments = [];
    for (let s = 0; s < SEGMENTS_PER_JOB; s++) {
      const seg = `seg_${String(s).padStart(5, "0")}.ts`;
      segments.push({
        segment: seg,
        name: `${id}-${seg.replace(/\.ts$/, "")}`,
        webUri: `tos-alisg-i-0068-o8c1m${id.slice(0, 8)}${String(s).padStart(5, "0")}`,
        fileId: String(7000000000 + i * 100000 + s),
      });
    }
    const job = {
      id,
      token: crypto.randomBytes(16).toString("hex"),
      status: "done",
      stage: "done",
      name: `Vidéo de test ${i + 1}`,
      owner: "admin",
      createdAt: now - (JOB_COUNT - i) * 60000,
      finishedAt: now - (JOB_COUNT - i) * 60000 + 45000,
      duration: 1800 + i,
      size: 900 * 1024 * 1024,
      segDuration: 6,
      segmentsTotal: segments.length,
      segmentsGenerated: segments.length,
      segmentsUploaded: segments.length,
      segments,
      playerUrl: `/player.html?job=${id}`,
    };
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
  }
}

const outputsDir = path.join(dataDir, "outputs");
fs.mkdirSync(outputsDir, { recursive: true });
writeJobs(outputsDir);

const jobsModule = await import("../lib/jobs.js");
const { listJobs, getJob } = jobsModule;
const listJobSummaries = jobsModule.listJobSummaries || null;
const { createZip, createZipWriter } = await import("../lib/archive.js");

const base = measure();
console.log(`Jobs simulés : ${JOB_COUNT} × ${SEGMENTS_PER_JOB} segments`);
console.log(`Après préparation, avant imports : heap ${mb(base.heapUsed)}, RSS ${mb(base.rss)}`);

// 1. Sondages répétés : chaque tick du worker local / Status relit les jobs.
const beforePolls = measure();
const startPolls = performance.now();
let lastCount = 0;
for (let i = 0; i < POLLS; i++) {
  lastCount = listJobs().length;
}
const pollMs = performance.now() - startPolls;
const afterPolls = measure();
console.log(
  `Sondages listJobs() × ${POLLS} (${lastCount} jobs) : ${pollMs.toFixed(0)} ms, heap +${mb(Math.max(0, afterPolls.heapUsed - beforePolls.heapUsed))}, RSS ${mb(afterPolls.rss)}`
);

// 1 bis. Boucle du worker local : résumés légers toutes les 500 ms.
if (listJobSummaries) {
  const beforeSummaries = measure();
  const startSummaries = performance.now();
  let summaryCount = 0;
  for (let i = 0; i < POLLS * 2; i++) {
    summaryCount = listJobSummaries().length;
  }
  const summaryMs = performance.now() - startSummaries;
  const afterSummaries = measure();
  console.log(
    `Sondages listJobSummaries() × ${POLLS * 2} (${summaryCount} jobs) : ${summaryMs.toFixed(0)} ms, heap +${mb(Math.max(0, afterSummaries.heapUsed - beforeSummaries.heapUsed))}, RSS ${mb(afterSummaries.rss)}`
  );
}

// 2. Lecture de fiches : getJob garde les jobs en mémoire.
const beforeGet = measure();
const ids = fs.readdirSync(outputsDir);
for (let round = 0; round < 3; round++) {
  for (const id of ids) getJob(id);
}
const afterGet = measure();
console.log(
  `getJob() × ${ids.length * 3} : heap +${mb(Math.max(0, afterGet.heapUsed - beforeGet.heapUsed))}, RSS ${mb(afterGet.rss)}`
);

// 3. Construction d'un ZIP : les entrées brutes sont-elles retenues ?
function incompressible(seed) {
  // Octets pseudo-aléatoires déterministes : proches de vraies images, peu
  // compressibles par deflate.
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let state = (seed * 2654435761) >>> 0;
  for (let i = 0; i < buffer.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buffer[i] = state >>> 24;
  }
  return buffer;
}

function makeEntries() {
  return Array.from({ length: 40 }, (_, i) => ({
    name: `covers/${i}.bin`,
    data: incompressible(i + 1),
  }));
}
let entries = makeEntries();
if (typeof global.gc === "function") global.gc();
const beforeZip = measure();
const zip = createZip(entries);
const afterZip = measure();
console.log(
  `ZIP 40 × 1 Mo : taille ${mb(zip.length)}, heap pendant ${mb(Math.max(0, afterZip.heapUsed - beforeZip.heapUsed))}`
);
entries.length = 0;
if (typeof global.gc === "function") global.gc();
console.log(`Après libération des entrées + GC : heap ${mb(process.memoryUsage().heapUsed)}`);

// 4. Écriture progressive : compression immédiate, octets bruts non gardés.
if (createZipWriter) {
  const beforeWriter = measure();
  const writer = createZipWriter();
  for (let i = 0; i < 40; i++) {
    writer.add(`covers/${i}.bin`, incompressible(i + 1));
  }
  const streamedZip = writer.finish();
  if (typeof global.gc === "function") global.gc();
  const afterWriter = measure();
  console.log(
    `ZIP progressif 40 × 1 Mo : taille ${mb(streamedZip.length)}, heap retenu ${mb(Math.max(0, afterWriter.heapUsed - beforeWriter.heapUsed))}`
  );
  void streamedZip;
  void zip;
}

const final = measure();
console.log(
  `Fin : heap ${mb(final.heapUsed)}, RSS ${mb(final.rss)}, rétention ${mb(final.heapUsed - base.heapUsed)}`
);
fs.rmSync(dataDir, { recursive: true, force: true });
