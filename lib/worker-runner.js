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
  formatDiskSpaceError,
  formatMo,
  getFreeBytes,
  MAX_LOCAL_SEGMENTS,
  RUNTIME_RESERVE_BYTES,
  runtimeNeededBytes,
} from "./disk.js";
import { runFfmpeg } from "./ffmpeg.js";
import { embedSegment } from "./png.js";
import { openRemoteMedia, openRemoteRange, RemoteMediaError } from "./remote-media.js";
import { uploadPng } from "./tiktok.js";
import { computeInstalledWorkerVersion } from "./worker-package.js";
import {
  performWorkerUpdate,
  removeWorkerPidFile,
  spawnWorkerProcess,
  writeWorkerPidFile,
} from "./worker-update.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024 * 1024;
// Un téléchargement de lien distant (plages parallèles) reste plafonné à 60 min
// par tentative. Pour un flux relayé (fichier envoyé), la conversion peut durer
// plus d'une heure : seul un flux sans aucune donnée pendant 10 minutes est
// interrompu, jamais une conversion active ou une finalisation en cours.
export const SOURCE_DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;
export const SOURCE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const SNIFF_MAX_BYTES = 1024 * 1024;
const PARALLEL_RANGE_MIN_BYTES = 32 * 1024;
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
  if (ownTikTok) return;
  if (tiktok && typeof tiktok === "object" && tiktok.orgId && tiktok.cookie) {
    config.tiktok.orgId = String(tiktok.orgId);
    config.tiktok.cookie = String(tiktok.cookie);
    config.tiktok.csrfToken = String(tiktok.csrfToken || "");
    config.tiktokConfigured = true;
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
    if (type === "moov") return "streamable";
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
      resolve({ decision, chunks, length });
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
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort(new Error("Téléchargement du lien source trop long (délai maximal dépassé)."));
    } catch {}
  }, SOURCE_DOWNLOAD_TIMEOUT_MS);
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

// Ouvre un flux distant lisible en pipe avec téléchargement par plages
// parallèles quand le serveur le permet : la plage 0 part directement dans
// FFmpeg pendant que les plages suivantes s'écrivent dans le dossier de
// travail du worker (jamais sur le serveur Wispbyte).
async function openParallelRangeStream(remote, {
  expectedSize,
  connections,
  state,
  abort,
  jobDir,
  onBytes,
}) {
  const ranges = buildRanges(expectedSize, connections);
  if (ranges.length < 2) throw new Error("Fichier trop petit pour un téléchargement par plages.");
  await checkSpoolDiskSpace(expectedSize, { dir: config.outputsDir });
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
  const opened = [];
  let firstFailure = null;
  for (const result of results) {
    if (result.status === "fulfilled") opened.push(result.value);
    else if (!firstFailure) firstFailure = result.reason;
  }
  if (firstFailure) {
    for (const item of opened) {
      try {
        item.stream.destroy();
      } catch {}
    }
    throw firstFailure;
  }
  opened.sort((a, b) => a.index - b.index);

  const partPaths = new Map();
  const writers = new Map();
  let received = 0;
  let backgroundError = null;
  const reportBytes = () => onBytes?.(received, expectedSize);

  const cleanup = async () => {
    for (const item of opened) {
      try {
        item.stream.destroy();
      } catch {}
    }
    for (const task of writers.values()) {
      try {
        await task;
      } catch {}
    }
    for (const filePath of partPaths.values()) {
      await fsp.rm(filePath, { force: true }).catch(() => {});
    }
    partPaths.clear();
    abort.dispose();
  };

  for (const item of opened.slice(1)) {
    const partPath = path.join(jobDir, `source.part.${item.index}`);
    partPaths.set(item.index, partPath);
    const out = fs.createWriteStream(partPath, { mode: 0o600 });
    let written = 0;
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        if (state.leaseLost) {
          callback(new LeaseLostError(state.abortReason || "Réservation perdue."));
          return;
        }
        if (abort.signal.aborted) {
          callback(relayErrorWithUserMessage("Téléchargement du lien source interrompu."));
          return;
        }
        written += chunk.length;
        if (written > item.size) {
          callback(relayErrorWithUserMessage("Le serveur a envoyé trop de données pour une plage."));
          return;
        }
        received += chunk.length;
        if (received > MAX_SOURCE_BYTES) {
          callback(relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go."));
          return;
        }
        reportBytes();
        callback(null, chunk);
      },
    });
    const task = (async () => {
      try {
        await streamPipeline(item.stream, limiter, out);
      } catch (err) {
        try {
          out.destroy();
        } catch {}
        throw err;
      }
      if (written !== item.size) {
        throw relayErrorWithUserMessage(
          `Téléchargement par plages incomplet : ${written} octets reçus sur ${item.size} (fichier tronqué ou altéré).`
        );
      }
    })();
    task.catch((err) => {
      if (!backgroundError) backgroundError = err;
      for (const other of opened) {
        if (other === item) continue;
        try {
          other.stream.destroy();
        } catch {}
      }
    });
    writers.set(item.index, task);
  }

  async function* generate() {
    try {
      const first = opened[0];
      let firstReceived = 0;
      for await (const chunk of first.stream) {
        if (backgroundError) throw backgroundError;
        if (state.leaseLost) {
          throw new LeaseLostError(state.abortReason || "Réservation perdue.");
        }
        if (abort.signal.aborted) {
          throw relayErrorWithUserMessage("Téléchargement du lien source interrompu.");
        }
        firstReceived += chunk.length;
        if (firstReceived > first.size) {
          throw relayErrorWithUserMessage("Le serveur a envoyé trop de données pour une plage.");
        }
        received += chunk.length;
        if (received > MAX_SOURCE_BYTES) {
          throw relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go.");
        }
        reportBytes();
        yield chunk;
      }
      if (firstReceived !== first.size) {
        throw relayErrorWithUserMessage(
          `Téléchargement par plages incomplet : ${firstReceived} octets reçus sur ${first.size} (fichier tronqué ou altéré).`
        );
      }
      for (const item of opened.slice(1)) {
        if (backgroundError) throw backgroundError;
        await writers.get(item.index);
        if (backgroundError) throw backgroundError;
        const partPath = partPaths.get(item.index);
        const reader = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
        try {
          for await (const chunk of reader) {
            if (state.leaseLost) {
              throw new LeaseLostError(state.abortReason || "Réservation perdue.");
            }
            if (backgroundError) throw backgroundError;
            yield chunk;
          }
        } finally {
          try {
            reader.destroy();
          } catch {}
        }
        await fsp.rm(partPath, { force: true }).catch(() => {});
        partPaths.delete(item.index);
      }
      if (received !== expectedSize) {
        throw relayErrorWithUserMessage(
          `Téléchargement incomplet : ${received} octets reçus sur ${expectedSize} annoncés (fichier tronqué ou altéré).`
        );
      }
      reportBytes();
    } finally {
      await cleanup();
    }
  }
  const stream = Readable.from(generate());
  stream.once("close", () => {
    for (const item of opened) {
      try {
        item.stream.destroy();
      } catch {}
    }
    for (const filePath of partPaths.values()) {
      void fsp.rm(filePath, { force: true }).catch(() => {});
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
    await checkSpoolDiskSpace(expectedSize, { dir: config.outputsDir });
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
    const handle = await fsp.open(sourcePath, "w", 0o600);
    try {
      await handle.truncate(expectedSize);
    } finally {
      await handle.close();
    }
    let received = 0;
    let firstError = null;
    const tasks = opened.map((item) => {
      const out = fs.createWriteStream(sourcePath, {
        flags: "r+",
        start: item.start,
        mode: 0o600,
      });
      let written = 0;
      const limiter = new Transform({
        transform(chunk, encoding, callback) {
          if (state.leaseLost) {
            callback(new LeaseLostError(state.abortReason || "Réservation perdue."));
            return;
          }
          if (abort.signal.aborted) {
            callback(relayErrorWithUserMessage("Téléchargement du lien source interrompu."));
            return;
          }
          written += chunk.length;
          if (written > item.size) {
            callback(relayErrorWithUserMessage("Le serveur a envoyé trop de données pour une plage."));
            return;
          }
          received += chunk.length;
          if (received > MAX_SOURCE_BYTES) {
            callback(relayErrorWithUserMessage("La vidéo source dépasse la limite de 8 Go."));
            return;
          }
          onBytes?.(received, expectedSize);
          callback(null, chunk);
        },
      });
      const task = (async () => {
        try {
          await streamPipeline(item.stream, limiter, out);
        } catch (err) {
          try {
            out.destroy();
          } catch {}
          throw err;
        }
        if (written !== item.size) {
          throw relayErrorWithUserMessage(
            `Téléchargement par plages incomplet : ${written} octets reçus sur ${item.size} (fichier tronqué ou altéré).`
          );
        }
      })();
      task.catch((err) => {
        if (!firstError) firstError = err;
        for (const other of opened) {
          if (other !== item) {
            try {
              other.stream.destroy();
            } catch {}
          }
        }
      });
      return task;
    });
    const settled = await Promise.allSettled(tasks);
    if (!firstError) {
      const rejected = settled.find((entry) => entry.status === "rejected");
      if (rejected?.status === "rejected") firstError = rejected.reason;
    }
    if (firstError) {
      for (const item of opened) {
        try {
          item.stream.destroy();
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
          const neededBytes = runtimeNeededBytes() + RUNTIME_RESERVE_BYTES;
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
        const parallel = await openParallelRangeStream(remote, {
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
  const pidPath = path.join(config.dataDir, "worker.pid");

  await writeWorkerPidFile(pidPath, process.pid).catch((err) => {
    console.warn(`[worker] fichier worker.pid non écrit : ${err.message}`);
  });
  process.on("exit", () => removeWorkerPidFile(pidPath, process.pid));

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
  }

  async function handleJobError(payload, state, err) {
    const jobDir = state.jobDir;
    if (err instanceof AuthError) {
      handleAuthError(err);
      await cleanupLocalJob(jobDir);
      return;
    }
    if (state.leaseLost || err?.leaseLost) {
      console.warn(
        `[worker] job ${payload.id} arrêté : ${state.abortReason || err?.message || "réservation perdue"}`
      );
      await cleanupLocalJob(jobDir);
      return;
    }
    const message = String(err?.userMessage || err?.message || "Erreur inconnue")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 1000);
    console.error(`[worker] job ${payload.id} en échec : ${message}`);
    try {
      const res = await api(`/api/workers/jobs/${payload.id}/fail`, {
        method: "POST",
        body: {
          leaseId: payload.leaseId,
          error: message,
          retryable: Boolean(err?.retryable),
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
    await cleanupLocalJob(jobDir);
  }

  async function executeJob(payload, state) {
    const jobDir = state.jobDir;
    const jobId = payload.id;
    const leaseId = payload.leaseId;
    const segDuration = Math.max(2, Math.min(10, Math.round(Number(payload.segDuration) || 6)));

    if (!config.tiktok.orgId || !config.tiktok.cookie) {
      throw new Error(
        "TikTok n'est pas configuré : renseigne TIKTOK_ORG_ID et TIKTOK_COOKIE sur le serveur (ou sur le worker)."
      );
    }
    if (!/^[0-9a-f]{32}$/i.test(String(payload.keyHex || ""))) {
      throw new Error("Clé AES invalide reçue du serveur.");
    }
    if (!payload.keyUri || !String(payload.keyUri).startsWith("/key/")) {
      throw new Error("Référence de clé AES invalide reçue du serveur.");
    }

    await cleanupLocalJob(jobDir);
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

    // ---------- Téléchargement en flux et conversion ----------
    const sourcePath = path.join(jobDir, "source");
    const rangeConnections = intEnv("WORKER_RANGE_CONNECTIONS", 4, 1, 8);
    let source = null;
    let sourceIdleTimedOut = false;
    let clearSourceIdle = null;
    try {
      if (payload.sourceRemote) {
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
        if (res.status === 409) {
          markLeaseLost(state, "Réservation perdue avant le téléchargement de la vidéo.");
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
        if (sniff.decision === "needs-seek") {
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
          source = { mode: "file", path: sourcePath, expectedSize: stat.size, cleanup: async () => {} };
        } else {
          const tracked = trackSourceStream(bodyStream, sniff.chunks, expectedSize, {
            state,
            onBytes,
            cleanup: clearIdle,
            keepOpen: true,
            onReadEnd: clearIdle,
          });
          source = {
            mode: "stream",
            stream: tracked,
            expectedSize,
            cleanup: async () => {
              clearIdle();
              try {
                tracked.releaseSource?.();
              } catch {}
              try {
                tracked.destroy();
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
    console.log(
      `[worker] job ${jobId} conversion ${source.mode === "stream" ? "en flux (FFmpeg démarre sans attendre la fin du téléchargement)" : "après téléchargement complet (MP4 avec index à la fin)"}.`
    );
    const playlistPath = path.join(jobDir, "master.m3u8");
    const inputArg = source.mode === "stream" ? "pipe:0" : source.path;
    const args = [
      "-y",
      "-i",
      inputArg,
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
      "independent_segments+temp_file",
      "-progress",
      "pipe:1",
      "-nostats",
      playlistPath,
    ];

    let ffmpegDone = false;
    let ffmpegError = null;
    let uploadError = null;
    let control = null;
    let stageSwitched = false;
    const uploadedList = [];
    const uploadedNames = new Set();

    const ffmpegPromise = runFfmpeg(args, {
      inputStream: source.mode === "stream" ? source.stream : null,
      onMeta(duration) {
        progress.convertDuration = duration;
        progress.duration = duration;
        scheduleReport(false);
      },
      onProgress({ outTime, speed }) {
        progress.convertOutTime = outTime;
        progress.convertSpeed = speed ?? null;
        progress.segmentsGenerated =
          uploadedList.length + listLocalSegments(jobDir).length;
        scheduleReport(false);
      },
      // La source est déjà sur le disque : l'espace libre mesuré en tient
      // compte. Il faut garder de quoi écrire les segments en cours et la
      // réserve de sécurité, sans compter une deuxième fois la source.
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
          if (local.length >= MAX_LOCAL_SEGMENTS) handle.pause();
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
            const total = uploadedList.length + local.length;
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
              markLeaseLost(state, "Réservation perdue pendant l'envoi d'un segment.");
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
            await reportNow();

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

          if (ffmpegDone) {
            if (ffmpegError) throw ffmpegError;
            break;
          }
          await sleep(100);
        }
      } finally {
        clearInterval(monitor);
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
    checkLease();
    if (uploadedList.length === 0) {
      throw new Error("FFmpeg n'a produit aucun segment.");
    }

    // ---------- Finalisation : playlist renvoyée au serveur ----------
    const playlistText = await fsp.readFile(playlistPath, "utf8");
    let duration = 0;
    for (const match of playlistText.matchAll(/#EXTINF:([\d.]+)/g)) {
      duration += Number(match[1]) || 0;
    }
    duration = duration > 0 ? Math.round(duration * 100) / 100 : progress.convertDuration || null;

    progress.status = "finalizing";
    progress.stage = "finalizing";
    progress.retry = null;
    progress.segmentsTotal = uploadedList.length;
    progress.segmentsGenerated = uploadedList.length;
    progress.segmentsUploaded = uploadedList.length;
    progress.duration = duration;
    await flushReport();

    let completeRes;
    try {
      completeRes = await api(`/api/workers/jobs/${jobId}/complete`, {
        method: "POST",
        body: { leaseId, playlist: playlistText, duration },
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
      markLeaseLost(state, "Réservation perdue pendant la finalisation.");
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
