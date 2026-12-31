// Worker FFmpeg externe : se connecte au serveur tk-cdn avec un jeton, réclame
// les jobs en attente, télécharge la vidéo source, convertit en segments HLS
// AES-128 (même pipeline que le serveur), envoie les PNG à TikTok et renvoie
// progression, segments et playlist au serveur. Le serveur reste la source de
// vérité (comptes, médias, état, clé, Dropbox).
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { config } from "./config.js";
import {
  checkDiskSpace,
  checkSpoolDiskSpace,
  DiskSpaceError,
  estimateRequiredBytes,
  formatDiskSpaceError,
  formatMo,
  getFreeBytes,
  RUNTIME_RESERVE_BYTES,
  runtimeNeededBytes,
} from "./disk.js";
import {
  ffmpegResourceSummary,
  hlsEncodeArgs,
  mp4DurationStateFromHeader,
  planHlsFileInput,
  planHlsStreamInput,
  runFfmpeg,
} from "./ffmpeg.js";
import { embedSegment } from "./png.js";
import { openRemoteMedia, openRemoteRange, RemoteMediaError } from "./remote-media.js";
import { adSiteBundleConfig, isAdSiteEnabled, uploadAdSiteBundle, uploadPng } from "./tiktok.js";
import { buildBundlePlaylist, SegmentBundler } from "./bundle.js";
import {
  deleteHfSegments,
  isHfEnabled,
  newHfSegmentPath,
  uploadHfSegments,
} from "./huggingface.js";
import { computeInstalledWorkerVersion } from "./worker-package.js";
import {
  performWorkerUpdate,
  removeWorkerPidFile,
  spawnWorkerProcess,
  writeWorkerPidFile,
} from "./worker-update.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
// Envoi Hugging Face par groupes : au plus 8 segments et 16 Mo en mémoire,
// un seul lot LFS et un seul commit par groupe.
const HF_BATCH_MAX_SEGMENTS = 8;
const HF_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_ID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024 * 1024;
// Un téléchargement de lien distant (plages parallèles) reste plafonné à 2 h
// par tentative (WORKER_SOURCE_TIMEOUT_MS). Pour un flux relayé (fichier
// envoyé), la conversion peut durer plus d'une heure : seul un flux sans
// aucune donnée pendant 10 minutes est interrompu, jamais une conversion
// active ou une finalisation en cours.
export const SOURCE_DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const SOURCE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const SNIFF_MAX_BYTES = 1024 * 1024;
const PARALLEL_RANGE_MIN_BYTES = 32 * 1024;
// Une plage interrompue (connexion coupée, serveur instable) est reprise à
// l'octet reçu au lieu de faire échouer tout le téléchargement.
const RANGE_RETRY_ATTEMPTS = 3;
const RANGE_RETRY_DELAY_MS = 800;
// Taille des blocs lus dans un fichier source en cours d'écriture (relais).
const SPOOL_READ_CHUNK_BYTES = 1024 * 1024;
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

class LeaseLostError extends Error {
  constructor(message) {
    super(message);
    this.name = "LeaseLostError";
    this.leaseLost = true;
  }
}

class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthError";
  }
}

function intEnv(name, fallback, min, max) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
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

function interSegmentDelayMs(total) {
  if (total >= 60) return 600;
  if (total >= 20) return 350;
  return 150;
}

function applyTikTokConfig(tiktok, ownTikTok) {
  if (!tiktok || typeof tiktok !== "object") return;
  if (!ownTikTok && tiktok.orgId && tiktok.cookie) {
    config.tiktok.orgId = String(tiktok.orgId);
    config.tiktok.cookie = String(tiktok.cookie);
    config.tiktok.csrfToken = String(tiktok.csrfToken || "");
    config.tiktokConfigured = true;
  }
  // Configuration ad-site : fournie par le Dashboard dans la réponse du claim
  // (sauf si le worker a déjà sa propre URL d'envoi dans son .env).
  if (tiktok.adSite && typeof tiktok.adSite === "object") {
    if (!ownTikTok || !config.tiktok.adSite?.uploadUrl) {
      const current = config.tiktok.adSite || {};
      const incoming = tiktok.adSite;
      config.tiktok.adSite = {
        ...current,
        ...(incoming.uploadUrl ? { uploadUrl: String(incoming.uploadUrl) } : {}),
        ...(incoming.cookie ? { cookie: String(incoming.cookie) } : {}),
        ...(incoming.csrfToken ? { csrfToken: String(incoming.csrfToken) } : {}),
        ...(incoming.origin ? { origin: String(incoming.origin) } : {}),
        ...(incoming.referer ? { referer: String(incoming.referer) } : {}),
        ...(incoming.advertiserId ? { advertiserId: String(incoming.advertiserId) } : {}),
        ...(incoming.accessToken ? { accessToken: String(incoming.accessToken) } : {}),
        ...(incoming.fileField ? { fileField: String(incoming.fileField) } : {}),
        ...(Array.isArray(incoming.cdnHosts) && incoming.cdnHosts.length > 0
          ? { cdnHosts: incoming.cdnHosts.map((host) => String(host).toLowerCase()) }
          : {}),
      };
    }
  }
  if (tiktok.bundle && typeof tiktok.bundle === "object" && config.tiktok.adSite) {
    const targetBytes = Number(tiktok.bundle.targetBytes);
    const maxSegments = Number(tiktok.bundle.maxSegments);
    if (Number.isFinite(targetBytes) && targetBytes > 0) {
      config.tiktok.adSite.bundleTargetBytes = targetBytes;
    }
    if (Number.isFinite(maxSegments) && maxSegments > 0) {
      config.tiktok.adSite.bundleMaxSegments = Math.floor(maxSegments);
    }
  }
  // Configuration Hugging Face fournie par le Dashboard avec le job (le worker
  // n'a pas besoin de son propre HF_TOKEN dans son .env). Le jeton reste en
  // mémoire et n'est jamais journalisé.
  if (tiktok.hf && typeof tiktok.hf === "object" && !String(config.hf?.token || "").trim()) {
    if (typeof tiktok.hf.token === "string" && tiktok.hf.token.trim()) {
      config.hf = config.hf || {};
      config.hf.token = tiktok.hf.token.trim();
      config.hfConfigured = true;
    }
    if (
      typeof tiktok.hf.repo === "string" &&
      tiktok.hf.repo.trim() &&
      (!config.hf?.repo || config.hf.repo === "snapttkk/tk-cdn")
    ) {
      config.hf = config.hf || {};
      config.hf.repo = tiktok.hf.repo.trim();
    }
  }
}

function markLeaseLost(state, reason) {
  if (!state || state.leaseLost) return;
  state.leaseLost = true;
  state.abortReason = reason;
  try {
    state.abortController?.abort(new Error(reason));
  } catch {}
  try {
    state.control?.abort(new LeaseLostError(reason));
  } catch {}
}

// ---------- Source lue en flux et repli MP4 ----------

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
function sniffSourceStream(stream) {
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

function createSourceAbort(state) {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = intEnv(
    "WORKER_SOURCE_TIMEOUT_MS",
    SOURCE_DOWNLOAD_TIMEOUT_MS,
    60_000,
    24 * 60 * 60 * 1000
  );
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort(new Error("Téléchargement du lien source trop long (délai maximal dépassé)."));
    } catch {}
  }, timeoutMs);
  timer.unref?.();
  const onLease = () => {
    try {
      controller.abort(new LeaseLostError(state.abortReason || "Réservation perdue."));
    } catch {}
  };
  if (state.leaseLost) onLease();
  else state.abortController.signal.addEventListener("abort", onLease, { once: true });
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    dispose() {
      clearTimeout(timer);
      state.abortController.signal.removeEventListener("abort", onLease);
    },
  };
}

function relayErrorWithUserMessage(message) {
  const err = new Error(message);
  err.userMessage = message;
  return err;
}

function classifySourceError(err, state, abort) {
  if (state.leaseLost || err instanceof LeaseLostError) {
    return err instanceof LeaseLostError
      ? err
      : new LeaseLostError(state.abortReason || "Réservation perdue.");
  }
  if (err instanceof AuthError) return err;
  if (abort?.timedOut) {
    return relayErrorWithUserMessage(
      "Téléchargement du lien source trop long (délai maximal dépassé)."
    );
  }
  const rawMessage = err?.userMessage || err?.message || "Téléchargement du lien source impossible.";
  const message = /premature close|aborted/i.test(String(err?.code || ""))
    ? `Téléchargement de la source interrompu : ${rawMessage}.`
    : rawMessage;
  const wrapped = relayErrorWithUserMessage(message);
  wrapped.code = err?.code;
  wrapped.retryable = !(
    err?.code === "DISK_FULL" ||
    err?.code === "ENOSPC" ||
    (err instanceof RemoteMediaError && err.statusCode && err.statusCode < 500)
  );
  return wrapped;
}

// Enveloppe un flux source : compte les octets reçus, met à jour la progression
// du job et vérifie la taille annoncée à la fin. Le préfixe déjà lu pour la
// détection du format est renvoyé avant le reste du flux.
function trackSourceStream(
  stream,
  prefixChunks,
  expectedSize,
  { state, onBytes, cleanup, keepOpen = false, onReadEnd = null }
) {
  let received = 0;
  let disposed = false;
  const release = () => {
    if (disposed) return;
    disposed = true;
    try {
      stream.destroy();
    } catch {}
    cleanup?.();
  };
  const dispose = () => {
    // keepOpen : FFmpeg a fini de lire la source mais la connexion reste
    // ouverte jusqu'à la fin de la finalisation (un flux relayé n'est fermé
    // qu'une fois le job prêt ou réellement en échec).
    if (keepOpen) return;
    release();
  };
  async function* generate() {
    try {
      const push = (chunk) => {
        if (state.leaseLost) {
          throw new LeaseLostError(state.abortReason || "Réservation perdue.");
        }
        received += chunk.length;
        if (received > MAX_SOURCE_BYTES) {
          throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
        }
        onBytes?.(received, expectedSize);
        return chunk;
      };
      for (const chunk of prefixChunks || []) {
        yield push(chunk);
      }
      for await (const chunk of stream) {
        yield push(chunk);
      }
      if (received <= 0) {
        throw relayErrorWithUserMessage("La vidéo source téléchargée est vide.");
      }
      if (expectedSize != null && received !== expectedSize) {
        throw relayErrorWithUserMessage(
          `Téléchargement incomplet : ${received} octets reçus sur ${expectedSize} annoncés (fichier tronqué ou altéré).`
        );
      }
    } finally {
      onReadEnd?.();
      if (!keepOpen) release();
    }
  }
  const out = Readable.from(generate());
  out.once("close", dispose);
  out.releaseSource = release;
  return out;
}

// Connexions Range réellement utilisées : la variable du worker est
// prioritaire ; sinon la valeur du Dashboard (payload) ; 0 ou absent = 4.
// Avant, un Dashboard non réglé envoyait 0 et le worker le transformait en
// 1 : un gros lien distant était téléchargé par une seule connexion lente.
export function resolveRangeConnections(env = process.env, payloadValue = undefined) {
  const envRaw = String(env.WORKER_RANGE_CONNECTIONS ?? "").trim();
  const envValue = envRaw ? Number(envRaw) : NaN;
  if (Number.isFinite(envValue) && envValue >= 1) {
    return Math.min(8, Math.max(1, Math.round(envValue)));
  }
  const payload = Number(payloadValue);
  if (Number.isFinite(payload) && payload >= 1) {
    return Math.min(8, Math.max(1, Math.round(payload)));
  }
  return 4;
}

// Découpage d'un gros fichier distant en petits morceaux téléchargés par
// plusieurs connexions Range en parallèle. Chaque morceau fait au plus 8 Mo
// (départ rapide de FFmpeg, environ 5 s à 1,5 Mo/s) ; seuls quelques morceaux
// d'avance sont téléchargés (64 Mo au plus), ce qui borne le disque utilisé
// et évite de télécharger tout le fichier si le job s'arrête.
const RANGE_CHUNK_MAX_BYTES = 8 * 1024 * 1024;
const RANGE_CHUNK_MIN_BYTES = 8 * 1024;
const RANGE_AHEAD_MIN_CHUNKS = 8;

export function rangeChunkPlan(size, connections) {
  const total = Math.floor(Number(size));
  if (!Number.isFinite(total) || total <= 0) {
    return { concurrency: 1, chunks: [], maxAhead: 1, chunkBytes: 0, windowBytes: 0 };
  }
  const concurrency = Math.max(2, Math.min(8, Math.round(Number(connections)) || 4));
  const maxAhead = Math.max(concurrency * 2, RANGE_AHEAD_MIN_CHUNKS);
  const chunkBytes = Math.min(
    RANGE_CHUNK_MAX_BYTES,
    Math.max(RANGE_CHUNK_MIN_BYTES, Math.ceil(total / maxAhead))
  );
  const chunks = [];
  for (let start = 0, index = 0; start < total; start += chunkBytes) {
    const end = Math.min(total - 1, start + chunkBytes - 1);
    chunks.push({ index, start, end, size: end - start + 1 });
    index += 1;
  }
  return {
    concurrency,
    chunks,
    maxAhead,
    chunkBytes,
    windowBytes: Math.min(total, maxAhead * chunkBytes),
  };
}

function buildRanges(size, connections) {
  const count = Math.max(2, Math.min(8, Math.round(connections) || 4));
  const partSize = Math.ceil(size / count);
  const ranges = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * partSize;
    if (start >= size) break;
    const end = Math.min(size - 1, start + partSize - 1);
    ranges.push({ index, start, end, size: end - start + 1 });
  }
  return ranges;
}

function remoteOpenOptions(remote, extra = {}) {
  return {
    referer: remote.referer || undefined,
    origin: remote.origin || undefined,
    idleTimeoutMs: config.remote.idleTimeoutMs,
    totalTimeoutMs: config.remote.totalTimeoutMs,
    allowPrivateHosts: config.remote.allowPrivateHosts,
    ...extra,
  };
}

// Limite de segments locaux en attente d'envoi TikTok sur le worker : plus la
// valeur est haute, moins FFmpeg est mis en pause pendant les envois lents.
function localSegmentLimit() {
  return intEnv("WORKER_LOCAL_SEGMENTS", 4, 1, 32);
}

function createSpoolWaiter() {
  const waiters = new Set();
  return {
    notify() {
      for (const wake of [...waiters]) {
        waiters.delete(wake);
        wake();
      }
    },
    wait(ms = 500) {
      return new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(() => {
          waiters.delete(wake);
          resolve();
        }, ms);
        timer.unref?.();
        waiters.add(wake);
      });
    },
  };
}

// Écrit un bloc à une position précise du fichier, en bouclant sur les
// écritures partielles.
async function writeBufferAt(handle, chunk, position) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
      position + offset
    );
    if (!bytesWritten) throw new Error("Écriture du fichier source impossible.");
    offset += bytesWritten;
  }
}

// Une plage peut être reprise sur une nouvelle connexion si l'erreur est
// temporaire (coupure, serveur instable) et que le téléchargement n'est pas
// volontairement arrêté.
function canRetryRange(err, state, abort, fatalError = null) {
  if (fatalError) return false;
  if (state.leaseLost || err?.leaseLost || err instanceof LeaseLostError) return false;
  if (abort?.signal?.aborted) return false;
  if (err instanceof AuthError) return false;
  if (err instanceof RemoteMediaError && err.statusCode && err.statusCode < 500) return false;
  return true;
}

// Ouvre un flux distant lisible en pipe avec téléchargement en morceaux
// ordonnés par plusieurs connexions Range : chaque morceau (8 Mo au plus) est
// écrit dans son fichier `source.chunk.N` sur le disque du worker (jamais sur
// Wispbyte), puis lu par FFmpeg dans l'ordre et supprimé. Un serveur qui
// limite le débit par connexion (CDN, anondrop : ~1,5 Mo/s par connexion,
// ~6 Mo/s à 4 connexions mesuré) est ainsi utilisé à la somme des connexions,
// et FFmpeg démarre dès le premier morceau sans attendre la fin du fichier.
async function openChunkedRangeStream(remote, {
  expectedSize,
  connections,
  state,
  abort,
  jobDir,
  onBytes,
}) {
  const plan = rangeChunkPlan(expectedSize, connections);
  if (plan.chunks.length < 2) {
    throw new Error("Fichier trop petit pour un téléchargement par plages.");
  }
  console.log(
    `[worker] téléchargement en morceaux : ${plan.concurrency} connexion(s) Range, ${plan.chunks.length} morceau(x) de ${Math.round(plan.chunkBytes / 1024)} Ko au plus, avance disque ${formatMo(plan.windowBytes)}.`
  );
  // Seuls les morceaux en cours et les segments ont besoin de place : le
  // fichier complet n'est jamais nécessaire sur le disque du worker.
  const freeBytes = await getFreeBytes(config.outputsDir);
  const neededBytes =
    estimateRequiredBytes({ localSegments: localSegmentLimit() }) + plan.windowBytes;
  if (freeBytes != null && freeBytes < neededBytes) {
    throw new DiskSpaceError(
      `Espace disque insuffisant sur le worker pour le téléchargement progressif de la source : ${formatMo(freeBytes, { round: "floor" })} libres, ${formatMo(neededBytes, { round: "ceil" })} nécessaires pour les morceaux en cours et les segments. Libère de l'espace sur le worker puis réessaie.`,
      { freeBytes, neededBytes, phase: "before" }
    );
  }
  const channel = createSpoolWaiter();
  const stopController = new AbortController();
  const signal = AbortSignal.any([abort.signal, stopController.signal]);
  const chunks = plan.chunks.map((chunk) => ({
    ...chunk,
    path: path.join(jobDir, `source.chunk.${chunk.index}`),
    written: 0,
    done: false,
    error: null,
    consumed: false,
    initialStream: null,
  }));
  // Première requête Range ouverte avant de rendre la main : si le serveur
  // ignore Range (HTTP 200) ou refuse, on le sait tout de suite et le worker
  // revient proprement à une seule connexion au lieu d'échouer en plein flux.
  try {
    const first = await openRemoteRange(
      remote.url,
      remoteOpenOptions(remote, {
        start: 0,
        end: chunks[0].end,
        signal,
      })
    );
    chunks[0].initialStream = first.stream;
  } catch (err) {
    try {
      stopController.abort();
    } catch {}
    throw err;
  }
  const activeStreams = new Set();
  const tasks = [];
  let nextToFetch = 0;
  let consumedChunks = 0;
  let received = 0;
  let fatalError = null;
  let closing = false;
  let cleaned = false;

  const stopAll = (err) => {
    if (err && !fatalError) fatalError = err;
    channel.notify();
    for (const stream of activeStreams) {
      try {
        stream.destroy();
      } catch {}
    }
  };
  const checkActive = () => {
    if (state.leaseLost) throw new LeaseLostError(state.abortReason || "Réservation perdue.");
    if (abort.signal.aborted) {
      throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
    }
    if (fatalError) throw fatalError;
  };

  async function fetchChunk(chunk) {
    const handle = await fsp.open(chunk.path, "w", 0o600);
    let attempts = 0;
    try {
      while (chunk.written < chunk.size) {
        if (closing) return;
        checkActive();
        let stream = chunk.initialStream || null;
        chunk.initialStream = null;
        try {
          if (!stream) {
            const media = await openRemoteRange(
              remote.url,
              remoteOpenOptions(remote, {
                start: chunk.start + chunk.written,
                end: chunk.end,
                signal,
              })
            );
            stream = media.stream;
          }
          activeStreams.add(stream);
          for await (const part of stream) {
            if (closing) return;
            checkActive();
            if (chunk.written + part.length > chunk.size) {
              throw relayErrorWithUserMessage("Le serveur a envoyé trop de données pour une plage.");
            }
            await writeBufferAt(handle, part, chunk.written);
            chunk.written += part.length;
            received += part.length;
            if (received > MAX_SOURCE_BYTES) {
              throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
            }
            onBytes?.(received, expectedSize);
          }
          activeStreams.delete(stream);
          if (chunk.written < chunk.size) {
            throw relayErrorWithUserMessage(
              `Téléchargement par plages incomplet : ${chunk.written} octets reçus sur ${chunk.size} (fichier tronqué ou altéré).`
            );
          }
          chunk.done = true;
          channel.notify();
          return;
        } catch (err) {
          if (stream) {
            activeStreams.delete(stream);
            try {
              stream.destroy();
            } catch {}
          }
          if (closing) return;
          if (chunk.written >= chunk.size) {
            chunk.done = true;
            channel.notify();
            return;
          }
          if (!canRetryRange(err, state, abort, fatalError)) {
            throw fatalError || err;
          }
          attempts += 1;
          if (attempts > RANGE_RETRY_ATTEMPTS) throw fatalError || err;
          await sleep(RANGE_RETRY_DELAY_MS * attempts);
          if (closing || fatalError) throw fatalError || err;
          // Reprise du morceau exactement à l'octet déjà écrit.
        }
      }
    } catch (err) {
      if (closing) return;
      chunk.error = fatalError || err;
      stopAll(chunk.error);
      throw chunk.error;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  const workerLoop = async () => {
    for (;;) {
      if (closing || fatalError) return;
      if (nextToFetch >= chunks.length) return;
      // Fenêtre limitée : on ne télécharge pas plus de `maxAhead` morceaux
      // d'avance, pour garder le disque borné et ne pas tout télécharger si le
      // job s'arrête.
      while (nextToFetch >= consumedChunks + plan.maxAhead) {
        if (closing || fatalError) return;
        await channel.wait();
      }
      if (closing || fatalError) return;
      const chunk = chunks[nextToFetch];
      nextToFetch += 1;
      await fetchChunk(chunk);
    }
  };
  for (let index = 0; index < plan.concurrency; index += 1) {
    const task = workerLoop();
    task.catch(() => {});
    tasks.push(task);
  }

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    closing = true;
    channel.notify();
    try {
      stopController.abort();
    } catch {}
    for (const stream of activeStreams) {
      try {
        stream.destroy();
      } catch {}
    }
    for (const task of tasks) {
      try {
        await task;
      } catch {}
    }
    for (const chunk of chunks) {
      if (chunk.initialStream) {
        try {
          chunk.initialStream.destroy();
        } catch {}
        chunk.initialStream = null;
      }
      if (!chunk.consumed) {
        await fsp.rm(chunk.path, { force: true }).catch(() => {});
      }
    }
    abort.dispose();
  };

  async function* generate() {
    try {
      for (const chunk of chunks) {
        while (!chunk.done) {
          if (fatalError) throw fatalError;
          if (chunk.error) throw chunk.error;
          if (state.leaseLost) {
            throw new LeaseLostError(state.abortReason || "Réservation perdue.");
          }
          if (abort.signal.aborted) {
            throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
          }
          await channel.wait();
        }
        if (chunk.error) throw chunk.error;
        const reader = await fsp.open(chunk.path, "r");
        let read = 0;
        try {
          while (read < chunk.size) {
            if (state.leaseLost) {
              throw new LeaseLostError(state.abortReason || "Réservation perdue.");
            }
            if (abort.signal.aborted) {
              throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
            }
            const length = Math.min(SPOOL_READ_CHUNK_BYTES, chunk.size - read);
            const buffer = Buffer.allocUnsafe(length);
            const { bytesRead } = await reader.read(buffer, 0, length, read);
            if (bytesRead <= 0) {
              throw relayErrorWithUserMessage(
                `Téléchargement par plages incomplet : ${read} octets lus sur ${chunk.size}.`
              );
            }
            read += bytesRead;
            yield buffer.subarray(0, bytesRead);
          }
        } finally {
          await reader.close().catch(() => {});
        }
        // Morceau entièrement lu par FFmpeg : son fichier n'est plus utile.
        await fsp.rm(chunk.path, { force: true }).catch(() => {});
        chunk.consumed = true;
        consumedChunks += 1;
        channel.notify();
      }
    } finally {
      await cleanup();
    }
  }
  const stream = Readable.from(generate());
  stream.once("close", () => {
    if (cleaned) return;
    closing = true;
    channel.notify();
    try {
      stopController.abort();
    } catch {}
    for (const item of activeStreams) {
      try {
        item.destroy();
      } catch {}
    }
    abort.dispose();
  });
  return { stream, cleanup };
}

// Téléchargement complet dans un fichier du worker (repli MP4 à index final
// ou flux non lisible en pipe) : plusieurs plages en parallèle si possible,
// sinon une seule connexion avec vérification de la taille.
async function downloadRemoteFull(remote, sourcePath, expectedSize, {
  acceptRanges,
  connections,
  state,
  abort,
  initial,
  onBytes,
}) {
  if (expectedSize && expectedSize > MAX_SOURCE_BYTES) {
    throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
  }
  if (expectedSize) {
    await checkSpoolDiskSpace(expectedSize, {
      dir: config.outputsDir,
      localSegments: localSegmentLimit(),
    });
  }
  const useParallel =
    acceptRanges &&
    expectedSize &&
    connections > 1 &&
    expectedSize >= PARALLEL_RANGE_MIN_BYTES;
  let opened = [];
  if (useParallel) {
    const ranges = buildRanges(expectedSize, connections);
    const results = await Promise.allSettled(
      ranges.map((range) =>
        openRemoteRange(
          remote.url,
          remoteOpenOptions(remote, {
            start: range.start,
            end: range.end,
            signal: abort.signal,
          })
        ).then((media) => ({ ...range, stream: media.stream }))
      )
    );
    let firstFailure = null;
    const fulfilled = [];
    for (const result of results) {
      if (result.status === "fulfilled") fulfilled.push(result.value);
      else if (!firstFailure) firstFailure = result.reason;
    }
    if (firstFailure || fulfilled.length < 2) {
      for (const item of fulfilled) {
        try {
          item.stream.destroy();
        } catch {}
      }
      if (state.leaseLost) {
        throw new LeaseLostError(state.abortReason || "Réservation perdue.");
      }
      console.warn(
        `[worker] téléchargement par plages indisponible : ${firstFailure?.message || "plages insuffisantes"} ; repli sur une seule connexion.`
      );
    } else {
      opened = fulfilled.sort((a, b) => a.index - b.index);
    }
  }

  if (opened.length >= 2) {
    if (initial?.stream) {
      try {
        initial.stream.destroy();
      } catch {}
    }
    const handle = await fsp.open(sourcePath, "w+", 0o600);
    await handle.truncate(expectedSize).catch(() => {});
    let received = 0;
    let firstError = null;
    let fatalError = null;
    const activeStreams = new Set();
    const stopAll = (err) => {
      if (err && !firstError) firstError = err;
      if (err && !fatalError) fatalError = err;
      for (const active of activeStreams) {
        try {
          active.destroy();
        } catch {}
      }
    };
    const tasks = opened.map((item) => {
      const task = (async () => {
        let written = 0;
        let attempts = 0;
        let stream = item.stream;
        activeStreams.add(stream);
        try {
          while (written < item.size) {
            if (fatalError) throw fatalError;
            if (state.leaseLost) {
              throw new LeaseLostError(state.abortReason || "Réservation perdue.");
            }
            if (abort.signal.aborted) {
              throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
            }
            try {
              for await (const chunk of stream) {
                if (fatalError) throw fatalError;
                if (state.leaseLost) {
                  throw new LeaseLostError(state.abortReason || "Réservation perdue.");
                }
                if (abort.signal.aborted) {
                  throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
                }
                if (written + chunk.length > item.size) {
                  throw relayErrorWithUserMessage(
                    "Le serveur a envoyé trop de données pour une plage."
                  );
                }
                await writeBufferAt(handle, chunk, item.start + written);
                written += chunk.length;
                received += chunk.length;
                if (received > MAX_SOURCE_BYTES) {
                  throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
                }
                onBytes?.(received, expectedSize);
              }
              if (written < item.size) {
                throw relayErrorWithUserMessage(
                  `Téléchargement par plages incomplet : ${written} octets reçus sur ${item.size} (fichier tronqué ou altéré).`
                );
              }
            } catch (err) {
              activeStreams.delete(stream);
              try {
                stream.destroy();
              } catch {}
              if (written >= item.size) break;
              if (!canRetryRange(err, state, abort, fatalError)) throw err;
              attempts += 1;
              if (attempts > RANGE_RETRY_ATTEMPTS) throw err;
              await sleep(RANGE_RETRY_DELAY_MS * attempts);
              if (fatalError) throw fatalError;
              // Reprise de la plage exactement à l'octet déjà écrit.
              const next = await openRemoteRange(
                remote.url,
                remoteOpenOptions(remote, {
                  start: item.start + written,
                  end: item.end,
                  signal: abort.signal,
                })
              );
              stream = next.stream;
              activeStreams.add(stream);
            }
          }
        } catch (err) {
          stopAll(err);
          throw err;
        } finally {
          activeStreams.delete(stream);
        }
      })();
      task.catch(() => {});
      return task;
    });
    const settled = await Promise.allSettled(tasks);
    await handle.close().catch(() => {});
    if (!firstError) {
      const rejected = settled.find((entry) => entry.status === "rejected");
      if (rejected?.status === "rejected") firstError = rejected.reason;
    }
    if (firstError) {
      for (const active of activeStreams) {
        try {
          active.destroy();
        } catch {}
      }
      await fsp.rm(sourcePath, { force: true }).catch(() => {});
      throw firstError;
    }
    const stat = await fsp.stat(sourcePath).catch(() => null);
    if (!stat || stat.size <= 0) {
      await fsp.rm(sourcePath, { force: true }).catch(() => {});
      throw relayErrorWithUserMessage("La vidéo source téléchargée est vide.");
    }
    if (stat.size !== expectedSize || received !== expectedSize) {
      await fsp.rm(sourcePath, { force: true }).catch(() => {});
      throw relayErrorWithUserMessage(
        `Téléchargement incomplet : ${stat.size} octets reçus sur ${expectedSize} annoncés (fichier tronqué ou altéré).`
      );
    }
    onBytes?.(received, expectedSize);
    return { size: stat.size };
  }

  // Une seule connexion : on réutilise le flux déjà ouvert si possible.
  let stream = initial?.stream || null;
  let prefix = initial?.prefixChunks || [];
  let size = expectedSize || null;
  if (!stream) {
    const media = await openRemoteMedia(remote.url, remoteOpenOptions(remote, { signal: abort.signal }));
    stream = media.stream;
    size = size || (Number(media.size) > 0 ? Number(media.size) : null);
    if (size && size > MAX_SOURCE_BYTES) {
      stream.destroy();
      throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
    }
    if (size && !expectedSize) {
      await checkSpoolDiskSpace(size, { dir: config.outputsDir }).catch((err) => {
        stream.destroy();
        throw err;
      });
    }
  }
  const tracked = trackSourceStream(stream, prefix, size, {
    state,
    onBytes,
    cleanup: () => abort.dispose(),
  });
  const out = fs.createWriteStream(sourcePath, { mode: 0o600 });
  let written = 0;
  let lastSpaceCheck = 0;
  const limiter = new Transform({
    async transform(chunk, encoding, callback) {
      written += chunk.length;
      if (written > MAX_SOURCE_BYTES) {
        callback(relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go."));
        return;
      }
      if (written - lastSpaceCheck >= 8 * 1024 * 1024) {
        lastSpaceCheck = written;
        try {
          const freeBytes = await getFreeBytes(config.outputsDir);
          const neededBytes =
            runtimeNeededBytes(0, localSegmentLimit()) + RUNTIME_RESERVE_BYTES;
          if (freeBytes != null && freeBytes < neededBytes) {
            callback(
              new DiskSpaceError(
                `Espace disque insuffisant sur le worker pendant le téléchargement de la source : ${formatMo(freeBytes, { round: "floor" })} libres, ${formatMo(neededBytes, { round: "ceil" })} nécessaires pour le travail en cours. Libère de l'espace sur le worker puis réessaie.`,
                { freeBytes, neededBytes, phase: "during" }
              )
            );
            return;
          }
        } catch {
          // mesure disque indisponible : on continue
        }
      }
      callback(null, chunk);
    },
  });
  try {
    await streamPipeline(tracked, limiter, out);
  } catch (err) {
    try {
      out.destroy();
    } catch {}
    await fsp.rm(sourcePath, { force: true }).catch(() => {});
    abort.dispose();
    throw err;
  }
  abort.dispose();
  const stat = await fsp.stat(sourcePath).catch(() => null);
  if (!stat || stat.size <= 0) {
    await fsp.rm(sourcePath, { force: true }).catch(() => {});
    throw relayErrorWithUserMessage("La vidéo source téléchargée est vide.");
  }
  if (stat.size > MAX_SOURCE_BYTES) {
    await fsp.rm(sourcePath, { force: true }).catch(() => {});
    throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
  }
  if (size && stat.size !== size) {
    await fsp.rm(sourcePath, { force: true }).catch(() => {});
    throw relayErrorWithUserMessage(
      `Téléchargement du lien incomplet : ${stat.size} octets reçus sur ${size} annoncés (fichier tronqué ou altéré).`
    );
  }
  onBytes?.(stat.size, size || stat.size);
  return { size: stat.size };
}

// Ouvre la source d'un lien distant : flux direct vers FFmpeg si le format est
// lisible en pipe, téléchargement complet (par plages si possible) seulement
// pour un MP4 dont l'index moov est à la fin.
async function openRemoteSource(remote, state, {
  jobDir,
  sourcePath,
  connections,
  onBytes,
  onStage,
}) {
  const abort = createSourceAbort(state);
  let media = null;
  try {
    media = await openRemoteMedia(remote.url, remoteOpenOptions(remote, { signal: abort.signal }));
    const headerSize = Number.isFinite(Number(media.size)) && Number(media.size) > 0
      ? Number(media.size)
      : null;
    const announcedSize = Number(remote.size) > 0 ? Number(remote.size) : null;
    const expectedSize = headerSize || announcedSize;
    if (expectedSize && expectedSize > MAX_SOURCE_BYTES) {
      media.stream.destroy();
      throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
    }
    const sniff = await sniffSourceStream(media.stream);
    if (sniff.decision === "needs-seek") {
      onStage("downloading");
      const downloaded = await downloadRemoteFull(remote, sourcePath, expectedSize, {
        acceptRanges: media.acceptRanges,
        connections,
        state,
        abort,
        initial: { stream: media.stream, prefixChunks: sniff.chunks },
        onBytes,
      });
      return { mode: "file", path: sourcePath, expectedSize: downloaded.size, cleanup: async () => {} };
    }
    if (
      media.kind === "file" &&
      media.acceptRanges &&
      expectedSize &&
      connections > 1 &&
      expectedSize >= PARALLEL_RANGE_MIN_BYTES
    ) {
      try {
        const parallel = await openChunkedRangeStream(remote, {
          expectedSize,
          connections,
          state,
          abort,
          jobDir,
          onBytes,
        });
        media.stream.destroy();
        return {
          mode: "stream",
          stream: parallel.stream,
          expectedSize,
          durationKnown: sniff.durationKnown,
          cleanup: parallel.cleanup,
        };
      } catch (err) {
        if (state.leaseLost) {
          abort.dispose();
          throw err instanceof LeaseLostError
            ? err
            : new LeaseLostError(state.abortReason || "Réservation perdue.");
        }
        console.warn(
          `[worker] téléchargement parallèle impossible (${err?.message || err}) ; repli sur une connexion.`
        );
      }
    }
    const tracked = trackSourceStream(media.stream, sniff.chunks, expectedSize, {
      state,
      onBytes,
      cleanup: () => abort.dispose(),
    });
    return {
      mode: "stream",
      stream: tracked,
      expectedSize,
      durationKnown: sniff.durationKnown,
      cleanup: async () => {
        tracked.destroy();
        abort.dispose();
      },
    };
  } catch (err) {
    try {
      media?.stream?.destroy();
    } catch {}
    abort.dispose();
    throw classifySourceError(err, state, abort);
  }
}

// Stocke le flux relayé dans outputs/<id>/source à la vitesse du réseau, sans
// attendre FFmpeg : la source arrive vite et reste disponible pour « Reprendre »
// en cas d'échec (jamais stockée sur le serveur Wispbyte).
function createRelaySpool(sourcePath) {
  const waiter = createSpoolWaiter();
  return {
    path: sourcePath,
    handle: null,
    committed: 0,
    done: false,
    error: null,
    waiter,
    notify: () => waiter.notify(),
    async open() {
      this.handle = await fsp.open(sourcePath, "w", 0o600);
    },
    async write(chunk) {
      await writeBufferAt(this.handle, chunk, this.committed);
      this.committed += chunk.length;
      waiter.notify();
    },
    async close() {
      const handle = this.handle;
      this.handle = null;
      if (handle) await handle.close().catch(() => {});
    },
  };
}

// Lit un fichier source pendant qu'il s'écrit : FFmpeg démarre tout de suite
// sur la première plage et attend les octets suivants au lieu de ralentir
// l'envoi (aucune pression arrière sur le relais ou les plages).
function createGrowingFileStream(spool, { state }) {
  async function* generate() {
    const reader = await fsp.open(spool.path, "r");
    let position = 0;
    try {
      for (;;) {
        if (state.leaseLost) {
          throw new LeaseLostError(state.abortReason || "Réservation perdue.");
        }
        if (spool.error) throw spool.error;
        const available = spool.committed - position;
        if (available > 0) {
          const length = Math.min(SPOOL_READ_CHUNK_BYTES, available);
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await reader.read(buffer, 0, length, position);
          if (bytesRead > 0) {
            position += bytesRead;
            yield buffer.subarray(0, bytesRead);
          }
          continue;
        }
        if (spool.done) {
          if (spool.error) throw spool.error;
          if (position >= spool.committed) break;
          continue;
        }
        await spool.waiter.wait(500);
      }
    } finally {
      await reader.close().catch(() => {});
    }
  }
  return Readable.from(generate());
}

function jobIdsInName(name) {
  return (String(name).match(JOB_ID_GLOBAL_RE) || []).map((id) => id.toLowerCase());
}

// Retire du dossier temporaire du worker les fichiers qui portent l'identifiant
// de ce job (`<id>-probe.tmp`, sous-dossier `<id>`, etc.).
async function cleanTmpDirEntriesForJob(jobId) {
  const id = String(jobId || "").toLowerCase();
  if (!JOB_ID_RE.test(id)) return;
  let names = [];
  try {
    names = await fsp.readdir(config.tmpDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!jobIdsInName(name).includes(id)) continue;
    await fsp.rm(path.join(config.tmpDir, name), { recursive: true, force: true }).catch(() => {});
  }
}

// Garde uniquement la vidéo source dans le dossier de travail du worker (pour
// « Reprendre ») et retire tout le reste : segments .ts, morceaux Range,
// playlist, clé et fichiers temporaires du job.
async function cleanJobDirExceptSource(jobDir) {
  let names = [];
  try {
    names = await fsp.readdir(jobDir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (name === "source") continue;
    await fsp.rm(path.join(jobDir, name), { recursive: true, force: true }).catch(() => {});
  }
  await cleanTmpDirEntriesForJob(path.basename(jobDir));
}

export async function runWorkerLoop() {
  const serverUrl = String(process.env.WORKER_SERVER_URL || "")
    .trim()
    .replace(/\/+$/, "");
  const token = String(process.env.WORKER_TOKEN || "").trim();
  const name =
    String(process.env.WORKER_NAME || "").trim() || os.hostname() || "Worker FFmpeg";
  const requestedConcurrency = intEnv(
    "WORKER_CONCURRENCY",
    1,
    1,
    config.workers.maxConcurrency
  );
  // Par défaut, le worker contacte le Dashboard environ une fois par minute
  // (claim et heartbeat). Le serveur renvoie son intervalle de heartbeat et un
  // bail de 180 s par défaut pour absorber un contact manqué.
  const pollMs = intEnv("WORKER_POLL_MS", 60_000, 100, 300_000);
  const ownTikTok = Boolean(config.tiktok.orgId && config.tiktok.cookie);

  if (!serverUrl || !token) {
    console.error(
      "Démarrage refusé : WORKER_SERVER_URL et WORKER_TOKEN sont obligatoires pour lancer un worker FFmpeg."
    );
    process.exit(1);
  }
  let parsedServerUrl;
  try {
    parsedServerUrl = new URL(serverUrl);
  } catch {
    console.error("Démarrage refusé : WORKER_SERVER_URL n'est pas une adresse valide.");
    process.exit(1);
  }
  const localServer = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
    parsedServerUrl.hostname
  );
  if (
    parsedServerUrl.protocol !== "https:" &&
    !(parsedServerUrl.protocol === "http:" && localServer)
  ) {
    console.error(
      "Démarrage refusé : WORKER_SERVER_URL doit utiliser HTTPS (HTTP est accepté uniquement vers localhost). Le jeton worker et la clé AES ne doivent pas circuler en clair."
    );
    process.exit(1);
  }

  fs.mkdirSync(config.outputsDir, { recursive: true });
  fs.mkdirSync(config.tmpDir, { recursive: true });

  let currentConcurrency = requestedConcurrency;
  let leaseSeconds = config.workers.leaseSeconds;
  let heartbeatMs = intEnv("WORKER_HEARTBEAT_MS", 60_000, 200, 300_000);
  let myVersion = computeInstalledWorkerVersion(config.root);
  let authRejected = false;
  let stopping = false;
  let updating = false;
  let nextUpdateAttemptAt = 0;
  let latestUpdateVersion = null;
  let heartbeatTimer = null;
  let claimTimer = null;
  let claimBusy = false;
  let heartbeatFailures = 0;
  let claimFailures = 0;
  const running = new Map(); // jobId -> state
  // Liste des jobs que le serveur demande à CE worker de garder sur son disque
  // (jobs en cours et sources conservées pour « Reprendre »). Null tant que le
  // serveur ne l'a pas fournie : aucun dossier n'est supprimé sans elle.
  let keepJobIds = null;
  let sweepBusy = false;
  let sweepPending = false;
  const pidPath = path.join(config.dataDir, "worker.pid");

  await writeWorkerPidFile(pidPath, process.pid).catch((err) => {
    console.warn(`[worker] fichier worker.pid non écrit : ${err.message}`);
  });
  process.on("exit", () => removeWorkerPidFile(pidPath, process.pid));

  const resources = ffmpegResourceSummary();
  console.log(
    `[worker] ressources : ${resources.cpu}, ${resources.mem}, ${resources.threads} thread(s) FFmpeg/x264 (rc-lookahead=10, sync-lookahead=0).`
  );
  console.log(
    `Worker FFmpeg « ${name} » prêt${myVersion ? ` (version ${myVersion})` : ""} : serveur ${serverUrl}, ${requestedConcurrency} job(s) simultané(s).`
  );

  async function api(pathname, { method = "POST", body, timeoutMs = 30_000 } = {}) {
    const headers = { Authorization: `Bearer ${token}`, "X-Worker-Name": name };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${serverUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) {
      throw new AuthError(`Jeton refusé par le serveur (HTTP ${res.status}).`);
    }
    return res;
  }

  function applyKeepJobs(list) {
    if (!Array.isArray(list)) return;
    const next = new Set();
    for (const raw of list) {
      const id = typeof raw === "string" ? raw.toLowerCase() : "";
      if (JOB_ID_RE.test(id)) next.add(id);
    }
    keepJobIds = next;
    void sweepWorkerDisk();
  }

  // Supprime les dossiers de `outputsDir` qui ne correspondent à aucun job
  // gardé par le serveur (job annulé, supprimé ou terminé), nettoie les dossiers
  // conservés au repos pour ne laisser que la vidéo source, et vide `tmpDir` des
  // fichiers du job et des restes de plus de 24 h. Tourne à chaque heartbeat.
  async function sweepWorkerDisk() {
    if (!keepJobIds) return;
    if (sweepBusy) {
      sweepPending = true;
      return;
    }
    sweepBusy = true;
    try {
      do {
        sweepPending = false;
        const keep = keepJobIds;
        if (!keep) break;
        let entries = [];
        try {
          entries = await fsp.readdir(config.outputsDir, { withFileTypes: true });
        } catch {
          entries = [];
        }
        for (const entry of entries) {
          const id = entry.name.toLowerCase();
          if (keep.has(id) || running.has(id)) continue;
          const target = path.join(config.outputsDir, entry.name);
          await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
          console.log(`[worker] dossier local orphelin supprimé : ${entry.name}`);
        }
        for (const id of keep) {
          if (running.has(id)) continue;
          const jobDir = path.join(config.outputsDir, id);
          let isDir = false;
          try {
            isDir = (await fsp.stat(jobDir)).isDirectory();
          } catch {
            isDir = false;
          }
          if (isDir) await cleanJobDirExceptSource(jobDir);
        }
        let tmpNames = [];
        try {
          tmpNames = await fsp.readdir(config.tmpDir);
        } catch {
          tmpNames = [];
        }
        const now = Date.now();
        for (const name of tmpNames) {
          const jobIds = jobIdsInName(name);
          let remove = jobIds.some((id) => !keep.has(id) && !running.has(id));
          const full = path.join(config.tmpDir, name);
          if (!remove) {
            try {
              const stat = await fsp.stat(full);
              if (stat.isFile() && stat.mtimeMs < now - 24 * 3600 * 1000) remove = true;
            } catch {
              remove = false;
            }
          }
          if (remove) await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
        }
      } while (sweepPending && keepJobIds);
    } catch (err) {
      console.warn(`[worker] nettoyage local : ${err?.message || err}`);
    } finally {
      sweepBusy = false;
    }
  }

  function applyServerMeta(data) {
    if (!data || typeof data !== "object") return;
    if (Number.isFinite(Number(data.leaseSeconds))) {
      leaseSeconds = Math.max(2, Number(data.leaseSeconds));
    }
    if (Number.isFinite(Number(data.heartbeatMs)) && !process.env.WORKER_HEARTBEAT_MS) {
      heartbeatMs = Math.max(200, Number(data.heartbeatMs));
    }
    if (Number.isFinite(Number(data.concurrency))) {
      currentConcurrency = Math.max(
        1,
        Math.min(requestedConcurrency, Number(data.concurrency))
      );
    }
    if ("tiktok" in data) applyTikTokConfig(data.tiktok, ownTikTok);
  }

  function resumeLoops() {
    if (stopping || authRejected || updating) return;
    void heartbeatOnce();
    scheduleClaim(50);
  }

  async function runSelfUpdate() {
    try {
      console.log(
        `[worker] mise à jour demandée par le Dashboard : ${myVersion || "version inconnue"} → ${latestUpdateVersion || "nouvelle version"}.`
      );
      const result = await performWorkerUpdate({
        serverUrl,
        token,
        name,
        root: config.root,
        currentVersion: myVersion,
        log: (message) => console.log(`[worker] ${message}`),
      });
      if (!result.updated) {
        myVersion = result.version;
        updating = false;
        console.log(`[worker] déjà à jour (version ${myVersion}).`);
        resumeLoops();
        return;
      }
      myVersion = result.version;
      // Retire l'ancien worker.pid puis relance le nouveau code installé.
      removeWorkerPidFile(pidPath, process.pid);
      clearTimeout(heartbeatTimer);
      clearTimeout(claimTimer);
      heartbeatTimer = null;
      claimTimer = null;
      const child = spawnWorkerProcess({ root: config.root, env: process.env });
      console.log(
        `[worker] mise à jour appliquée (version ${result.version}) : redémarrage (PID ${child.pid}).`
      );
      setTimeout(() => process.exit(0), 400);
    } catch (err) {
      updating = false;
      nextUpdateAttemptAt = Date.now() + 60_000;
      console.warn(`[worker] mise à jour impossible : ${err?.message || err}`);
      resumeLoops();
    }
  }

  // Applique une mise à jour demandée par le Dashboard quand le worker est au
  // repos. Retourne true si la mise à jour démarre (les boucles s'arrêtent).
  function maybeSelfUpdate(data) {
    if (stopping || authRejected || updating) return false;
    const hint = data?.update;
    if (!hint || hint.requested !== true) return false;
    const targetVersion = typeof hint.version === "string" ? hint.version : "";
    if (!targetVersion || targetVersion === myVersion) return false;
    if (running.size > 0) return false; // attend la fin des jobs en cours
    if (Date.now() < nextUpdateAttemptAt) return false;
    updating = true;
    latestUpdateVersion = targetVersion;
    clearTimeout(heartbeatTimer);
    clearTimeout(claimTimer);
    heartbeatTimer = null;
    claimTimer = null;
    void runSelfUpdate();
    return true;
  }

  function abortRunningJob(jobId, reason) {
    const state = running.get(jobId);
    if (!state) return;
    markLeaseLost(state, reason);
  }

  function handleAuthError(err) {
    if (authRejected) return;
    authRejected = true;
    console.error(
      `[worker] ${err.message} Vérifie WORKER_TOKEN (ou recrée le worker dans l'interface admin). Arrêt du worker.`
    );
    for (const jobId of running.keys()) {
      abortRunningJob(jobId, "Jeton refusé par le serveur.");
    }
    setTimeout(() => process.exit(1), 1500).unref?.();
  }

  async function heartbeatOnce() {
    if (stopping || authRejected) return;
    const runningList = [...running.entries()].map(([jobId, state]) => ({
      jobId,
      leaseId: state.leaseId,
    }));
    try {
      const res = await api("/api/workers/heartbeat", {
        method: "POST",
        body: {
          name,
          concurrency: requestedConcurrency,
          running: runningList,
          hasTikTok: ownTikTok,
          version: myVersion,
        },
        timeoutMs: 10_000,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      heartbeatFailures = 0;
      applyServerMeta(data);
      applyKeepJobs(data.keepJobs);
      const invalid = Array.isArray(data.invalidLeases) ? data.invalidLeases : [];
      for (const jobId of invalid) {
        abortRunningJob(jobId, "Réservation perdue (job repris ou annulé).");
      }
      maybeSelfUpdate(data);
    } catch (err) {
      if (err instanceof AuthError) {
        handleAuthError(err);
        return;
      }
      heartbeatFailures++;
      if (heartbeatFailures === 1 || heartbeatFailures % 12 === 0) {
        console.warn(`[worker] heartbeat : ${err.message}`);
      }
    } finally {
      if (!stopping && !authRejected && !updating) {
        clearTimeout(heartbeatTimer);
        // Timer référencé : il maintient le processus worker en vie.
        heartbeatTimer = setTimeout(() => void heartbeatOnce(), Math.max(200, heartbeatMs));
      }
    }
  }

  function scheduleClaim(delay = pollMs) {
    if (stopping || authRejected || updating) return;
    if (claimTimer) clearTimeout(claimTimer);
    claimTimer = setTimeout(() => {
      claimTimer = null;
      void claimTick();
    }, delay);
  }

  async function claimTick() {
    if (claimBusy || stopping || authRejected || updating) return;
    claimBusy = true;
    try {
      while (!stopping && !authRejected && !updating && running.size < currentConcurrency) {
        let res;
        try {
          res = await api("/api/workers/claim", {
            method: "POST",
            body: {
              name,
              concurrency: requestedConcurrency,
              hasTikTok: ownTikTok,
              version: myVersion,
            },
            timeoutMs: 15_000,
          });
        } catch (err) {
          if (err instanceof AuthError) {
            handleAuthError(err);
            return;
          }
          claimFailures++;
          if (claimFailures === 1 || claimFailures % 12 === 0) {
            console.warn(`[worker] file de jobs : ${err.message}`);
          }
          break;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          claimFailures++;
          break;
        }
        claimFailures = 0;
        applyServerMeta(data);
        applyKeepJobs(data.keepJobs);
        const job = data.job;
        if (!job || !job.id || running.has(job.id)) {
          if (!job && maybeSelfUpdate(data)) return;
          break;
        }
        startRunningJob(job);
      }
    } finally {
      claimBusy = false;
      if (!authRejected && !stopping && !updating) {
        const delay = running.size >= currentConcurrency ? Math.max(pollMs, 400) : pollMs;
        scheduleClaim(delay);
      }
    }
  }

  function validServerJob(payload) {
    if (!payload || typeof payload !== "object") return false;
    const id = String(payload.id || "");
    if (!JOB_ID_RE.test(id)) return false;
    if (typeof payload.leaseId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(payload.leaseId)) {
      return false;
    }
    if (payload.sourceUrl !== `/api/workers/jobs/${id}/source`) return false;
    if (payload.sourceRemote !== undefined && payload.sourceRemote !== null) {
      const remote = payload.sourceRemote;
      if (!remote || typeof remote !== "object") return false;
      if (typeof remote.url !== "string" || remote.url.length > 4096) return false;
      try {
        const parsed = new URL(remote.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      } catch {
        return false;
      }
      for (const key of ["referer", "origin"]) {
        const value = remote[key];
        if (value == null) continue;
        if (typeof value !== "string" || value.length > 2048) return false;
      }
    }
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const keyRe = new RegExp(`^/key/${escapedId}\\?k=[A-Za-z0-9_-]{16,128}$`);
    if (typeof payload.keyUri !== "string" || !keyRe.test(payload.keyUri)) return false;
    if (!/^[0-9a-f]{32}$/i.test(String(payload.keyHex || ""))) return false;
    return true;
  }

  function startRunningJob(payload) {
    if (!validServerJob(payload)) {
      console.warn("[worker] job refusé : réponse du serveur invalide (identifiant, clé ou source).");
      return;
    }
    const state = {
      leaseId: payload.leaseId,
      abortController: new AbortController(),
      abortReason: null,
      leaseLost: false,
      control: null,
      jobDir: path.join(config.outputsDir, payload.id),
    };
    running.set(payload.id, state);
    console.log(`[worker] job ${payload.id} pris en charge (« ${payload.name} »)`);
    Promise.resolve()
      .then(() => executeJob(payload, state))
      .then(() => {
        console.log(`[worker] job ${payload.id} terminé.`);
      })
      .catch(async (err) => {
        await handleJobError(payload, state, err);
      })
      .finally(() => {
        try {
          state.sourceCleanup?.();
        } catch {}
        running.delete(payload.id);
        scheduleClaim(80);
      });
  }

  async function cleanupLocalJob(jobDir) {
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    await cleanTmpDirEntriesForJob(path.basename(jobDir));
  }

  async function handleJobError(payload, state, err) {
    const jobDir = state.jobDir;
    // Vidéo relayée entièrement reçue et écrite sur le disque du worker : on
    // la garde pour que « Reprendre » puisse relancer sans renvoyer la vidéo.
    // Elle n'est plus utile une fois tous les segments envoyés (seule la
    // finalisation reste) : on la supprime dans ce cas pour ne pas laisser de
    // source orpheline sur le disque du worker.
    const keepSource =
      state.mayRetainSource === true &&
      state.sourceComplete === true &&
      state.allSegmentsUploaded !== true &&
      err?.sourceRetained !== false;
    // En cas de perte de bail ou d'arrêt du worker, on garde la source déjà
    // reçue en entier sur son disque (le serveur la référencera pour ce worker
    // et la reprise repartira dès son retour), sauf si le job a été repris par
    // un autre worker ou annulé.
    const reassigned = /repris|annulé|révoqué/i.test(String(state.abortReason || ""));
    const keepOnLeaseLoss =
      keepSource && (state.retainedSource === true || !reassigned);
    if (err instanceof AuthError) {
      handleAuthError(err);
      if (keepOnLeaseLoss) await cleanJobDirExceptSource(jobDir);
      else await cleanupLocalJob(jobDir);
      return;
    }
    if (state.leaseLost || err?.leaseLost) {
      console.warn(
        `[worker] job ${payload.id} arrêté : ${state.abortReason || err?.message || "réservation perdue"}`
      );
      // La source conservée appartient au job, pas au bail : si le worker perd
      // sa réservation ou s'arrête, il ne doit pas l'effacer, sinon le job
      // remis en file avec sourceRetained échouerait avec « vidéo conservée
      // introuvable ».
      if (keepOnLeaseLoss) await cleanJobDirExceptSource(jobDir);
      else await cleanupLocalJob(jobDir);
      return;
    }
    const message = String(err?.userMessage || err?.message || "Erreur inconnue")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 1000);
    const reportRetention =
      state.mayRetainSource === true || err?.sourceRetained === false;
    console.error(`[worker] job ${payload.id} en échec : ${message}`);
    try {
      const res = await api(`/api/workers/jobs/${payload.id}/fail`, {
        method: "POST",
        body: {
          leaseId: payload.leaseId,
          error: message,
          retryable: Boolean(err?.retryable),
          ...(reportRetention ? { sourceRetained: keepSource && err?.sourceRetained !== false } : {}),
        },
        timeoutMs: 15_000,
      });
      if (!res.ok && res.status !== 409 && res.status !== 410) {
        console.warn(`[worker] échec non enregistré par le serveur (HTTP ${res.status}).`);
      }
    } catch (reportErr) {
      if (reportErr instanceof AuthError) handleAuthError(reportErr);
      else console.warn(`[worker] échec non signalé au serveur : ${reportErr.message}`);
    }
    if (keepSource) await cleanJobDirExceptSource(jobDir);
    else await cleanupLocalJob(jobDir);
  }

  async function executeJob(payload, state) {
    const jobDir = state.jobDir;
    const jobId = payload.id;
    const leaseId = payload.leaseId;
    const segDuration = Math.max(2, Math.min(10, Math.round(Number(payload.segDuration) || 6)));

    if ((!config.tiktok.orgId || !config.tiktok.cookie) && !isHfEnabled() && !isAdSiteEnabled()) {
      throw new Error(
        "Stockage non configuré : renseigne HF_TOKEN sur le serveur (ou TIKTOK_ORG_ID et TIKTOK_COOKIE)."
      );
    }
    if (!/^[0-9a-f]{32}$/i.test(String(payload.keyHex || ""))) {
      throw new Error("Clé AES invalide reçue du serveur.");
    }
    if (!payload.keyUri || !String(payload.keyUri).startsWith("/key/")) {
      throw new Error("Référence de clé AES invalide reçue du serveur.");
    }

    const retainedSource = Boolean(payload.sourceRetained);
    state.retainedSource = retainedSource;
    if (retainedSource) await cleanJobDirExceptSource(jobDir);
    else await cleanupLocalJob(jobDir);
    await fsp.mkdir(jobDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(jobDir, "enc.key");
    await fsp.writeFile(keyPath, Buffer.from(payload.keyHex, "hex"), { mode: 0o600 });
    await fsp.writeFile(
      path.join(jobDir, "enc.keyinfo"),
      `${payload.keyUri}\n${keyPath}\n`,
      { mode: 0o600 }
    );

    await checkDiskSpace({ dir: config.outputsDir });
    const announcedSize =
      Number.isFinite(Number(payload.size)) && Number(payload.size) > 0
        ? Number(payload.size)
        : null;

    const checkLease = () => {
      if (state.leaseLost) {
        throw new LeaseLostError(state.abortReason || "Réservation perdue.");
      }
    };

    // ---------- Progression vers le serveur ----------
    const progress = {
      convertDuration: null,
      convertOutTime: 0,
      convertSpeed: null,
      encodeMode: null,
      encodeLabel: null,
      videoAction: null,
      audioAction: null,
      segmentsTotal: 0,
      segmentsGenerated: 0,
      segmentsUploaded: 0,
      duration: null,
      downloadReceived: null,
      downloadTotal: null,
      status: "converting",
      stage: "converting",
      retry: null,
    };
    let reportChain = Promise.resolve();
    let reportTimer = null;
    let reportFailures = 0;

    function reportNow() {
      const snapshot = { ...progress };
      reportChain = reportChain.then(async () => {
        if (state.leaseLost) return;
        try {
          const res = await api(`/api/workers/jobs/${jobId}/progress`, {
            method: "POST",
            body: { leaseId, ...snapshot },
            timeoutMs: 15_000,
          });
          if (res.status === 409 || res.status === 410) {
            markLeaseLost(state, "Réservation perdue (job repris ou annulé).");
            return;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          reportFailures = 0;
        } catch (err) {
          if (err instanceof AuthError) {
            handleAuthError(err);
            return;
          }
          reportFailures++;
          if (reportFailures === 1 || reportFailures % 12 === 0) {
            console.warn(`[worker ${jobId}] progression : ${err.message}`);
          }
        }
      });
      return reportChain;
    }

    function scheduleReport(immediate = false) {
      if (immediate) {
        if (reportTimer) {
          clearTimeout(reportTimer);
          reportTimer = null;
        }
        return reportNow();
      }
      if (!reportTimer) {
        reportTimer = setTimeout(() => {
          reportTimer = null;
          void reportNow();
        }, 600);
        reportTimer.unref?.();
      }
      return reportChain;
    }

    async function flushReport() {
      if (reportTimer) {
        clearTimeout(reportTimer);
        reportTimer = null;
      }
      await reportNow();
    }

    // La source complète est écrite et vérifiée sur le disque du worker : le
    // serveur peut répondre 202 au navigateur sans attendre la conversion.
    let sourceSpooledSignaled = false;
    async function signalSourceSpooled(receivedBytes) {
      if (sourceSpooledSignaled) return;
      const bytes = Math.round(Number(receivedBytes));
      if (!Number.isFinite(bytes) || bytes <= 0) return;
      sourceSpooledSignaled = true;
      try {
        const res = await api(`/api/workers/jobs/${jobId}/source-spooled`, {
          method: "POST",
          body: { leaseId, bytes },
          timeoutMs: 15_000,
        });
        if (res.ok) return;
        const data = await res.json().catch(() => ({}));
        const message = data?.error || `HTTP ${res.status}`;
        if (res.status === 400) {
          throw relayErrorWithUserMessage(`Source refusée par le serveur : ${message}`);
        }
        console.warn(`[worker] job ${jobId} confirmation de la source refusée (${message}).`);
      } catch (err) {
        if (err?.userMessage) throw err;
        console.warn(`[worker] job ${jobId} confirmation de la source non envoyée : ${err?.message || "erreur réseau"}.`);
      }
    }

    // ---------- Téléchargement en flux et conversion ----------
    const sourcePath = path.join(jobDir, "source");
    const localSegments = localSegmentLimit();
    const rangeConnections = resolveRangeConnections(process.env, payload.rangeConnections);
    state.mayRetainSource = Boolean(
      retainedSource || payload.sourceMode === "relay"
    );
    let source = null;
    let sourceIdleTimedOut = false;
    let clearSourceIdle = null;
    let relaySpoolStop = null;
    try {
      if (retainedSource) {
        // La source a été conservée sur ce worker après un envoi relayé.
        const stat = await fsp.stat(sourcePath).catch(() => null);
        const expected = announcedSize;
        const usable =
          stat &&
          stat.isFile() &&
          stat.size > 0 &&
          (!expected || stat.size === expected);
        if (!usable) {
          const err = relayErrorWithUserMessage(
            "La vidéo conservée sur le worker est introuvable ou incomplète : renvoie la vidéo pour recommencer."
          );
          err.sourceRetained = false;
          throw err;
        }
        state.sourceComplete = true;
        state.sourceCleanup = () => {};
        progress.downloadReceived = stat.size;
        progress.downloadTotal = stat.size;
        await reportNow();
        source = {
          mode: "file",
          path: sourcePath,
          expectedSize: stat.size,
          cleanup: async () => {},
        };
        console.log(`[worker] job ${jobId} reprise depuis la vidéo conservée sur le worker (${stat.size} octets).`);
      } else if (payload.sourceRemote) {
        progress.downloadReceived = 0;
        progress.downloadTotal =
          Number(payload.sourceRemote.size) > 0
            ? Number(payload.sourceRemote.size)
            : announcedSize;
        await reportNow();
        source = await openRemoteSource(payload.sourceRemote, state, {
          jobDir,
          sourcePath,
          connections: rangeConnections,
          onBytes(received, total) {
            progress.downloadReceived = Math.max(0, Math.round(received));
            if (total != null && total > 0) progress.downloadTotal = Math.round(total);
            scheduleReport(false);
          },
          onStage(stage) {
            // Le statut du job reste actif (converting) pour garder le bail ;
            // seule l'étape affichée passe à « Téléchargement ».
            progress.stage = stage;
            scheduleReport(true);
          },
        });
      } else {
        // Envoi relayé par le Dashboard ou ancien fichier source servi par le
        // serveur : un seul flux séquentiel, sans stockage sur Wispbyte.
        // Le délai est un délai d'inactivité (aucune donnée reçue), pas un
        // délai total : une conversion de plus d'une heure ne doit jamais
        // couper la source alors que les segments sont déjà envoyés.
        let idleTimer = null;
        const relayAbort = new AbortController();
        const clearIdle = () => {
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
          }
        };
        const armIdle = () => {
          clearIdle();
          idleTimer = setTimeout(() => {
            sourceIdleTimedOut = true;
            try {
              relayAbort.abort(new Error("source-idle-timeout"));
            } catch {}
          }, SOURCE_IDLE_TIMEOUT_MS);
          idleTimer.unref?.();
        };
        clearSourceIdle = clearIdle;
        state.sourceCleanup = () => {
          clearIdle();
          try {
            relaySpoolStop?.();
          } catch {}
          try {
            source?.cleanup?.();
          } catch {}
        };
        armIdle();
        const sourceSignal = AbortSignal.any([
          state.abortController.signal,
          relayAbort.signal,
        ]);
        const res = await fetch(`${serverUrl}${payload.sourceUrl}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Worker-Name": name,
            "X-Worker-Lease": leaseId,
          },
          signal: sourceSignal,
        });
        if (res.status === 401 || res.status === 403) {
          throw new AuthError(`Jeton refusé pour la vidéo source (HTTP ${res.status}).`);
        }
        if (res.status === 409 || res.status === 410) {
          markLeaseLost(state, "Réservation perdue ou traitement annulé avant le téléchargement de la vidéo.");
          throw new LeaseLostError(state.abortReason);
        }
        if (res.status === 404) {
          throw new Error("Vidéo source introuvable sur le serveur.");
        }
        if (!res.ok || !res.body) {
          const error = new Error(
            `Téléchargement de la vidéo source impossible (HTTP ${res.status}).`
          );
          error.retryable = res.status >= 500 || res.status === 429;
          throw error;
        }
        const declaredLength = Number(res.headers.get("content-length"));
        const declaredBytes =
          Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : null;
        if (declaredBytes && declaredBytes > MAX_SOURCE_BYTES) {
          try {
            await res.body?.cancel?.();
          } catch {}
          throw new Error("La vidéo source dépasse la limite de 8 Go.");
        }
        progress.downloadReceived = 0;
        progress.downloadTotal = declaredBytes || announcedSize;
        await reportNow();
        const bodyStream = Readable.fromWeb(res.body);
        let sniff;
        try {
          sniff = await sniffSourceStream(bodyStream);
        } catch (err) {
          try {
            bodyStream.destroy();
          } catch {}
          throw err;
        }
        const expectedSize = declaredBytes || announcedSize;
        const onBytes = (received, total) => {
          armIdle();
          progress.downloadReceived = Math.max(0, Math.round(received));
          if (total != null && total > 0) progress.downloadTotal = Math.round(total);
          scheduleReport(false);
        };
        // Le worker stocke la source relayée sur SON disque (jamais sur
        // Wispbyte) quand la place le permet : l'envoi n'attend plus FFmpeg et
        // la vidéo reste disponible pour « Reprendre » en cas d'échec.
        let spoolAllowed = false;
        if (expectedSize && expectedSize <= MAX_SOURCE_BYTES) {
          try {
            await checkSpoolDiskSpace(expectedSize, {
              dir: config.outputsDir,
              localSegments,
            });
            spoolAllowed = true;
          } catch {
            spoolAllowed = false;
          }
        } else if (!expectedSize) {
          // Taille non annoncée : le spool reste possible si l'espace de
          // travail minimal est disponible ; la taille est vérifiée à la fin.
          try {
            await checkDiskSpace({ dir: config.outputsDir, localSegments });
            spoolAllowed = true;
          } catch {
            spoolAllowed = false;
          }
        }
        const trackedStream = trackSourceStream(bodyStream, sniff.chunks, expectedSize, {
          state,
          onBytes,
          cleanup: clearIdle,
          keepOpen: true,
          onReadEnd: clearIdle,
        });
        if (spoolAllowed) {
          const fullSpoolMb = intEnv("WORKER_FULL_SPOOL_MB", 512, 0, 8192);
          const waitFullSpool =
            sniff.decision === "needs-seek" ||
            (expectedSize != null && expectedSize > fullSpoolMb * 1024 * 1024);
          const spool = createRelaySpool(sourcePath);
          await spool.open();
          let spoolStopped = false;
          relaySpoolStop = () => {
            spoolStopped = true;
            try {
              trackedStream.releaseSource?.();
            } catch {}
            void spool.close();
          };
          const pumpPromise = (async () => {
            try {
              for await (const chunk of trackedStream) {
                if (spoolStopped) return;
                await spool.write(chunk);
              }
              if (spoolStopped) return;
              if (spool.committed <= 0) {
                throw relayErrorWithUserMessage("La vidéo source téléchargée est vide.");
              }
              if (expectedSize && spool.committed !== expectedSize) {
                throw relayErrorWithUserMessage(
                  `Téléchargement de la vidéo incomplet : ${spool.committed} octets reçus sur ${expectedSize} annoncés (fichier tronqué ou altéré).`
                );
              }
              await spool.close();
              spool.done = true;
              spool.notify();
              state.sourceComplete = true;
              onBytes(spool.committed, expectedSize || spool.committed);
              await signalSourceSpooled(spool.committed);
            } catch (err) {
              spool.error = err;
              spool.done = true;
              spool.notify();
              await spool.close();
              clearIdle();
            }
          })();
          pumpPromise.catch(() => {});
          if (waitFullSpool) {
            // Gros fichier (ou index à la fin) : on attend la réception
            // complète sur le disque du worker avant de lancer FFmpeg. La
            // source reste alors conservée même si FFmpeg échoue, et la durée
            // est lue sur le fichier complet, pas sur un flux en croissance.
            progress.stage = "downloading";
            await reportNow();
            await pumpPromise;
            if (spool.error) {
              await fsp.rm(sourcePath, { force: true }).catch(() => {});
              throw spool.error;
            }
            source = {
              mode: "file",
              path: sourcePath,
              expectedSize: spool.committed,
              fullSpool: true,
              cleanup: async () => {},
            };
          } else {
            const growing = createGrowingFileStream(spool, { state });
            state.sourceCleanup = () => {
              clearIdle();
              try {
                relaySpoolStop?.();
              } catch {}
              try {
                growing.destroy();
              } catch {}
            };
            source = {
              mode: "stream",
              stream: growing,
              expectedSize,
              durationKnown: sniff.durationKnown,
              cleanup: async () => {
                spoolStopped = true;
                try {
                  growing.destroy();
                } catch {}
                try {
                  trackedStream.releaseSource?.();
                } catch {}
                await spool.close();
              },
            };
          }
        } else if (sniff.decision === "needs-seek") {
          progress.stage = "downloading";
          await reportNow();
          // Contrôle avant d'écrire la source : l'en-tête Content-Length vient
          // de la taille réelle connue du fichier.
          if (declaredBytes) {
            try {
              await checkSpoolDiskSpace(declaredBytes, { dir: config.outputsDir });
            } catch (err) {
              try {
                bodyStream.destroy();
              } catch {}
              throw err;
            }
          }
          const tracked = trackSourceStream(bodyStream, sniff.chunks, expectedSize, {
            state,
            onBytes,
            onReadEnd: clearIdle,
          });
          const out = fs.createWriteStream(sourcePath, { mode: 0o600 });
          try {
            await streamPipeline(tracked, out);
          } catch (err) {
            try {
              out.destroy();
            } catch {}
            await fsp.rm(sourcePath, { force: true }).catch(() => {});
            throw err;
          }
          const stat = await fsp.stat(sourcePath).catch(() => null);
          if (!stat || stat.size <= 0) {
            await fsp.rm(sourcePath, { force: true }).catch(() => {});
            throw relayErrorWithUserMessage("La vidéo source téléchargée est vide.");
          }
          if (stat.size > MAX_SOURCE_BYTES) {
            await fsp.rm(sourcePath, { force: true }).catch(() => {});
            throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
          }
          if (expectedSize && stat.size !== expectedSize) {
            await fsp.rm(sourcePath, { force: true }).catch(() => {});
            throw relayErrorWithUserMessage(
              `Téléchargement de la vidéo incomplet : ${stat.size} octets reçus sur ${expectedSize} annoncés (fichier tronqué ou altéré).`
            );
          }
          onBytes(stat.size, expectedSize || stat.size);
          await signalSourceSpooled(stat.size);
          source = { mode: "file", path: sourcePath, expectedSize: stat.size, cleanup: async () => {} };
        } else {
          source = {
            mode: "stream",
            stream: trackedStream,
            expectedSize,
            durationKnown: sniff.durationKnown,
            cleanup: async () => {
              clearIdle();
              try {
                trackedStream.releaseSource?.();
              } catch {}
              try {
                trackedStream.destroy();
              } catch {}
            },
          };
        }
      }
    } catch (err) {
      clearSourceIdle?.();
      if (state.leaseLost || err instanceof LeaseLostError) throw err;
      if (err instanceof AuthError) throw err;
      try {
        relaySpoolStop?.();
      } catch {}
      try {
        source?.cleanup?.();
      } catch {}
      if (sourceIdleTimedOut) {
        const timeoutError = relayErrorWithUserMessage(
          `Téléchargement de la vidéo source interrompu : aucune donnée reçue depuis ${Math.round(SOURCE_IDLE_TIMEOUT_MS / 60000)} minutes.`
        );
        timeoutError.retryable = true;
        throw timeoutError;
      }
      const wrapped = new Error(
        err?.userMessage || err?.message || "Téléchargement de la vidéo source interrompu."
      );
      wrapped.code = err?.code;
      wrapped.retryable = err?.retryable !== false && !(err instanceof DiskSpaceError);
      if (err?.sourceRetained === false) wrapped.sourceRetained = false;
      throw wrapped;
    }

    // La source est prête : soit un flux lu directement par FFmpeg (aucun
    // stockage complet), soit le fichier du repli MP4. On vérifie l'espace de
    // travail restant avant de lancer FFmpeg.
    await checkDiskSpace({ dir: config.outputsDir });

    // ---------- FFmpeg ----------
    progress.status = "converting";
    progress.stage = "converting";
    await reportNow();
    checkLease();
    const sourceNote =
      source.mode === "stream"
        ? "en flux (FFmpeg démarre sans attendre la fin du téléchargement)"
        : source.fullSpool
          ? "après réception complète sur le disque du worker"
          : "après téléchargement complet (MP4 avec index à la fin)";
    console.log(`[worker] job ${jobId} conversion ${sourceNote}.`);
    const playlistPath = path.join(jobDir, "master.m3u8");
    // Détecte le format avant FFmpeg : copie sans perte si H.264 8 bits 4:2:0
    // sans rotation + AAC-LC, sinon conversion H.264 CRF 19 à la même résolution.
    let ffmpegInputStream = source.mode === "stream" ? source.stream : null;
    let hlsPlan = null;
    if (source.mode === "file") {
      hlsPlan = await planHlsFileInput(source.path, { segDuration });
    } else {
      const prepared = await planHlsStreamInput(source.stream, { probeDir: jobDir, segDuration });
      hlsPlan = prepared.plan;
      ffmpegInputStream = prepared.stream;
    }
    progress.encodeMode = hlsPlan.mode;
    progress.encodeLabel = hlsPlan.label;
    progress.videoAction = hlsPlan.videoAction;
    progress.audioAction = hlsPlan.audioAction;
    console.log(
      `[worker] job ${jobId} : ${hlsPlan.label}${hlsPlan.reasons?.length ? ` (${hlsPlan.reasons.join(" ; ")})` : ""}`
    );
    await reportNow();
    checkLease();
    const args = hlsEncodeArgs({
      inputArg: source.path,
      inputStream: source.mode === "stream",
      jobDir,
      playlistPath,
      segDuration,
      plan: hlsPlan,
    });

    let ffmpegDone = false;
    let ffmpegError = null;
    let uploadError = null;
    let control = null;
    let stageSwitched = false;
    const uploadedList = [];
    const uploadedNames = new Set();
    const uploadedBundles = [];
    const hfPending = [];
    let hfPendingBytes = 0;
    const hfMode = isHfEnabled();
    const adSiteMode = !hfMode && isAdSiteEnabled();
    const bundleLimits = adSiteBundleConfig();
    const bundler = adSiteMode
      ? new SegmentBundler({
          jobId,
          maxBytes: bundleLimits.maxBytes,
          maxSegments: bundleLimits.maxSegments,
        })
      : null;

    async function uploadBundle(bundle) {
      checkLease();
      const uploaded = await uploadAdSiteBundle(bundle.buffer, bundle.name, {
        onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
          progress.status = ffmpegDone ? "uploading" : "converting";
          progress.stage = "retrying";
          progress.retry = {
            attempt,
            maxAttempts,
            delayMs: waitMs,
            label,
            code: Number.isFinite(error?.code) ? error.code : null,
            message: error?.message || null,
            segment: bundle.segments[0]?.segment || null,
          };
          await reportNow();
        },
      });
      checkLease();
      const res = await api(`/api/workers/jobs/${jobId}/bundle`, {
        method: "POST",
        body: {
          leaseId,
          id: bundle.id,
          name: bundle.name,
          url: uploaded.url,
          expiresAt: uploaded.expiresAt,
          bytes: bundle.bytes,
          segments: bundle.segments,
        },
        timeoutMs: 30_000,
      });
      if (res.status === 409 || res.status === 410) {
        markLeaseLost(state, "Réservation perdue ou traitement annulé pendant l'envoi d'un bundle ad-site.");
        throw new LeaseLostError(state.abortReason);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `Le serveur a refusé le bundle ad-site ${bundle.id} (HTTP ${res.status}) ${text.slice(0, 200)}`.trim()
        );
      }
      uploadedBundles.push({
        id: bundle.id,
        name: bundle.name,
        url: uploaded.url,
        expiresAt: uploaded.expiresAt,
        bytes: bundle.bytes,
        segments: bundle.segments,
      });
      for (const entry of bundle.segments) {
        uploadedNames.add(entry.segment);
        uploadedList.push({
          segment: entry.segment,
          name: `${jobId}-${String(entry.segment).replace(/\.ts$/, "")}`,
          storage: "adsite",
          bundle: bundle.id,
          offset: entry.offset,
          length: entry.length,
        });
      }
      const stage = ffmpegDone ? "uploading" : "converting";
      progress.status = stage;
      progress.stage = stage;
      progress.retry = null;
      progress.segmentsUploaded = uploadedList.length;
      progress.segmentsGenerated =
        uploadedList.length + bundler.count + listLocalSegments(jobDir).length;
      console.log(
        `[worker] job ${jobId} bundle ad-site ${bundle.id} envoyé (${bundle.segments.length} segment(s), ${Math.round(bundle.bytes / 1024)} Ko).`
      );
      scheduleReport(false);
    }

    // Vide le groupe Hugging Face en attente : un seul lot LFS, un PUT par
    // segment (parallèle limité), un seul commit NDJSON, puis chaque segment
    // est enregistré auprès du serveur et segmentsUploaded progresse.
    async function flushHfPending() {
      if (hfPending.length === 0) return;
      checkLease();
      const batch = hfPending.splice(0, hfPending.length);
      hfPendingBytes = 0;
      const stageNow = () => (ffmpegDone ? "uploading" : "converting");
      const results = await uploadHfSegments(
        batch.map((entry) => ({ buffer: entry.buffer, hfPath: entry.hfPath })),
        {
          onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
            progress.status = stageNow();
            progress.stage = "retrying";
            progress.retry = {
              attempt,
              maxAttempts,
              delayMs: waitMs,
              label,
              code: Number.isFinite(error?.code) ? error.code : null,
              message: error?.message || null,
              segment: batch[0]?.segment || null,
            };
            await reportNow();
          },
        }
      );
      // Si le bail est perdu ou le job annulé pendant cet envoi, les fichiers
      // du groupe déjà déposés ne seront jamais enregistrés côté serveur : le
      // worker les retire lui-même du stockage (meilleur effort).
      const cleanupUploadedBatch = async () => {
        try {
          await deleteHfSegments(batch.map((entry) => entry.hfPath));
        } catch {
          // nettoyage best effort : le job est déjà annulé côté serveur
        }
      };
      try {
        checkLease();
        for (let index = 0; index < batch.length; index++) {
          const entry = batch[index];
          const uploaded = results[index] || { bytes: entry.buffer.length };
          const segRes = await api(`/api/workers/jobs/${jobId}/segment`, {
            method: "POST",
            body: {
              leaseId,
              segment: entry.segment,
              name: entry.name,
              storage: "hf",
              hfPath: entry.hfPath,
              bytes: uploaded.bytes,
            },
            timeoutMs: 20_000,
          });
          if (segRes.status === 409 || segRes.status === 410) {
            markLeaseLost(state, "Réservation perdue ou traitement annulé pendant l'envoi d'un segment.");
            throw new LeaseLostError(state.abortReason);
          }
          if (!segRes.ok) {
            const text = await segRes.text().catch(() => "");
            throw new Error(
              `Le serveur a refusé le segment ${entry.segment} (HTTP ${segRes.status}) ${text.slice(0, 200)}`.trim()
            );
          }
          uploadedList.push({
            segment: entry.segment,
            name: entry.name,
            storage: "hf",
            hfPath: entry.hfPath,
            bytes: uploaded.bytes,
          });
          const stage = stageNow();
          progress.status = stage;
          progress.stage = stage;
          progress.retry = null;
          progress.segmentsUploaded = uploadedList.length;
          progress.segmentsGenerated =
            uploadedList.length + hfPending.length + listLocalSegments(jobDir).length;
          scheduleReport(false);
        }
      } catch (err) {
        if (err instanceof LeaseLostError) await cleanupUploadedBatch();
        throw err;
      }
      console.log(
        `[worker] job ${jobId} groupe Hugging Face envoyé (${batch.length} segment(s), ${Math.round(
          batch.reduce((sum, entry) => sum + entry.buffer.length, 0) / 1024
        )} Ko, 1 commit).`
      );
    }

    let durationUnknownLogged = false;
    const ffmpegPromise = runFfmpeg(args, {
      inputStream: source.mode === "stream" ? ffmpegInputStream : null,
      onMeta(duration) {
        // MP4 fragmenté sans durée dans l'en-tête : FFmpeg sur un flux
        // n'annonce que la durée du premier fragment. On ignore cette valeur
        // (la progression vient des octets de la source, la durée finale de
        // la playlist) au lieu de bloquer le pourcentage à 50 %.
        if (source.durationKnown === false) {
          if (!durationUnknownLogged) {
            durationUnknownLogged = true;
            console.log(
              `[worker] job ${jobId} durée totale absente de l'en-tête (MP4 fragmenté) : progression d'après les octets de la source.`
            );
          }
          return;
        }
        progress.convertDuration = duration;
        progress.duration = duration;
        scheduleReport(false);
      },
      onProgress({ outTime, speed }) {
        progress.convertOutTime = outTime;
        progress.convertSpeed = speed ?? null;
        progress.segmentsGenerated =
          uploadedList.length + hfPending.length + listLocalSegments(jobDir).length;
        scheduleReport(false);
      },
      // La source est déjà sur le disque : l'espace libre mesuré en tient
      // compte. Il faut garder de quoi écrire les segments en cours et la
      // réserve de sécurité, sans compter une deuxième fois la source.
      async shouldStop() {
        const freeBytes = await getFreeBytes(jobDir);
        if (freeBytes == null) return null;
        const observed = await maxLocalSegmentBytes(jobDir);
        const neededNow = runtimeNeededBytes(observed, localSegments);
        if (freeBytes >= neededNow) return null;
        return new DiskSpaceError(
          formatDiskSpaceError({ freeBytes, neededBytes: neededNow, phase: "during" }),
          { freeBytes, neededBytes: neededNow, phase: "during" }
        );
      },
      onControl(handle) {
        control = handle;
        state.control = handle;
        if (state.leaseLost) {
          try {
            handle.abort(new LeaseLostError(state.abortReason || "Réservation perdue."));
          } catch {}
        }
      },
    })
      .catch((err) => {
        ffmpegError = err;
      })
      .finally(() => {
        ffmpegDone = true;
      });

    async function uploadLoop() {
      const monitor = setInterval(() => {
        try {
          const handle = state.control;
          if (!handle) return;
          const local = listLocalSegments(jobDir);
          if (local.length >= localSegments) handle.pause();
          else handle.resume();
        } catch {
          // FFmpeg déjà arrêté
        }
      }, 100);
      monitor.unref?.();

      try {
        for (;;) {
          checkLease();
          if (ffmpegDone && ffmpegError) throw ffmpegError;

          if (ffmpegDone && !stageSwitched) {
            const local = listLocalSegments(jobDir);
            const total = uploadedList.length + hfPending.length + local.length;
            progress.status = "uploading";
            progress.stage = "uploading";
            progress.retry = null;
            progress.segmentsTotal = total;
            progress.segmentsGenerated = total;
            progress.segmentsUploaded = uploadedList.length;
            stageSwitched = true;
            await reportNow();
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
            checkLease();
            if (adSiteMode) {
              if (bundler.wouldOverflow(tsBuffer.length)) {
                const full = bundler.take();
                if (full) await uploadBundle(full);
              }
              bundler.push(next, tsBuffer);
              uploadedNames.add(next);
              await fsp.rm(tsPath, { force: true }).catch(() => {});
              if (bundler.shouldFlush()) {
                const full = bundler.take();
                if (full) await uploadBundle(full);
              } else {
                progress.segmentsGenerated =
                  uploadedList.length + bundler.count + listLocalSegments(jobDir).length;
                scheduleReport(false);
              }
              continue;
            }
            if (hfMode) {
              // Groupe de segments chiffrés : un seul lot LFS et un seul commit
              // par groupe (au plus HF_BATCH_MAX_SEGMENTS segments et
              // HF_BATCH_MAX_BYTES en mémoire). Chaque segment garde son
              // chemin neutre aléatoire ; le jeton reste côté serveur/worker.
              if (hfPending.length > 0 && hfPendingBytes + tsBuffer.length > HF_BATCH_MAX_BYTES) {
                await flushHfPending();
              }
              const hfPath = newHfSegmentPath();
              const imageName = `${jobId}-${next.replace(/\.ts$/, "")}`;
              uploadedNames.add(next);
              hfPending.push({ segment: next, name: imageName, hfPath, buffer: tsBuffer });
              hfPendingBytes += tsBuffer.length;
              await fsp.rm(tsPath, { force: true }).catch(() => {});
              progress.segmentsGenerated =
                uploadedList.length + hfPending.length + listLocalSegments(jobDir).length;
              scheduleReport(false);
              if (
                hfPending.length >= HF_BATCH_MAX_SEGMENTS ||
                hfPendingBytes >= HF_BATCH_MAX_BYTES
              ) {
                await flushHfPending();
              }
              continue;
            }
            const png = embedSegment(tsBuffer);
            const imageName = `${jobId}-${next.replace(/\.ts$/, "")}`;
            const stageNow = () => (ffmpegDone ? "uploading" : "converting");
            const webUri = await uploadPng(png, imageName, {
              onRetry: async ({ attempt, maxAttempts, delayMs: waitMs, label, error }) => {
                progress.status = stageNow();
                progress.stage = "retrying";
                progress.retry = {
                  attempt,
                  maxAttempts,
                  delayMs: waitMs,
                  label,
                  code: Number.isFinite(error?.code) ? error.code : null,
                  message: error?.message || null,
                  segment: next,
                };
                await reportNow();
              },
            });
            checkLease();

            const segRes = await api(`/api/workers/jobs/${jobId}/segment`, {
              method: "POST",
              body: { leaseId, segment: next, name: imageName, webUri },
              timeoutMs: 20_000,
            });
            if (segRes.status === 409 || segRes.status === 410) {
              markLeaseLost(state, "Réservation perdue ou traitement annulé pendant l'envoi d'un segment.");
              throw new LeaseLostError(state.abortReason);
            }
            if (!segRes.ok) {
              const text = await segRes.text().catch(() => "");
              throw new Error(
                `Le serveur a refusé le segment ${next} (HTTP ${segRes.status}) ${text.slice(0, 200)}`.trim()
              );
            }
            uploadedNames.add(next);
            uploadedList.push({ segment: next, name: imageName, webUri });
            await fsp.rm(tsPath, { force: true }).catch(() => {});

            const stage = stageNow();
            progress.status = stage;
            progress.stage = stage;
            progress.retry = null;
            progress.segmentsUploaded = uploadedList.length;
            progress.segmentsGenerated =
              uploadedList.length + listLocalSegments(jobDir).length;
            // Progression regroupée (un POST /progress au plus toutes les
            // 600 ms) : le POST /segment vient déjà d'enregistrer le segment,
            // son compteur et le bail côté serveur. Attendre un POST /progress
            // après chaque segment ajoutait un aller-retour réseau et une
            // écriture job.json par segment sur les gros contenus.
            scheduleReport(false);

            const moreExpected = !ffmpegDone || listLocalSegments(jobDir).length > 0;
            if (moreExpected) {
              const estimateTotal =
                progress.segmentsTotal ||
                (progress.convertDuration && segDuration
                  ? Math.ceil(progress.convertDuration / segDuration)
                  : null) ||
                uploadedList.length + 1;
              await sleep(interSegmentDelayMs(estimateTotal));
            }
            continue;
          }

          if (hfMode && hfPending.length > 0) {
            // Dernier groupe incomplet : on l'envoie dès qu'aucun segment local
            // n'attend.
            await flushHfPending();
            continue;
          }

          if (ffmpegDone) {
            if (ffmpegError) throw ffmpegError;
            break;
          }
          await sleep(100);
        }
      } finally {
        clearInterval(monitor);
        // Pas de rapport en attente après la boucle : la finalisation envoie
        // elle-même l'état final (flushReport).
        if (reportTimer) {
          clearTimeout(reportTimer);
          reportTimer = null;
        }
      }
    }

    const uploadPromise = uploadLoop().catch((err) => {
      uploadError = err;
      try {
        control?.abort(err);
      } catch {}
    });

    await Promise.all([ffmpegPromise, uploadPromise]);
    if (uploadError) throw uploadError;
    if (ffmpegError) throw ffmpegError;
    if (hfMode && hfPending.length > 0) {
      await flushHfPending();
    }
    if (adSiteMode && bundler.count > 0) {
      const lastBundle = bundler.take();
      if (lastBundle) await uploadBundle(lastBundle);
    }
    if (uploadedList.length === 0) {
      throw new Error("FFmpeg n'a produit aucun segment.");
    }
    // Tous les segments sont sur TikTok : la source conservée n'est plus
    // nécessaire, même si la finalisation échoue ensuite.
    state.allSegmentsUploaded = true;
    checkLease();

    // ---------- Finalisation : playlist renvoyée au serveur ----------
    const rawPlaylistText = await fsp.readFile(playlistPath, "utf8");
    let duration = 0;
    for (const match of rawPlaylistText.matchAll(/#EXTINF:([\d.]+)/g)) {
      duration += Number(match[1]) || 0;
    }
    duration = duration > 0 ? Math.round(duration * 100) / 100 : progress.convertDuration || null;
    // Regroupement ad-site : la playlist envoyée utilise #EXT-X-BYTERANGE et
    // les noms internes des bundles (les URLs signées restent côté serveur).
    // Hugging Face : playlist HLS standard (seg_XXXXX.ts), réécrite par tk-cdn
    // vers la route proxy qui lit le segment sur HF avec le jeton.
    const playlistText = adSiteMode
      ? buildBundlePlaylist(rawPlaylistText, { jobId, segments: uploadedList })
      : rawPlaylistText;

    progress.status = "finalizing";
    progress.stage = "finalizing";
    progress.retry = null;
    progress.segmentsTotal = uploadedList.length;
    progress.segmentsGenerated = uploadedList.length;
    progress.segmentsUploaded = uploadedList.length;
    progress.duration = duration;
    await flushReport();
    const sourceBytes =
      Number.isFinite(Number(progress.downloadReceived)) && Number(progress.downloadReceived) > 0
        ? Math.round(Number(progress.downloadReceived))
        : null;

    let completeRes;
    try {
      completeRes = await api(`/api/workers/jobs/${jobId}/complete`, {
        method: "POST",
        body: { leaseId, playlist: playlistText, duration, sourceBytes },
        timeoutMs: 90_000,
      });
    } catch (err) {
      if (err instanceof AuthError) throw err;
      const wrapped = new Error(
        `Finalisation interrompue : ${err.message}. Le serveur garde l'état du job.`
      );
      wrapped.retryable = true;
      throw wrapped;
    }
    if (completeRes.status === 409 || completeRes.status === 410) {
      markLeaseLost(state, "Réservation perdue ou traitement annulé pendant la finalisation.");
      throw new LeaseLostError(state.abortReason);
    }
    if (!completeRes.ok) {
      const body = await completeRes.json().catch(() => ({}));
      const error = new Error(
        body?.error || `Finalisation refusée par le serveur (HTTP ${completeRes.status}).`
      );
      error.retryable = completeRes.status >= 500;
      throw error;
    }
    await completeRes.json().catch(() => null);
    await cleanupLocalJob(jobDir);
  }

  function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    clearTimeout(heartbeatTimer);
    clearTimeout(claimTimer);
    for (const jobId of running.keys()) {
      abortRunningJob(jobId, `Worker arrêté (${signal}).`);
    }
    console.log(`[worker] arrêt (${signal}).`);
    setTimeout(() => process.exit(0), 800).unref?.();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Premier heartbeat puis boucle de réclamation / sondage.
  void heartbeatOnce();
  scheduleClaim(50);
}
