// Traitement d'une vidéo : conversion HLS AES-128 en flux, camouflage PNG et
// envoi TikTok segment par segment. Chaque segment est supprimé du disque dès
// que TikTok l'a confirmé ; la vidéo source n'est pas stockée (sauf repli pour
// un MP4 dont l'index moov est à la fin du fichier).
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { config } from "./config.js";
import {
  checkDiskSpace,
  checkSpoolDiskSpace,
  DiskSpaceError,
  formatDiskSpaceError,
  formatMo,
  getFreeBytes,
  MAX_LOCAL_SEGMENTS,
  RUNTIME_RESERVE_BYTES,
  runtimeNeededBytes,
} from "./disk.js";
import { sendContentToDropbox } from "./dropbox.js";
import {
  hlsEncodeArgs,
  mp4DurationStateFromHeader,
  planHlsFileInput,
  planHlsStreamInput,
  runFfmpeg,
} from "./ffmpeg.js";
import {
  collectJobSegments,
  createJob,
  getJob,
  requiredSegmentTotal,
  saveJob,
  updateJob,
  UUID_RE,
} from "./jobs.js";
import { ensureItemPublicToken } from "./media.js";
import { applyBundleToJob, buildBundlePlaylist, SegmentBundler } from "./bundle.js";
import {
  isHfEnabled,
  newHfSegmentPath,
  uploadHfSegment,
} from "./huggingface.js";
import { ensureValidPlaylist } from "./playlist.js";
import { embedSegment } from "./png.js";
import { openRemoteMedia } from "./remote-media.js";
import {
  notifyJobError,
  notifyJobReady,
} from "./telegram.js";
import {
  adSiteBundleConfig,
  deleteImages,
  isAdSiteEnabled,
  listLibrary,
  uploadAdSiteBundle,
  uploadPng,
} from "./tiktok.js";
import {
  abortRelayUpload,
  attachRelayLocal,
  startRelaySession,
} from "./upload-relay.js";
import { hasRecentExternalWorker, wakeLocalWorker } from "./workers.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const SEGMENT_POLL_MS = 100;
const MONITOR_INTERVAL_MS = 100;
const SNIFF_MAX_BYTES = 1024 * 1024;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const SPOOL_SPACE_CHECK_BYTES = 8 * 1024 * 1024;
const ISO_BMFF_BOXES = new Set([
  "ftyp",
  "moov",
  "mdat",
  "free",
  "skip",
  "wide",
  "uuid",
  "styp",
  "sidx",
  "moof",
  "pnot",
  "meta",
  "mfra",
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Taille totale de la source pour un job dont la taille était inconnue au
// départ (playlist HLS, lien sans Content-Length). On ne prend qu'une mesure
// réelle des octets reçus ; un job dont la taille était déjà connue n'est
// jamais modifié (retourne null).
function unknownSourceSize(job, ...measured) {
  const known = Number(job?.size);
  if (Number.isFinite(known) && known > 0) return null;
  for (const raw of [...measured, job?.downloadReceived, job?.downloadTotal]) {
    if (raw == null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

// Contenus en cours de reprise (verrou court avant le passage en statut actif).
const resumingJobs = new Set();
// Identifiants d'upload réservés de façon synchrone : deux uploads concurrents
// avec le même UUID fourni par le client ne peuvent pas partager le même dossier.
const reservedJobIds = new Set();

function reserveJobId(requestedId) {
  const candidate =
    typeof requestedId === "string" && UUID_RE.test(requestedId) ? requestedId : null;
  if (
    candidate &&
    !reservedJobIds.has(candidate) &&
    !getJob(candidate) &&
    !fs.existsSync(path.join(config.outputsDir, candidate))
  ) {
    reservedJobIds.add(candidate);
    return candidate;
  }
  return randomUUID();
}

function releaseJobId(id) {
  reservedJobIds.delete(id);
}

// Une vidéo de la file du Dashboard a déjà un job en attente (sans source sur
// le disque) : l'upload reprend ce même job au lieu d'en créer un autre, pour
// que le lien public et la position dans la file restent identiques.
function takePendingUploadJobId(requestedId, owner) {
  if (typeof requestedId !== "string" || !UUID_RE.test(requestedId)) return null;
  if (reservedJobIds.has(requestedId)) return null;
  const existing = getJob(requestedId);
  if (!existing || existing.sourceMode !== "pending-upload" || existing.status !== "queued") {
    return null;
  }
  if (existing.owner && owner && existing.owner !== owner) return null;
  reservedJobIds.add(requestedId);
  return requestedId;
}

// Enregistre les vidéos sélectionnées dans le Dashboard comme jobs en attente.
// Seuls de tout petits fichiers (job.json, enc.key) sont écrits : aucune vidéo
// n'est stockée sur le serveur. Chaque job garde sa place dans la file et son
// lien public ; l'upload reprend ensuite le job par son identifiant.
export async function enqueuePendingUploads(items, segDuration, meta = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    const err = new Error("Aucune vidéo à mettre en file.");
    err.userMessage = err.message;
    err.statusCode = 400;
    throw err;
  }
  if (list.length > 50) {
    const err = new Error("Trop de vidéos dans la file (50 maximum à la fois).");
    err.userMessage = err.message;
    err.statusCode = 400;
    throw err;
  }
  await checkDiskSpace({ dir: config.outputsDir });
  // Un envoi créé pendant qu'un worker externe est en ligne reste réservé aux
  // workers externes : le Dashboard ne le prend jamais en charge lui-même.
  const externalOnly = hasRecentExternalWorker();
  const base = Date.now();
  const created = [];
  try {
    for (let index = 0; index < list.length; index++) {
      const item = list[index] && typeof list[index] === "object" ? list[index] : {};
      const id = randomUUID();
      reservedJobIds.add(id);
      try {
        const jobDir = path.join(config.outputsDir, id);
        await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
        const token = await prepareKey(id, jobDir);
        createJob(id, token);
        updateJob(id, {
          name: typeof item.name === "string" && item.name ? item.name.slice(0, 200) : null,
          size: Number.isFinite(Number(item.size)) && Number(item.size) > 0 ? Number(item.size) : null,
          segDuration,
          owner: meta.owner || null,
          inputMode: "relay",
          queue: "distributed",
          execution: "worker",
          status: "queued",
          stage: "queued",
          sourceReady: false,
          sourceMode: "pending-upload",
          pendingUploadSeen: base,
          externalOnly,
          attempts: 0,
          needsCleanup: false,
          workerId: null,
          workerName: null,
          leaseId: null,
          leasedAt: null,
          leaseExpiresAt: null,
          createdAt: base + index,
        });
        await saveJob(getJob(id));
        ensureEarlyPublicToken(getJob(id));
        created.push(getJob(id));
      } finally {
        releaseJobId(id);
      }
    }
  } catch (err) {
    // Évite de laisser des jobs à moitié créés si l'écriture disque échoue.
    for (const job of created) {
      const jobDir = path.join(config.outputsDir, job.id);
      await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }
  return created;
}

function listLocalSegments(jobDir) {
  try {
    return fs.readdirSync(jobDir).filter((name) => SEGMENT_RE.test(name)).sort();
  } catch {
    return [];
  }
}

async function maxLocalSegmentBytes(jobDir) {
  let max = 0;
  let names = [];
  try {
    names = await fsp.readdir(jobDir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!SEGMENT_RE.test(name) && !name.endsWith(".tmp")) continue;
    try {
      const stat = await fsp.stat(path.join(jobDir, name));
      if (stat.size > max) max = stat.size;
    } catch {
      // fichier supprimé entre-temps
    }
  }
  return max;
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

function isDiskError(err) {
  return (
    err?.code === "DISK_FULL" ||
    err?.code === "ENOSPC" ||
    /no space left|espace disque insuffisant/i.test(String(err?.message || ""))
  );
}

async function removeTempFiles(jobDir) {
  try {
    const names = await fsp.readdir(jobDir);
    for (const name of names) {
      if (name.startsWith(".job.json")) continue;
      if (name.endsWith(".tmp")) {
        await fsp.rm(path.join(jobDir, name), { force: true }).catch(() => {});
      }
    }
  } catch {
    // dossier absent ou illisible
  }
}

// Retire les segments et la playlist d'une conversion arrêtée (disque plein).
// La vidéo d'origine (repli MP4), enc.key et job.json restent pour reprendre.
async function removeConversionArtifacts(jobDir) {
  try {
    const names = await fsp.readdir(jobDir);
    for (const name of names) {
      if (
        SEGMENT_RE.test(name) ||
        name === "master.m3u8" ||
        name === "enc.keyinfo" ||
        (name.endsWith(".tmp") && !name.startsWith(".job.json"))
      ) {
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
  const jobDir = path.join(config.outputsDir, job.id);
  if (isDiskError(err)) await removeConversionArtifacts(jobDir);
  else await removeTempFiles(jobDir);
  updateJob(job.id, {
    status: "error",
    stage: "error",
    error: message,
    finishedAt: Date.now(),
    retry: null,
  });
  await saveJob(getJob(job.id) || job).catch(() => {});
  notifyJobError(getJob(job.id) || job, message);
}

// Crée une clé AES et le fichier keyinfo lus par FFmpeg.
async function prepareKey(jobId, jobDir) {
  const key = randomBytes(16);
  const token = randomBytes(16).toString("base64url");
  const keyPath = path.join(jobDir, "enc.key");
  await fsp.writeFile(keyPath, key, { mode: 0o600 });
  const keyInfoPath = path.join(jobDir, "enc.keyinfo");
  await fsp.writeFile(keyInfoPath, `/key/${jobId}?k=${token}\n${keyPath}\n`, { mode: 0o600 });
  return token;
}

// Pendant l'écriture du fichier source, vérifie régulièrement l'espace libre
// restant : Content-Length peut manquer ou mentir (envoi chunked), donc le
// garde-fou disque ne doit pas dépendre de la taille annoncée par le client.
async function ensureSpoolSpace(jobDir) {
  const freeBytes = await getFreeBytes(jobDir);
  if (freeBytes == null) return;
  const neededBytes = runtimeNeededBytes() + RUNTIME_RESERVE_BYTES;
  if (freeBytes < neededBytes) {
    throw new DiskSpaceError(
      formatDiskSpaceError({ freeBytes, neededBytes, phase: "during" }),
      { freeBytes, neededBytes, phase: "during" }
    );
  }
}

// ---------- Détection du besoin de stockage temporaire (MP4 index à la fin) ----------

// Renvoie "streamable", "needs-seek" (mdat avant moov) ou null (il faut encore
// des octets pour décider). Les autres formats sont considérés lisibles en flux.
function sniffMp4(buffer) {
  if (buffer.length < 8) return null;
  const firstType = buffer.toString("latin1", 4, 8);
  if (!ISO_BMFF_BOXES.has(firstType)) return "streamable";
  let offset = 0;
  for (;;) {
    if (buffer.length < offset + 8) return null;
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (buffer.length < offset + 16) return null;
      const big = buffer.readBigUInt64BE(offset + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return "streamable";
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      return "streamable";
    }
    if (type === "moov") {
      // Attendre le moov complet (petit) pour pouvoir lire sa durée : vide
      // (MP4 fragmenté), FFmpeg sur un flux n'annonce que le premier fragment.
      if (size > SNIFF_MAX_BYTES) return "streamable";
      if (offset + size > buffer.length) return null;
      return "streamable";
    }
    if (type === "mdat") return "needs-seek";
    if (size < headerSize) return "streamable";
    offset += size;
    if (offset > SNIFF_MAX_BYTES) return "streamable";
  }
}

// Lit juste le début du flux pour savoir s'il est lisible en flux. Le flux est
// mis en pause dès la décision prise ; les octets lus sont renvoyés à part.
function sniffSource(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let done = false;
    const finish = (decision) => {
      if (done) return;
      done = true;
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.pause();
      let durationKnown = true;
      if (decision === "streamable") {
        const state = mp4DurationStateFromHeader(Buffer.concat(chunks, length));
        durationKnown = state !== "unknown";
      }
      resolve({ decision, chunks, length, durationKnown });
    };
    const onData = (chunk) => {
      if (done) return;
      chunks.push(chunk);
      length += chunk.length;
      const decision = sniffMp4(Buffer.concat(chunks, length));
      if (decision) finish(decision);
      else if (length >= SNIFF_MAX_BYTES) finish("streamable");
    };
    const onEnd = () => finish("streamable");
    const onError = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume();
  });
}

// Le lien public stable est créé dès la création du job (et non à la fin) :
// l'utilisateur peut le coller dans Visionary immédiatement, il affiche
// l'attente puis le lecteur. Un échec ici ne bloque jamais le traitement.
function ensureEarlyPublicToken(job) {
  if (!job?.id) return;
  const owner = job.owner || config.admin?.user || null;
  if (!owner) return;
  try {
    ensureItemPublicToken(owner, job.id);
  } catch (err) {
    console.warn(`[job ${job.id}] jeton public anticipé :`, err.message);
  }
}

async function recordFailedStart(id, segDuration, meta, err) {
  const jobDir = path.join(config.outputsDir, id);
  await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 }).catch(() => {});
  const token = randomBytes(16).toString("base64url");
  createJob(id, token);
  updateJob(id, {
    name: meta.name || null,
    size: Number.isFinite(meta.size) ? meta.size : null,
    segDuration,
    owner: meta.owner || null,
    status: "error",
    stage: "error",
    error: err.userMessage || err.message,
    finishedAt: Date.now(),
  });
  await saveJob(getJob(id) || { id }).catch((saveErr) =>
    console.warn(`[job ${id}] suivi refus disque :`, saveErr.message)
  );
}

// ---------- Démarrage depuis le flux d'envoi ----------

// Démarre un traitement à partir du flux du fichier envoyé (multer). Renvoie
// { job, uploadDone } : uploadDone se résout quand l'envoi HTTP est terminé,
// pendant que la conversion et l'envoi TikTok continuent en arrière-plan.
export async function startJobFromStream(sourceStream, segDuration, meta = {}, requestedId = null) {
  const id =
    takePendingUploadJobId(requestedId, meta.owner) || reserveJobId(requestedId);
  const jobDir = path.join(config.outputsDir, id);
  const inputSize = Number.isFinite(meta.size) && meta.size > 0 ? meta.size : null;

  let sniff;
  try {
    sniff = await sniffSource(sourceStream);
  } catch (err) {
    releaseJobId(id);
    try {
      sourceStream.destroy();
    } catch {}
    throw err;
  }

  // Avec le stockage Hugging Face, la vidéo source n'est jamais écrite en
  // entier sur le disque du serveur : un MP4 à index final (moov à la fin)
  // qui exigerait un stockage complet est refusé avec un message clair
  // (Fast Start ou worker FFmpeg). Les vidéos lisibles en flux continuent
  // directement dans FFmpeg sans stocker la source.
  if (sniff.decision === "needs-seek" && isHfEnabled()) {
    const err = new Error(
      "Vidéo MP4 à index final (moov en fin de fichier) : avec le stockage Hugging Face, tk-cdn n'écrit jamais la vidéo entière sur le disque du serveur. Réexporte-la avec l'option « Fast Start » (index au début) ou connecte le worker FFmpeg Altare pour qu'il s'en charge en flux."
    );
    err.userMessage = err.message;
    err.statusCode = 422;
    try {
      sourceStream.destroy();
    } catch {}
    await recordFailedStart(id, segDuration, meta, err);
    releaseJobId(id);
    throw err;
  }

  try {
    await checkDiskSpace({ dir: config.outputsDir });
    if (sniff.decision === "needs-seek" && inputSize) {
      await checkSpoolDiskSpace(inputSize, { dir: config.outputsDir });
    }
  } catch (err) {
    try {
      sourceStream.destroy();
    } catch {}
    await recordFailedStart(id, segDuration, meta, err);
    releaseJobId(id);
    throw err;
  }

  let job;
  try {
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    const token = await prepareKey(id, jobDir);
    job = createJob(id, token);
    updateJob(id, {
      name: meta.name || null,
      size: inputSize,
      segDuration,
      owner: meta.owner || null,
      inputMode: sniff.decision === "needs-seek" ? "spool" : "stream",
      queue: null,
      execution: null,
      sourceMode: null,
      sourceReady: true,
      pendingUploadSeen: null,
    });
    await saveJob(job).catch((err) => console.warn(`[job ${id}] snapshot initial :`, err.message));
  } catch (err) {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    releaseJobId(id);
    throw err;
  } finally {
    releaseJobId(id);
  }

  ensureEarlyPublicToken(getJob(id) || job);

  if (sniff.decision === "needs-seek") {
    const uploadDone = spoolAndStart(job, jobDir, segDuration, sourceStream, sniff.chunks);
    return { job, uploadDone };
  }
  const uploadDone = streamAndStart(
    job,
    jobDir,
    segDuration,
    sourceStream,
    sniff.chunks,
    sniff.durationKnown
  );
  return { job, uploadDone };
}

// Source lisible en flux : les octets partent directement dans FFmpeg (pipe:0).
function streamAndStart(job, jobDir, segDuration, sourceStream, prefixChunks, durationKnown = true) {
  let received = 0;
  let sourceEnded = false;
  let settled = false;
  let resolveUpload;
  let rejectUpload;
  const uploadDone = new Promise((resolve, reject) => {
    resolveUpload = resolve;
    rejectUpload = reject;
  });
  const finishUpload = (err) => {
    if (settled) return;
    settled = true;
    if (err) rejectUpload(err);
    else resolveUpload(received);
  };

  if (sourceStream.readableEnded) {
    // Petit fichier déjà entièrement lu pendant la détection du format :
    // l'évènement « end » est déjà passé, il faut résoudre l'envoi nous-mêmes.
    sourceEnded = true;
    received = prefixChunks.reduce((total, chunk) => total + chunk.length, 0);
    finishUpload();
  } else {
    sourceStream.once("end", () => {
      sourceEnded = true;
      finishUpload();
    });
  }
  sourceStream.once("error", (err) => {
    finishUpload(
      new Error(`Envoi de la vidéo interrompu : ${err?.message || "connexion perdue."}`)
    );
  });
  sourceStream.once("close", () => {
    if (!sourceEnded && !settled) {
      finishUpload(new Error("Envoi de la vidéo interrompu."));
    }
  });

  async function* combined() {
    for (const chunk of prefixChunks) {
      received += chunk.length;
      yield chunk;
    }
    for await (const chunk of sourceStream) {
      received += chunk.length;
      yield chunk;
    }
  }
  const inputStream = Readable.from(combined());

  uploadDone
    .then((bytes) => {
      if (bytes > 0) updateJob(job.id, { size: bytes });
    })
    .catch(() => {});

  runFreshJob(job, jobDir, segDuration, {
    type: "stream",
    stream: inputStream,
    durationKnown,
    sourceBytes: () => received,
  }).catch(
    async (err) => {
      try {
        if (!sourceEnded) sourceStream.destroy();
      } catch {}
      finishUpload(err);
      await failJob(job, err);
    }
  );

  return uploadDone;
}

// Repli MP4 à index final : stockage temporaire du fichier complet, puis FFmpeg
// lit ce fichier. Le fichier est supprimé après réussite ; il reste en cas
// d'échec pour permettre « Reprendre ».
function spoolAndStart(job, jobDir, segDuration, sourceStream, prefixChunks) {
  let received = 0;
  let settled = false;
  let resolveUpload;
  let rejectUpload;
  const uploadDone = new Promise((resolve, reject) => {
    resolveUpload = resolve;
    rejectUpload = reject;
  });
  const finishUpload = (err) => {
    if (settled) return;
    settled = true;
    if (err) rejectUpload(err);
    else resolveUpload(received);
  };

  (async () => {
    const sourcePath = path.join(jobDir, "source");
    const out = fs.createWriteStream(sourcePath, { mode: 0o600 });
    let writeError = null;
    out.on("error", (err) => {
      writeError = err;
    });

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
    await saveJob(getJob(job.id) || job).catch(() => {});

    const writeChunk = (chunk) =>
      new Promise((resolve, reject) => {
        if (writeError) return reject(writeError);
        if (out.write(chunk)) return resolve();
        const onDrain = () => {
          out.removeListener("error", onError);
          resolve();
        };
        const onError = (err) => {
          out.removeListener("drain", onDrain);
          reject(err);
        };
        out.once("drain", onDrain);
        out.once("error", onError);
      });

    let lastSpaceCheck = 0;
    try {
      for (const chunk of prefixChunks) {
        received += chunk.length;
        await writeChunk(chunk);
      }
      for await (const chunk of sourceStream) {
        received += chunk.length;
        if (received > MAX_UPLOAD_BYTES) {
          throw new Error("La vidéo dépasse la limite de 8 Go.");
        }
        if (received - lastSpaceCheck >= SPOOL_SPACE_CHECK_BYTES) {
          await ensureSpoolSpace(jobDir);
          lastSpaceCheck = received;
        }
        await writeChunk(chunk);
      }
      await ensureSpoolSpace(jobDir);
      await new Promise((resolve, reject) => {
        out.end((err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      out.destroy();
      try {
        sourceStream.destroy();
      } catch {}
      await fsp.rm(sourcePath, { force: true }).catch(() => {});
      let wrapped = err;
      if (writeError?.code === "ENOSPC" || err?.code === "ENOSPC") {
        const freeBytes = await getFreeBytes(jobDir);
        const neededBytes = runtimeNeededBytes();
        wrapped = new DiskSpaceError(
          formatDiskSpaceError({ freeBytes, neededBytes, phase: "during" }),
          { freeBytes, neededBytes, phase: "during" }
        );
      } else if (!err?.userMessage) {
        const message = `Envoi de la vidéo interrompu ou impossible : ${err?.message || "erreur inconnue"}.`;
        wrapped = new Error(message);
        wrapped.userMessage = message;
      }
      finishUpload(wrapped);
      await failJob(job, wrapped);
      return;
    }

    updateJob(job.id, { size: received });
    finishUpload();
    runFreshJob(job, jobDir, segDuration, { type: "file", path: sourcePath }).catch(
      async (err) => {
        await failJob(job, err);
      }
    );
  })();

  return uploadDone;
}

// ---------- File distribuée : source distante ou relais en flux ----------

function distributedDiskError(err) {
  if (!(err instanceof DiskSpaceError)) return err;
  return new DiskSpaceError(
    `Espace disque insuffisant sur ce serveur pour préparer le traitement : ${formatMo(err.freeBytes ?? 0, { round: "floor" })} libres, ${formatMo(err.neededBytes ?? 0, { round: "ceil" })} nécessaires pour les fichiers de travail. Libère de l'espace puis réessaie.`,
    { freeBytes: err.freeBytes, neededBytes: err.neededBytes, phase: err.phase }
  );
}

// Lien HTTP en mode distribué : rien n'est téléchargé sur ce serveur. Le job
// garde seulement l'URL source (et ses en-têtes Referer/Origin) ; le worker
// télécharge directement depuis l'origine et vérifie la taille (Content-Length).
export async function enqueueRemoteJob(segDuration, meta = {}, requestedId = null) {
  const source = meta.remoteSource;
  if (!source || typeof source.url !== "string" || !source.url) {
    const err = new Error("Lien source manquant pour ce traitement.");
    err.userMessage = err.message;
    err.statusCode = 400;
    throw err;
  }
  const id = reserveJobId(requestedId);
  const jobDir = path.join(config.outputsDir, id);
  const inputSize = Number.isFinite(meta.size) && meta.size > 0 ? meta.size : null;
  try {
    await checkDiskSpace({ dir: config.outputsDir });
  } catch (err) {
    const reported = distributedDiskError(err);
    await recordFailedStart(id, segDuration, meta, reported);
    releaseJobId(id);
    throw reported;
  }

  let job;
  try {
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    const token = await prepareKey(id, jobDir);
    job = createJob(id, token);
    updateJob(id, {
      name: meta.name || null,
      size: inputSize,
      segDuration,
      owner: meta.owner || null,
      inputMode: "remote",
      queue: "distributed",
      execution: "worker",
      status: "queued",
      stage: "queued",
      sourceReady: true,
      sourceMode: "remote",
      externalOnly: hasRecentExternalWorker(),
      sourceRemote: {
        url: source.url,
        kind: source.kind || "file",
        size:
          Number.isFinite(Number(source.size)) && Number(source.size) > 0
            ? Number(source.size)
            : inputSize,
        referer: source.referer || null,
        origin: source.origin || null,
      },
      attempts: 0,
      needsCleanup: false,
      workerId: null,
      workerName: null,
      leaseId: null,
      leasedAt: null,
      leaseExpiresAt: null,
      downloadStartedAt: null,
      downloadReceived: null,
      downloadTotal: null,
      downloadedAt: null,
    });
    await saveJob(getJob(id) || job).catch((err) =>
      console.warn(`[job ${id}] snapshot initial :`, err.message)
    );
  } catch (err) {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    releaseJobId(id);
    throw err;
  } finally {
    releaseJobId(id);
  }
  ensureEarlyPublicToken(getJob(id) || job);
  wakeLocalWorker();
  return { job: getJob(id) || job, uploadDone: Promise.resolve(inputSize || 0) };
}

// Envoi de fichier en mode distribué : la vidéo passe en flux du navigateur au
// worker (relais), sans être écrite en entier sur le disque ni mise en mémoire.
// Si aucun worker ne récupère le flux, l'envoi échoue proprement avec un
// message clair au lieu de saturer le disque du serveur.
export async function enqueueJobFromStream(sourceStream, segDuration, meta = {}, requestedId = null) {
  const id =
    takePendingUploadJobId(requestedId, meta.owner) || reserveJobId(requestedId);
  const jobDir = path.join(config.outputsDir, id);
  const declaredSize =
    Number.isFinite(Number(meta.fileSize)) && Number(meta.fileSize) > 0
      ? Number(meta.fileSize)
      : null;
  if (declaredSize && declaredSize > MAX_UPLOAD_BYTES) {
    try {
      sourceStream.destroy();
    } catch {}
    releaseJobId(id);
    const err = new Error("La vidéo dépasse la limite de 8 Go.");
    err.userMessage = err.message;
    err.statusCode = 413;
    throw err;
  }
  try {
    await checkDiskSpace({ dir: config.outputsDir });
  } catch (err) {
    const reported = distributedDiskError(err);
    try {
      sourceStream.destroy();
    } catch {}
    await recordFailedStart(id, segDuration, meta, reported);
    releaseJobId(id);
    throw reported;
  }

  let job;
  try {
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    const token = await prepareKey(id, jobDir);
    job = createJob(id, token);
    updateJob(id, {
      name: meta.name || null,
      size: declaredSize,
      segDuration,
      owner: meta.owner || null,
      inputMode: "relay",
      queue: "distributed",
      execution: "worker",
      status: "queued",
      stage: "queued",
      sourceReady: true,
      sourceMode: "relay",
      externalOnly: hasRecentExternalWorker(),
      uploadComplete: false,
      relayReceived: 0,
      attempts: 0,
      needsCleanup: false,
      workerId: null,
      workerName: null,
      leaseId: null,
      leasedAt: null,
      leaseExpiresAt: null,
      downloadStartedAt: null,
      downloadReceived: null,
      downloadTotal: null,
      downloadedAt: null,
    });
    await saveJob(getJob(id) || job).catch((err) =>
      console.warn(`[job ${id}] snapshot initial :`, err.message)
    );
  } catch (err) {
    try {
      sourceStream.destroy();
    } catch {}
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    releaseJobId(id);
    throw err;
  } finally {
    releaseJobId(id);
  }

  ensureEarlyPublicToken(getJob(id) || job);
  // Session de relais : le navigateur reste en attente tant que le worker n'a
  // pas relié son téléchargement (backpressure), puis le flux avance en direct.
  const session = startRelaySession({
    jobId: id,
    stream: sourceStream,
    declaredSize,
    jobDir,
  });
  wakeLocalWorker();
  return { job: getJob(id) || job, uploadDone: session.uploadDone };
}

// Somme des EXTINF de la playlist : durée finale de la vidéo.
function playlistDurationFromText(content) {
  if (typeof content !== "string") return null;
  let total = 0;
  for (const match of content.matchAll(/#EXTINF:([\d.]+)/g)) {
    total += Number(match[1]) || 0;
  }
  return total > 0 ? Math.round(total * 100) / 100 : null;
}
// Écrit une playlist validée de façon atomique (propriétaire uniquement).
async function writePlaylistFile(jobDir, playlistPath, playlist) {
  const tmpPath = path.join(
    jobDir,
    `.master.m3u8.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  );
  await fsp.writeFile(tmpPath, playlist, { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmpPath, playlistPath);
}

// Vérifie la playlist écrite par FFmpeg avant de publier le contenu prêt.
// Un fichier absent ou qui n'est pas un vrai manifeste HLS (corps d'erreur,
// JSON, HTML, vide...) est remplacé par une playlist reconstruite depuis les
// segments déjà envoyés et validée.
async function ensureJobPlaylist(jobDir, playlistPath, job) {
  let stored = null;
  try {
    stored = await fsp.readFile(playlistPath, "utf8");
  } catch {
    stored = null;
  }
  const { playlist, rebuilt } = ensureValidPlaylist(stored, job);
  if (rebuilt) {
    await writePlaylistFile(jobDir, playlistPath, playlist);
    console.warn(
      `[job ${job.id}] playlist absente ou invalide : reconstruite depuis ${Array.isArray(job.segments) ? job.segments.length : 0} segment(s).`
    );
  } else {
    await fsp.chmod(playlistPath, 0o600).catch(() => {});
  }
  return playlist;
}

// Associe à chaque segment le file_id TikTok de son image (si déjà listé).
// Les bundles ad-site n'ont pas d'image Creative : rien à associer.
async function attachFileIds(job) {
  if (!job.segments?.length || !config.tiktokConfigured) return;
  if (job.segments.every((segment) => segment?.storage === "adsite" || segment?.storage === "hf" || segment?.bundle)) return;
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
      if (
        SEGMENT_RE.test(name) ||
        name === "source" ||
        name === "enc.keyinfo" ||
        (name.endsWith(".tmp") && !name.startsWith(".job.json"))
      ) {
        await fsp.rm(path.join(jobDir, name), { force: true }).catch(() => {});
      }
    }
  } catch (err) {
    console.warn(`[pipeline] nettoyage ${jobDir} :`, err.message);
  }
}

// ---------- Envoi progressif des segments ----------

// Envoie les segments locaux dans l'ordre, dès qu'ils apparaissent, et les
// supprime après confirmation TikTok. Pendant la conversion, met FFmpeg en
// pause quand MAX_LOCAL_SEGMENTS segments attendent sur le disque.
async function uploadSegmentsWorker(
  job,
  jobDir,
  { control, isFfmpegDone, getFfmpegError, resumed = false, getSourceBytes = null }
) {
  const initial = getJob(job.id) || job;
  const uploadedNames = new Set(
    (Array.isArray(initial.segments) ? initial.segments : [])
      .filter((entry) => entry?.segment && (entry?.webUri || entry?.bundle || entry?.hfPath))
      .map((entry) => entry.segment)
  );
  const hfMode = isHfEnabled();
  const adSiteMode = !hfMode && isAdSiteEnabled();
  const bundleLimits = adSiteBundleConfig();
  const bundleIndex = (Array.isArray(initial.bundles) ? initial.bundles : [])
    .map((bundle) => Number(/^bundle_(\d+)$/.exec(String(bundle?.id || ""))?.[1] || 0))
    .reduce((max, value) => Math.max(max, value + 1), 0);
  const bundler = adSiteMode
    ? new SegmentBundler({
        jobId: job.id,
        maxBytes: bundleLimits.maxBytes,
        maxSegments: bundleLimits.maxSegments,
        startIndex: bundleIndex,
      })
    : null;

  async function flushBundle(bundle) {
    if (!bundle) return;
    const stageNow = () => (isFfmpegDone() ? "uploading" : "converting");
    const uploaded = await uploadAdSiteBundle(bundle.buffer, bundle.name, {
      onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
        updateJob(job.id, {
          status: stageNow(),
          stage: "retrying",
          retry: {
            attempt,
            maxAttempts,
            delayMs: waitMs,
            label,
            code: Number.isFinite(error?.code) ? error.code : null,
            message: error?.message || null,
            segment: bundle.segments[0]?.segment || null,
            at: Date.now(),
          },
        });
        await persist(job, "nouvelle tentative bundle");
      },
    });
    const record = {
      id: bundle.id,
      name: bundle.name,
      url: uploaded.url,
      expiresAt: uploaded.expiresAt,
      bytes: bundle.bytes,
      segments: bundle.segments,
      uploadedAt: Date.now(),
      workerId: "local",
    };
    const current = getJob(job.id) || job;
    const patch = applyBundleToJob(current, record);
    const stage = stageNow();
    updateJob(job.id, {
      ...patch,
      status: stage,
      stage,
      retry: null,
      segmentsGenerated:
        patch.segments.length + bundler.count + listLocalSegments(jobDir).length,
    });
    await persist(job, "bundle ad-site envoyé");
  }

  const monitor = setInterval(() => {
    try {
      const handle = control?.();
      if (!handle) return;
      const local = listLocalSegments(jobDir);
      if (local.length >= MAX_LOCAL_SEGMENTS) handle.pause();
      else handle.resume();
    } catch {
      // FFmpeg déjà arrêté
    }
  }, MONITOR_INTERVAL_MS);
  monitor.unref?.();

  try {
    for (;;) {
      const current = getJob(job.id) || job;
      if (isFfmpegDone() && getFfmpegError()) throw getFfmpegError();

      if (isFfmpegDone() && !resumed) {
        if (current.stage === "converting" || current.status === "converting") {
          const local = listLocalSegments(jobDir);
          const uploadedList = Array.isArray(current.segments) ? current.segments : [];
          const total = uploadedList.length + local.length;
          updateJob(job.id, {
            status: "uploading",
            stage: "uploading",
            retry: null,
            segmentsTotal: total,
            segmentsGenerated: total,
            segmentsUploaded: uploadedList.length,
            uploadStartedAt: current.uploadStartedAt || Date.now(),
          });
          await persist(current, "début envoi");
        }
      }

      const local = listLocalSegments(jobDir);
      const next = local.find((name) => !uploadedNames.has(name));
      if (next) {
        const tsPath = path.join(jobDir, next);
        let tsBuffer;
        try {
          tsBuffer = await fsp.readFile(tsPath);
        } catch (err) {
          if (err?.code === "ENOENT") {
            uploadedNames.add(next);
            continue;
          }
          throw err;
        }
        if (adSiteMode) {
          if (bundler.wouldOverflow(tsBuffer.length)) await flushBundle(bundler.take());
          bundler.push(next, tsBuffer);
          uploadedNames.add(next);
          await fsp.rm(tsPath, { force: true });
          if (bundler.shouldFlush()) {
            await flushBundle(bundler.take());
          } else {
            const activeNow = getJob(job.id) || job;
            const count = Array.isArray(activeNow.segments) ? activeNow.segments.length : 0;
            updateJob(job.id, {
              segmentsGenerated: count + bundler.count + listLocalSegments(jobDir).length,
            });
          }
          continue;
        }
        if (hfMode) {
          // Un fichier par segment chiffré sur Hugging Face, chemin neutre
          // aléatoire ; le jeton reste côté serveur.
          const hfPath = newHfSegmentPath();
          const name = `${job.id}-${next.replace(/\.ts$/, "")}`;
          const stageNow = () => (isFfmpegDone() ? "uploading" : "converting");
          await uploadHfSegment(tsBuffer, hfPath, {
            onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
              updateJob(job.id, {
                status: stageNow(),
                stage: "retrying",
                retry: {
                  attempt,
                  maxAttempts,
                  delayMs: waitMs,
                  label,
                  code: Number.isFinite(error?.code) ? error.code : null,
                  message: error?.message || null,
                  segment: next,
                  at: Date.now(),
                },
              });
              await persist(job, "nouvelle tentative Hugging Face");
            },
          });
          const activeHf = getJob(job.id) || job;
          const listHf = Array.isArray(activeHf.segments) ? activeHf.segments : [];
          listHf.push({
            segment: next,
            name,
            storage: "hf",
            hfPath,
            bytes: tsBuffer.length,
          });
          uploadedNames.add(next);
          const stageHf = stageNow();
          updateJob(job.id, {
            storage: "hf",
            status: stageHf,
            stage: stageHf,
            retry: null,
            segments: listHf,
            segmentsUploaded: listHf.length,
            segmentsGenerated: listHf.length + listLocalSegments(jobDir).length,
          });
          await persist(job, "segment Hugging Face envoyé");
          await fsp.rm(tsPath, { force: true });
          continue;
        }
        const png = embedSegment(tsBuffer);
        const name = `${job.id}-${next.replace(/\.ts$/, "")}`;
        const stageNow = () => (isFfmpegDone() ? "uploading" : "converting");

        const webUri = await uploadPng(png, name, {
          onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
            updateJob(job.id, {
              status: stageNow(),
              stage: "retrying",
              retry: {
                attempt,
                maxAttempts,
                delayMs: waitMs,
                label,
                code: Number.isFinite(error?.code) ? error.code : null,
                message: error?.message || null,
                segment: next,
                at: Date.now(),
              },
            });
            await persist(job, "nouvelle tentative");
          },
        });

        const active = getJob(job.id) || job;
        const list = Array.isArray(active.segments) ? active.segments : [];
        list.push({ segment: next, name, webUri });
        uploadedNames.add(next);
        const stage = stageNow();
        updateJob(job.id, {
          status: stage,
          stage,
          retry: null,
          segments: list,
          segmentsUploaded: list.length,
          segmentsGenerated: list.length + listLocalSegments(jobDir).length,
        });
        await persist(job, "segment envoyé");
        // TikTok a confirmé l'image : le segment local n'est plus nécessaire.
        await fsp.rm(tsPath, { force: true });

        const moreExpected = !isFfmpegDone() || listLocalSegments(jobDir).length > 0;
        if (moreExpected) {
          const estimateTotal =
            active.segmentsTotal ||
            (active.convertDuration && active.segDuration
              ? Math.ceil(active.convertDuration / active.segDuration)
              : null) ||
            list.length + 1;
          await sleep(interSegmentDelayMs(estimateTotal));
        }
        continue;
      }

      if (isFfmpegDone()) {
        if (getFfmpegError()) throw getFfmpegError();
        break;
      }
      await sleep(SEGMENT_POLL_MS);
    }
  } finally {
    clearInterval(monitor);
  }

  // Tous les segments sont envoyés : finalisation.
  if (adSiteMode && bundler.count > 0) await flushBundle(bundler.take());
  const active = getJob(job.id) || job;
  const list = Array.isArray(active.segments) ? active.segments : [];
  if (list.length === 0) throw new Error("FFmpeg n'a produit aucun segment.");
  const playlistPath = path.join(jobDir, "master.m3u8");
  if (adSiteMode) {
    // La playlist FFmpeg (seg_XXXXX.ts) devient une playlist #EXT-X-BYTERANGE
    // pointant sur les bundles ad-site ; elle est validée juste après.
    let rawPlaylist = null;
    try {
      rawPlaylist = await fsp.readFile(playlistPath, "utf8");
    } catch {
      rawPlaylist = null;
    }
    if (!rawPlaylist || !rawPlaylist.startsWith("#EXTM3U")) {
      throw new Error("Playlist FFmpeg absente : regroupement ad-site impossible.");
    }
    const bundlePlaylist = buildBundlePlaylist(rawPlaylist, { jobId: job.id, segments: list });
    await writePlaylistFile(jobDir, playlistPath, bundlePlaylist);
  }
  let finalPlaylist;
  try {
    finalPlaylist = await ensureJobPlaylist(jobDir, playlistPath, { ...active, segments: list });
  } catch (err) {
    throw new Error(`Playlist finale invalide et impossible à reconstruire : ${err.message}`);
  }
  const duration =
    playlistDurationFromText(finalPlaylist) ||
    active.convertDuration ||
    active.duration ||
    null;
  updateJob(job.id, {
    status: "finalizing",
    stage: "finalizing",
    retry: null,
    segments: list,
    segmentsTotal: list.length,
    segmentsGenerated: list.length,
    segmentsUploaded: list.length,
    duration,
    convertOutTime: active.convertDuration || duration || active.convertOutTime,
    convertSpeed: null,
    uploadStartedAt: active.uploadStartedAt || Date.now(),
    finalizingStartedAt: Date.now(),
  });
  await persist(job, "finalisation");

  await attachFileIds(getJob(job.id) || job);
  const finalList = (getJob(job.id) || job).segments || list;
  const playerUrl = `/player.html?job=${job.id}`;
  // La source et les fichiers temporaires sont nettoyés AVANT de publier
  // « done » : un client qui voit le job terminé ne trouve plus de source.
  await cleanupDoneFiles(jobDir);
  const finalSize = unknownSourceSize(
    active,
    typeof getSourceBytes === "function" ? getSourceBytes() : null
  );
  updateJob(job.id, {
    status: "done",
    stage: "done",
    playerUrl,
    ...(finalSize ? { size: finalSize } : {}),
    segments: finalList,
    segmentsTotal: finalList.length,
    segmentsGenerated: finalList.length,
    segmentsUploaded: finalList.length,
    duration,
    finishedAt: Date.now(),
    retry: null,
  });
  await persist(job, "finale");
  notifyJobReady(getJob(job.id) || job);
  // Jeton public généré dès que la vidéo est prête (stable pour toujours).
  try {
    const finalOwner = (getJob(job.id) || job).owner;
    if (finalOwner) ensureItemPublicToken(finalOwner, job.id);
  } catch (err) {
    console.warn(`[job ${job.id}] jeton public :`, err.message);
  }

  // Sauvegarde automatique de l'archive sur Dropbox (si configuré), lancée en
  // arrière-plan : le contenu est déjà prêt et le worker peut prendre le
  // travail suivant sans attendre la construction et l'envoi du ZIP. Un échec
  // Dropbox n'enlève jamais le statut « prêt » ; le planificateur réessaie.
  if (config.dropboxConfigured) {
    void sendContentToDropbox(job.id, { automatic: true }).catch((err) => {
      console.warn(`[job ${job.id}] sauvegarde Dropbox :`, err.message);
    });
  }
}

// Conversion FFmpeg et envoi progressif en parallèle.
async function runFreshJob(job, jobDir, segDuration, input) {
  const playlistPath = path.join(jobDir, "master.m3u8");
  updateJob(job.id, {
    status: "converting",
    stage: "converting",
    error: null,
    finishedAt: null,
    retry: null,
    convertStartedAt: Date.now(),
    convertOutTime: 0,
    convertSpeed: null,
    encodeMode: null,
    encodeLabel: null,
    videoAction: null,
    audioAction: null,
    segmentsGenerated: 0,
    segmentsTotal: 0,
    segmentsUploaded: 0,
    segments: [],
    playerUrl: null,
  });
  await persist(job, "conversion");

  // Deuxième vérification juste avant FFmpeg : pour une source déjà stockée
  // (repli MP4, file distribuée, reprise), on contrôle sa taille réelle et on
  // vérifie l'espace libre restant, qui tient déjà compte de la place occupée
  // par cette source.
  if (input.type === "file") {
    const sourceStat = await fsp.stat(input.path).catch(() => null);
    if (sourceStat && sourceStat.size > MAX_UPLOAD_BYTES) {
      throw new Error("La vidéo dépasse la limite de 8 Go.");
    }
  }
  await checkDiskSpace({ dir: jobDir });

  // Nettoie d'éventuels restes d'une conversion précédente (reprise).
  try {
    const names = await fsp.readdir(jobDir);
    for (const name of names) {
      if (
        SEGMENT_RE.test(name) ||
        name === "master.m3u8" ||
        (name.endsWith(".tmp") && !name.startsWith(".job.json"))
      ) {
        await fsp.rm(path.join(jobDir, name), { force: true }).catch(() => {});
      }
    }
  } catch {
    // dossier vide ou absent
  }

  // Détecte le format avant FFmpeg : copie sans perte si H.264 8 bits 4:2:0
  // sans rotation + AAC-LC, sinon conversion H.264 CRF 19 à la même résolution.
  // Pour un flux, le début est mémorisé puis rejoué intégralement devant FFmpeg.
  let ffmpegInputStream = input.type === "stream" ? input.stream : null;
  let hlsPlan = null;
  if (input.type === "file") {
    hlsPlan = await planHlsFileInput(input.path, { segDuration });
  } else {
    const prepared = await planHlsStreamInput(input.stream, { probeDir: jobDir, segDuration });
    hlsPlan = prepared.plan;
    ffmpegInputStream = prepared.stream;
  }
  updateJob(job.id, {
    encodeMode: hlsPlan.mode,
    encodeLabel: hlsPlan.label,
    videoAction: hlsPlan.videoAction,
    audioAction: hlsPlan.audioAction,
  });
  console.log(
    `[job ${job.id}] ${hlsPlan.label}${hlsPlan.reasons?.length ? ` (${hlsPlan.reasons.join(" ; ")})` : ""}`
  );
  await saveJob(getJob(job.id) || job).catch(() => {});

  const args = hlsEncodeArgs({
    inputArg: input.path,
    inputStream: input.type === "stream",
    jobDir,
    playlistPath,
    segDuration,
    plan: hlsPlan,
  });

  let ffmpegDone = false;
  let ffmpegError = null;
  let uploadError = null;
  let control = null;

  let durationUnknownLogged = false;
  const ffmpegPromise = runFfmpeg(args, {
    inputStream: input.type === "stream" ? ffmpegInputStream : null,
    onMeta(duration) {
      // MP4 fragmenté sans durée dans l'en-tête : sur un flux, FFmpeg n'annonce
      // que la durée du premier fragment. On ignore cette valeur (la durée
      // finale vient de la playlist) au lieu de bloquer le pourcentage à 50 %.
      if (input.durationKnown === false) {
        if (!durationUnknownLogged) {
          durationUnknownLogged = true;
          console.log(
            `[job ${job.id}] durée totale absente de l'en-tête (MP4 fragmenté) : progression d'après les octets de la source.`
          );
        }
        return;
      }
      updateJob(job.id, { convertDuration: duration, duration });
    },
    onProgress({ outTime, speed }) {
      const current = getJob(job.id) || job;
      updateJob(job.id, {
        convertOutTime: outTime,
        convertSpeed: speed,
        segmentsGenerated: (current.segments?.length || 0) + listLocalSegments(jobDir).length,
      });
    },
    // Surveille l'espace libre pendant l'encodage : seuls les segments en
    // cours et une réserve sont nécessaires (la source n'est pas sur disque).
    async shouldStop() {
      const freeBytes = await getFreeBytes(jobDir);
      if (freeBytes == null) return null;
      const observed = await maxLocalSegmentBytes(jobDir);
      const neededNow = runtimeNeededBytes(observed);
      if (freeBytes >= neededNow) return null;
      return new DiskSpaceError(
        formatDiskSpaceError({ freeBytes, neededBytes: neededNow, phase: "during" }),
        { freeBytes, neededBytes: neededNow, phase: "during" }
      );
    },
    onControl(handle) {
      control = handle;
    },
  })
    .catch((err) => {
      ffmpegError = err;
    })
    .finally(() => {
      ffmpegDone = true;
    });

  const uploadPromise = uploadSegmentsWorker(job, jobDir, {
    control: () => control,
    isFfmpegDone: () => ffmpegDone,
    getFfmpegError: () => ffmpegError,
    getSourceBytes:
      typeof input?.sourceBytes === "function" ? input.sourceBytes : null,
  }).catch((err) => {
    uploadError = err;
    control?.abort(err);
  });

  await Promise.all([ffmpegPromise, uploadPromise]);
  if (uploadError) throw uploadError;
  if (ffmpegError) throw ffmpegError;
}

// Exécute un job distribué sur le worker local intégré au serveur (même
// processus). Selon la source : relais en flux du navigateur, lien distant lu
// directement en flux (aucun stockage), ou ancienne source déjà sur disque.
export async function runQueuedLocalJob(job) {
  const jobDir = path.join(config.outputsDir, job.id);
  const current = getJob(job.id) || job;
  const segDuration = Number(current.segDuration) || 6;
  const sourceMode = current.sourceMode || "file";
  try {
    if (sourceMode === "relay") {
      const relay = attachRelayLocal(current.id);
      if (!relay.ok) {
        await failJob(
          current,
          new Error(relay.error || "Envoi de la vidéo introuvable pour ce traitement.")
        );
        return;
      }
      try {
        await runFreshJob(current, jobDir, segDuration, {
          type: "stream",
          stream: relay.stream,
        });
      } catch (err) {
        if (!relay.session.failed) {
          abortRelayUpload(current.id, err);
          await failJob(getJob(current.id) || current, err);
        }
      } finally {
        abortRelayUpload(current.id, new Error("Conversion terminée."));
      }
      return;
    }
    if (sourceMode === "remote") {
      const source = current.sourceRemote;
      if (!source || typeof source.url !== "string") {
        await failJob(current, new Error("Lien source introuvable pour ce traitement."));
        return;
      }
      const media = await openRemoteMedia(source.url, {
        referer: source.referer || undefined,
        origin: source.origin || undefined,
        idleTimeoutMs: config.remote.idleTimeoutMs,
        totalTimeoutMs: config.remote.totalTimeoutMs,
        allowPrivateHosts: config.remote.allowPrivateHosts,
      });
      let sourceBytes = 0;
      const countedStream = Readable.from(
        (async function* () {
          for await (const chunk of media.stream) {
            sourceBytes += chunk.length;
            yield chunk;
          }
        })()
      );
      try {
        await runFreshJob(current, jobDir, segDuration, {
          type: "stream",
          stream: countedStream,
          sourceBytes: () => sourceBytes,
        });
      } catch (err) {
        try {
          media.stream.destroy();
        } catch {}
        throw err;
      }
      return;
    }
    const sourcePath = path.join(jobDir, "source");
    if (!fs.existsSync(sourcePath)) {
      await failJob(
        current,
        new Error("Vidéo source introuvable sur le serveur pour ce traitement.")
      );
      return;
    }
    await runFreshJob(current, jobDir, segDuration, {
      type: "file",
      path: sourcePath,
    });
  } catch (err) {
    await failJob(getJob(job.id) || current, err);
  } finally {
    const latest = getJob(job.id);
    if (latest) {
      updateJob(job.id, { leaseId: null, leaseExpiresAt: null, leasedAt: null });
      await saveJob(getJob(job.id) || latest).catch(() => {});
    }
  }
}

// Finalise un job traité par un worker externe : la playlist a été écrite par
// le serveur à partir de celle du worker, les segments sont déjà sur TikTok.
// Le serveur garde la main sur l'état, le jeton public et Dropbox.
export async function finalizeWorkerJob(job, { duration = null, sourceBytes = null } = {}) {
  const jobDir = path.join(config.outputsDir, job.id);
  const current = getJob(job.id) || job;
  const list = Array.isArray(current.segments) ? current.segments : [];
  if (list.length === 0) {
    throw new Error("Aucun segment n'a été envoyé par le worker.");
  }
  const playlistPath = path.join(jobDir, "master.m3u8");
  let finalPlaylist;
  try {
    finalPlaylist = await ensureJobPlaylist(jobDir, playlistPath, { ...current, id: job.id, segments: list });
  } catch (err) {
    throw new Error(`Playlist master.m3u8 absente ou invalide et impossible à reconstruire : ${err.message}`);
  }
  const finalDuration =
    (Number.isFinite(duration) && duration > 0 ? duration : null) ||
    playlistDurationFromText(finalPlaylist) ||
    current.convertDuration ||
    current.duration ||
    null;
  updateJob(job.id, {
    status: "finalizing",
    stage: "finalizing",
    retry: null,
    segments: list,
    segmentsTotal: list.length,
    segmentsGenerated: list.length,
    segmentsUploaded: list.length,
    duration: finalDuration,
    convertOutTime: current.convertDuration || finalDuration || current.convertOutTime,
    convertSpeed: null,
    uploadStartedAt: current.uploadStartedAt || Date.now(),
    finalizingStartedAt: Date.now(),
    error: null,
    finishedAt: null,
  });
  await persist(getJob(job.id) || job, "finalisation");

  await attachFileIds(getJob(job.id) || job);
  const marked = getJob(job.id) || job;
  const finalList = marked.segments || list;
  const playerUrl = `/player.html?job=${job.id}`;
  // La source et les fichiers temporaires sont nettoyés, et job.json est
  // écrit avec le statut « done », AVANT de publier « done » en mémoire :
  // Status et /api/jobs ne voient un contenu prêt que lorsque tout est fini.
  await cleanupDoneFiles(jobDir);
  const finalSize = unknownSourceSize(current, sourceBytes);
  const finalFields = {
    status: "done",
    stage: "done",
    playerUrl,
    ...(finalSize ? { size: finalSize } : {}),
    segments: finalList,
    segmentsTotal: finalList.length,
    segmentsGenerated: finalList.length,
    segmentsUploaded: finalList.length,
    duration: finalDuration,
    finishedAt: Date.now(),
    retry: null,
    leaseId: null,
    leasedAt: null,
    leaseExpiresAt: null,
    completing: false,
    needsCleanup: false,
    sourceRetained: null,
  };
  await saveJob({ ...marked, ...finalFields }).catch((err) =>
    console.warn(`[job ${job.id}] sauvegarde finale :`, err.message)
  );
  updateJob(job.id, finalFields);
  notifyJobReady(getJob(job.id) || marked);
  try {
    if (marked.owner) ensureItemPublicToken(marked.owner, job.id);
  } catch (err) {
    console.warn(`[job ${job.id}] jeton public :`, err.message);
  }

  // Envoi en arrière-plan : la réponse /complete rend la main au worker tout
  // de suite (il peut réclamer le contenu suivant) sans attendre Dropbox.
  if (config.dropboxConfigured) {
    void sendContentToDropbox(job.id, { automatic: true }).catch((err) => {
      console.warn(`[job ${job.id}] sauvegarde Dropbox :`, err.message);
    });
  }
  return getJob(job.id) || job;
}

// Retrouve tous les segments d'un job en échec depuis job.json (anciens
// formats compris) et, si besoin, depuis les images TikTok de la bibliothèque.
async function recoverJobSegments(job) {
  let libraryImages = [];
  if (config.tiktokConfigured) {
    try {
      const library = await listLibrary();
      const prefix = `${job.id}-seg_`;
      libraryImages = library.filter((image) =>
        String(image?.name || "").startsWith(prefix)
      );
    } catch (err) {
      console.warn(`[job ${job.id}] bibliothèque TikTok indisponible pour la reprise :`, err.message);
    }
  }
  return collectJobSegments(job, { libraryImages });
}

// Finalise un job dont tous les segments sont déjà envoyés à TikTok, sans
// refaire la conversion ni renvoyer la source. La playlist existante est
// gardée si elle est valide ; sinon elle est reconstruite à partir des
// segments et de la durée connue. Un jeton manquant (ancien job) est régénéré.
async function finalizeFromStoredSegments(job, recoveredSegments = null) {
  const id = job.id;
  const jobDir = path.join(config.outputsDir, id);
  const list = (Array.isArray(recoveredSegments) ? recoveredSegments : [])
    .filter((entry) => entry && SEGMENT_RE.test(String(entry.segment || "")))
    .map((entry) => ({ ...entry }));
  const total = list.length;
  const expected = Math.max(
    requiredSegmentTotal(job),
    Number(job.segmentsUploaded) || 0,
    Array.isArray(job.segments) ? job.segments.length : 0
  );
  if (total === 0 || (expected > 0 && total < expected)) {
    throw resumeError(
      `Impossible de reprendre : il manque ${Math.max(0, expected - total)} segment(s) sur ${expected || total}.`,
      409
    );
  }
  if (!fs.existsSync(path.join(jobDir, "enc.key"))) {
    throw resumeError(
      "Impossible de reprendre : la clé AES (enc.key) est absente du dossier du contenu.",
      409
    );
  }
  const token =
    typeof job.token === "string" && job.token
      ? job.token
      : randomBytes(16).toString("base64url");
  const preparedJob = {
    ...(getJob(id) || job),
    token,
    segments: list,
    segmentsTotal: total,
    segmentsGenerated: total,
    segmentsUploaded: total,
  };
  const playlistPath = path.join(jobDir, "master.m3u8");
  let playlist = null;
  try {
    playlist = await fsp.readFile(playlistPath, "utf8");
  } catch {
    playlist = null;
  }
  let ensured;
  try {
    ensured = ensureValidPlaylist(playlist, preparedJob);
  } catch (err) {
    throw resumeError(`Impossible de reconstruire la playlist : ${err.message}`, 409);
  }
  if (!playlist || ensured.rebuilt) {
    await writePlaylistFile(jobDir, playlistPath, ensured.playlist);
  }
  updateJob(id, {
    token,
    status: "finalizing",
    stage: "finalizing",
    error: null,
    finishedAt: null,
    retry: null,
    segments: list,
    segmentsTotal: total,
    segmentsGenerated: total,
    segmentsUploaded: total,
    workerId: null,
    workerName: null,
    leaseId: null,
    leasedAt: null,
    leaseExpiresAt: null,
    completing: true,
    needsCleanup: false,
    sourceReady: true,
  });
  await saveJob(getJob(id) || preparedJob).catch(() => {});
  try {
    await finalizeWorkerJob(getJob(id) || preparedJob, {
      duration: job.duration || job.convertDuration || null,
    });
  } catch (err) {
    const message = `Finalisation impossible après l'envoi des ${total} segments : ${err?.userMessage || err?.message || "erreur inconnue"}. Les segments sont conservés : utilise « Reprendre » pour réessayer sans renvoyer la vidéo.`;
    updateJob(id, {
      status: "error",
      stage: "error",
      error: message,
      finishedAt: Date.now(),
      retry: null,
      completing: false,
    });
    await saveJob(getJob(id) || job).catch(() => {});
    throw resumeError(message, 502);
  }
  return getJob(id) || job;
}

// Reprend un contenu en échec depuis Contenus.
// - Si les segments locaux sont complets : l'envoi reprend au premier segment
//   non envoyé, sans refaire la conversion ni renvoyer les segments déjà là.
// - Sinon : les anciens segments TikTok sont retirés et la conversion repart
//   de zéro avec la vidéo d'origine (repli MP4 conservé sur disque). Pour une
//   vidéo lue en flux, aucune source n'est gardée : un message clair le dit.
export async function resumeJob(id) {
  const job = getJob(id);
  if (!job) throw resumeError("Contenu introuvable.", 404);
  if (resumingJobs.has(id)) throw resumeError("Reprise déjà en cours pour ce contenu.", 409);
  if (["downloading", "queued", "converting", "uploading", "finalizing"].includes(job.status)) {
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

    // Tous les segments sont déjà sur TikTok (ou retrouvés dans la
    // bibliothèque) : on finalise directement, sans source ni conversion.
    const recovered = await recoverJobSegments(job);
    const keyFilePresent = fs.existsSync(path.join(jobDir, "enc.key"));
    if (recovered.hasAll && keyFilePresent) {
      await finalizeFromStoredSegments(job, recovered.segments);
      resumingJobs.delete(id);
      const total = recovered.segments.length;
      return { mode: "finalize", resumedFrom: total, total, alreadySent: total };
    }
    if (recovered.hasAll && !keyFilePresent) {
      // Sans clé AES, les segments déjà envoyés sont illisibles : on ne peut
      // reprendre qu'en relançant une conversion complète depuis la source.
      const sourceMode = job.sourceMode || "file";
      const hasSourceForRestart =
        fs.existsSync(path.join(jobDir, "source")) ||
        (job.queue === "distributed" &&
          ((sourceMode === "remote" && typeof job.sourceRemote?.url === "string") ||
            (sourceMode === "relay" && Boolean(job.sourceRetained?.workerId))));
      if (!hasSourceForRestart) {
        throw resumeError(
          "Impossible de reprendre : la clé AES (enc.key) est absente du dossier du contenu et la vidéo source n'est plus disponible pour relancer la conversion. Renvoie la vidéo pour recommencer.",
          409
        );
      }
    }

    // Job de la file distribuée : on le remet en file après avoir nettoyé les
    // anciens segments TikTok et les fichiers locaux. Le worker le reprendra
    // depuis la vidéo source (lien, fichier serveur ou vidéo conservée sur
    // son propre disque après un envoi relayé).
    if (job.queue === "distributed") {
      const sourcePath = path.join(jobDir, "source");
      const sourceMode = job.sourceMode || "file";
      const retainedSource =
        sourceMode === "relay" && Boolean(job.sourceRetained?.workerId);
      if (sourceMode === "relay" && !retainedSource) {
        const uploaded = recovered.segments.length;
        const expected = Math.max(recovered.expected, Number(job.segmentsTotal) || 0);
        const required = Math.max(recovered.required, Number(job.segmentsTotal) || 0);
        throw resumeError(
          required > 0 && uploaded < required
            ? `Impossible de reprendre : il manque ${required - uploaded} segment(s) sur ${expected} (absents de job.json et de la bibliothèque TikTok) et la vidéo envoyée en flux n'est pas conservée sur le serveur. Renvoie la vidéo pour recommencer.`
            : "Impossible de reprendre : la vidéo envoyée en flux n'est pas conservée sur le serveur. Renvoie la vidéo pour recommencer.",
          409
        );
      }
      const remoteSource =
        sourceMode === "remote" && typeof job.sourceRemote?.url === "string"
          ? job.sourceRemote
          : null;
      if (!remoteSource && !retainedSource && !fs.existsSync(sourcePath)) {
        throw resumeError(
          "Impossible de reprendre : la vidéo source n'est plus disponible sur le serveur. Supprime ce contenu et renvoie la vidéo.",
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
        // Seules les images dont le nom porte l'identifiant de CE contenu sont
        // supprimées : un file_id présent dans job.json ne suffit pas.
        const owned = new Set();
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
      for (const name of listLocalSegments(jobDir)) {
        await fsp.rm(path.join(jobDir, name), { force: true });
      }
      await fsp.rm(path.join(jobDir, "master.m3u8"), { force: true });
      await fsp.rm(path.join(jobDir, "enc.keyinfo"), { force: true });
      await removeTempFiles(jobDir);
      const token = await prepareKey(id, jobDir);
      updateJob(id, {
        token,
        inputMode: remoteSource ? "remote" : "spool",
        // sourceRetained est conservé pour que le worker qui détient la vidéo
        // relayée la reprenne depuis son disque.
        sourceRetained: retainedSource ? job.sourceRetained : null,
        queue: "distributed",
        execution: "worker",
        status: "queued",
        stage: "queued",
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
        convertStartedAt: null,
        uploadStartedAt: null,
        finalizingStartedAt: null,
        playerUrl: null,
        workerId: null,
        workerName: null,
        leaseId: null,
        leasedAt: null,
        leaseExpiresAt: null,
        attempts: 0,
        needsCleanup: false,
        sourceReady: true,
        restartedAt: Date.now(),
      });
      const activeJob = getJob(id);
      await saveJob(activeJob);
      wakeLocalWorker();
      resumingJobs.delete(id);
      return { mode: "queued", resumedFrom: 1, total: 0, alreadySent: 0 };
    }

    const segDuration = Number(job.segDuration) || 6;
    const expectedTotal = Number(job.segmentsTotal) || 0;
    const uploaded = (Array.isArray(job.segments) ? job.segments : []).filter(
      (entry) => entry?.segment && entry?.webUri
    );
    const localSegments = listLocalSegments(jobDir);
    const hasPlaylist = fs.existsSync(path.join(jobDir, "master.m3u8"));
    const hasKey = fs.existsSync(path.join(jobDir, "enc.key"));
    // Deux cas : ancien pipeline (tous les segments sont encore locaux) ou
    // pipeline en flux (seuls les segments restant à envoyer sont locaux).
    const canContinue =
      expectedTotal > 0 &&
      hasPlaylist &&
      hasKey &&
      uploaded.length < expectedTotal &&
      (localSegments.length === expectedTotal ||
        localSegments.length === expectedTotal - uploaded.length);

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

      void uploadSegmentsWorker(activeJob, jobDir, {
        control: () => null,
        isFfmpegDone: () => true,
        getFfmpegError: () => null,
        resumed: true,
      }).catch(async (err) => {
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
      if (job.inputMode === "stream") {
        throw resumeError(
          "Impossible de reprendre automatiquement : la vidéo a été lue en flux sans être conservée sur le disque. Les segments déjà envoyés restent sur TikTok pour ce contenu ; renvoie la vidéo pour recommencer.",
          409
        );
      }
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
    await removeTempFiles(jobDir);

    const token = await prepareKey(id, jobDir);
    updateJob(id, {
      token,
      inputMode: "spool",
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

    void runFreshJob(activeJob, jobDir, segDuration, {
      type: "file",
      path: sourcePath,
    }).catch(async (err) => {
      await failJob(activeJob, err);
    });

    return { mode: "restart", resumedFrom: 1, total: 0, alreadySent: 0 };
  } catch (err) {
    resumingJobs.delete(id);
    throw err;
  }
}
