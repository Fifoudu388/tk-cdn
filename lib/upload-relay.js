// Relais d'envoi en flux (mode distribué) : le navigateur envoie la vidéo au
// serveur, un worker la récupère en même temps. La vidéo n'est jamais écrite
// en entier sur le disque du serveur ni gardée en mémoire : elle traverse
// seulement des tampons limités par le débit du worker (backpressure).
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { config } from "./config.js";
import {
  DiskSpaceError,
  formatMo,
  getFreeBytes,
  RUNTIME_RESERVE_BYTES,
  runtimeNeededBytes,
} from "./disk.js";
import { getJob, hasAllSegments, saveJob, updateJob } from "./jobs.js";

const RELAY_SPACE_CHECK_BYTES = 8 * 1024 * 1024;
// Délai de secours si un ancien worker ne confirme pas la fin du spool : la
// requête d'envoi ne doit jamais rester bloquée.
const RELAY_CONFIRM_FALLBACK_MS = 8000;
export const MAX_RELAY_BYTES = 8 * 1024 * 1024 * 1024;
const sessions = new Map(); // jobId -> session (envoi en cours sur ce serveur)

export function hasRelaySession(jobId) {
  return sessions.has(jobId);
}

function relayError(message, statusCode = 503) {
  const err = new Error(message);
  err.userMessage = message;
  err.statusCode = statusCode;
  return err;
}

// Le worker n'a plus besoin de la source : finalisation en cours, job prêt ou
// tous les segments déjà envoyés avec leur image TikTok. Fermer le flux source
// à ce moment-là est normal et ne doit jamais faire échouer le job.
function sourceNoLongerNeeded(job) {
  if (!job) return false;
  return (
    job.status === "done" ||
    job.status === "finalizing" ||
    Boolean(job.completing) ||
    hasAllSegments(job)
  );
}

function relayCounts(job) {
  const list = Array.isArray(job?.segments) ? job.segments : [];
  const total = Number(job?.segmentsTotal) || list.length || 0;
  const uploaded = Math.max(Number(job?.segmentsUploaded) || 0, list.length);
  return { total, uploaded };
}

// Message juste selon l'étape réellement en cause : on ne demande de renvoyer
// la vidéo que si les segments ne sont pas tous envoyés (la source relayée
// n'est pas conservée).
function workerClosedMessage(jobId, job) {
  const { total, uploaded } = relayCounts(job);
  if (sourceNoLongerNeeded(job)) {
    return "Le worker a terminé la lecture de la vidéo source ; la finalisation continue.";
  }
  if (total > 0) {
    return `Le worker a arrêté la lecture de la vidéo source pendant l'envoi des segments (${uploaded} / ${total} envoyés). La vidéo n'est pas conservée sur le serveur : renvoie-la pour recommencer.`;
  }
  const stage = job?.stage || job?.status || "converting";
  if (stage === "finalizing") {
    return `La finalisation a été interrompue par le worker. Les segments déjà envoyés sont conservés : utilise « Reprendre » pour finaliser sans renvoyer la vidéo.`;
  }
  if (stage === "uploading" || stage === "retrying") {
    return "Le worker a arrêté la lecture de la vidéo source pendant l'envoi des segments. La vidéo n'est pas conservée sur le serveur : renvoie-la pour recommencer.";
  }
  return "Le worker a arrêté la lecture de la vidéo source pendant la conversion, avant l'envoi des segments. La vidéo n'est pas conservée sur le serveur : renvoie-la pour recommencer.";
}

async function checkRelayDiskSpace(jobDir) {
  const freeBytes = await getFreeBytes(jobDir);
  if (freeBytes == null) return;
  const neededBytes = runtimeNeededBytes() + RUNTIME_RESERVE_BYTES;
  if (freeBytes < neededBytes) {
    const message = `Espace disque insuffisant sur le serveur pendant l'envoi : ${formatMo(freeBytes, { round: "floor" })} libres, ${formatMo(neededBytes, { round: "ceil" })} nécessaires pour protéger le serveur. L'envoi a été arrêté. Libère de l'espace puis renvoie la vidéo.`;
    throw new DiskSpaceError(message, { freeBytes, neededBytes, phase: "during" });
  }
}

function localConsumer() {
  const pass = new PassThrough({ highWaterMark: 1024 * 1024 });
  return {
    stream: pass,
    write(chunk) {
      return new Promise((resolve, reject) => {
        if (pass.destroyed) {
          reject(relayError("Conversion interrompue : le worker local a arrêté la lecture de la vidéo.", 502));
          return;
        }
        if (pass.write(chunk)) {
          resolve();
          return;
        }
        const cleanup = () => {
          pass.removeListener("drain", onDrain);
          pass.removeListener("close", onClose);
          pass.removeListener("error", onError);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          cleanup();
          reject(relayError("Conversion interrompue : le worker local a arrêté la lecture de la vidéo.", 502));
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        pass.once("drain", onDrain);
        pass.once("close", onClose);
        pass.once("error", onError);
      });
    },
    end() {
      return new Promise((resolve) => {
        if (pass.destroyed || pass.writableEnded) {
          resolve();
          return;
        }
        pass.end(resolve);
      });
    },
    destroy() {
      try {
        pass.destroy();
      } catch {
        // flux déjà fermé
      }
    },
  };
}

function responseConsumer(res, closedError) {
  const workerClosed = () => {
    const err =
      typeof closedError === "function"
        ? closedError()
        : relayError("Le worker a arrêté la lecture de la vidéo source.", 502);
    err.workerClosed = true;
    return err;
  };
  return {
    write(chunk) {
      return new Promise((resolve, reject) => {
        if (res.destroyed || res.writableEnded) {
          reject(workerClosed());
          return;
        }
        if (res.write(chunk)) {
          resolve();
          return;
        }
        const cleanup = () => {
          res.removeListener("drain", onDrain);
          res.removeListener("close", onClose);
          res.removeListener("error", onError);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          cleanup();
          reject(workerClosed());
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        res.once("drain", onDrain);
        res.once("close", onClose);
        res.once("error", onError);
      });
    },
    end() {
      return new Promise((resolve) => {
        if (res.writableEnded || res.destroyed) {
          resolve();
          return;
        }
        const done = () => {
          res.removeListener("close", done);
          resolve();
        };
        res.once("close", done);
        res.end(done);
      });
    },
    destroy() {
      try {
        res.destroy();
      } catch {
        // réponse déjà fermée
      }
    },
  };
}

// Prépare le relais d'un envoi de fichier. Le flux source reste en pause tant
// qu'aucun worker ne le consomme : aucune donnée n'est accumulée au-delà des
// petits tampons de Node. Renvoie la session avec sa promesse uploadDone.
export function startRelaySession({
  jobId,
  stream,
  declaredSize = null,
  jobDir,
  waitMs = config.uploadRelayWaitMs,
  maxBytes = MAX_RELAY_BYTES,
}) {
  let resolveUpload;
  let rejectUpload;
  const uploadDone = new Promise((resolve, reject) => {
    resolveUpload = resolve;
    rejectUpload = reject;
  });
  uploadDone.catch(() => {});
  const session = {
    jobId,
    sourceStream: stream,
    declaredSize:
      Number.isFinite(Number(declaredSize)) && Number(declaredSize) > 0
        ? Number(declaredSize)
        : null,
    maxBytes,
    jobDir,
    attached: false,
    finished: false,
    failed: false,
    sourceEnded: false,
    waitWorkerConfirm: false,
    sourceConfirmed: false,
    pumpDone: false,
    spooledBytes: null,
    confirmFallbackTimer: null,
    bytes: 0,
    consumer: null,
    waitTimer: null,
    uploadDone,
  };
  let uploadResolved = false;
  const resolveUploadOnce = (value) => {
    if (uploadResolved) return;
    uploadResolved = true;
    if (session.confirmFallbackTimer) {
      clearTimeout(session.confirmFallbackTimer);
      session.confirmFallbackTimer = null;
    }
    resolveUpload(value);
  };
  const cleanupSession = () => {
    if (session.waitTimer) {
      clearTimeout(session.waitTimer);
      session.waitTimer = null;
    }
    if (session.confirmFallbackTimer) {
      clearTimeout(session.confirmFallbackTimer);
      session.confirmFallbackTimer = null;
    }
    if (sessions.get(jobId) === session) sessions.delete(jobId);
    void fsp.rm(path.join(jobDir, "source"), { force: true }).catch(() => {});
  };

  // Le worker a écrit et vérifié la source complète sur son disque : la
  // requête d'envoi du navigateur peut répondre 202 tout de suite, sans
  // attendre FFmpeg, les segments, les envois Hugging Face ni la finalisation.
  const confirmSource = async (bytes) => {
    if (session.failed) {
      return { ok: false, status: 409, error: "Envoi de la vidéo déjà en échec." };
    }
    const size = Number(bytes);
    if (!Number.isSafeInteger(size) || size <= 0) {
      return { ok: false, status: 400, error: "Taille de source invalide." };
    }
    if (session.declaredSize && size !== session.declaredSize) {
      return {
        ok: false,
        status: 400,
        error: `Source incomplète : ${size} octets reçus sur ${session.declaredSize} annoncés.`,
      };
    }
    session.sourceConfirmed = true;
    session.spooledBytes = size;
    const job = getJob(jobId);
    if (job) {
      updateJob(jobId, {
        size: Number(job.size) > 0 ? Number(job.size) : size,
        relayReceived: size,
        uploadComplete: true,
      });
      await saveJob(getJob(jobId) || job).catch(() => {});
    }
    if (session.pumpDone) {
      session.finished = true;
      cleanupSession();
      resolveUploadOnce(size);
    }
    return { ok: true };
  };
  session.confirmSource = confirmSource;

  // Le worker a fini avec la source (finalisation ou job prêt) : on arrête le
  // relais proprement et l'envoi navigateur se termine en succès. Le flux
  // navigateur n'est pas détruit : le pump finit de le vider sans rien envoyer
  // au worker, pour que la requête HTTP (multer/busboy) se termine en 202.
  const finishSilently = () => {
    if (session.finished || session.failed) return;
    session.finished = true;
    cleanupSession();
    try {
      session.consumer?.destroy();
    } catch {
      // consommateur déjà fermé
    }
    resolveUploadOnce(session.bytes);
  };
  session.finishSilently = finishSilently;

  const fail = (err, { markJob = true } = {}) => {
    if (session.finished || session.failed) return;
    if (sourceNoLongerNeeded(getJob(jobId))) {
      finishSilently();
      return;
    }
    session.failed = true;
    session.finished = true;
    cleanupSession();
    try {
      stream.destroy();
    } catch {
      // flux déjà fermé
    }
    try {
      session.consumer?.destroy();
    } catch {
      // consommateur déjà fermé
    }
    if (markJob) {
      const job = getJob(jobId);
      if (job && !["done", "error", "recovered", "cancelled"].includes(job.status)) {
        const message =
          err?.userMessage || err?.message || "Envoi de la vidéo interrompu.";
        updateJob(jobId, {
          status: "error",
          stage: "error",
          error: message,
          finishedAt: Date.now(),
          retry: null,
          leaseId: null,
          leasedAt: null,
          leaseExpiresAt: null,
          workerId: null,
          workerName: null,
          uploadComplete: false,
        });
        void saveJob(getJob(jobId) || job).catch(() => {});
      }
    }
    rejectUpload(err);
  };
  session.fail = fail;

  const pump = async (consumer) => {
    session.consumer = consumer;
    if (session.waitTimer) {
      clearTimeout(session.waitTimer);
      session.waitTimer = null;
    }
    try {
      if (session.declaredSize && session.declaredSize > maxBytes) {
        throw relayError("La vidéo dépasse la limite de 8 Go.", 413);
      }
      if (session.declaredSize) {
        const job0 = getJob(jobId);
        if (job0) {
          updateJob(jobId, { size: session.declaredSize });
        }
      }
      let lastSpaceCheck = 0;
      let lastProgressUpdate = 0;
      for await (const chunk of stream) {
        if (session.finished) continue;
        if (session.failed) return;
        session.bytes += chunk.length;
        if (session.bytes > maxBytes) {
          throw relayError("La vidéo dépasse la limite de 8 Go.", 413);
        }
        if (lastSpaceCheck === 0 || session.bytes - lastSpaceCheck >= RELAY_SPACE_CHECK_BYTES) {
          await checkRelayDiskSpace(jobDir);
          lastSpaceCheck = session.bytes;
        }
        // Compteur interne mis à jour par blocs de 1 Mo au lieu de chaque
        // petit bloc : moins de travail JavaScript pendant le relais.
        if (session.bytes - lastProgressUpdate >= 1024 * 1024) {
          lastProgressUpdate = session.bytes;
          const job = getJob(jobId);
          if (job) {
            updateJob(jobId, {
              relayReceived: session.bytes,
              ...(job.uploadStartedAt ? {} : { uploadStartedAt: Date.now() }),
            });
          }
        }
        try {
          await consumer.write(chunk);
        } catch (err) {
          if (session.finished) continue;
          throw err;
        }
      }
      if (session.finished) return;
      session.sourceEnded = true;
      if (session.bytes <= 0) {
        throw relayError("La vidéo envoyée est vide.", 400);
      }
      await consumer.end();
      if (session.finished) return;
      session.pumpDone = true;
      const job = getJob(jobId);
      if (job) {
        updateJob(jobId, {
          size: session.declaredSize || session.bytes,
          relayReceived: session.bytes,
          ...(session.sourceConfirmed ? { uploadComplete: true } : {}),
        });
        await saveJob(getJob(jobId) || job).catch(() => {});
      }
      if (session.waitWorkerConfirm && !session.sourceConfirmed) {
        // La source est transmise au worker mais pas encore confirmée sur son
        // disque : secours après un court délai pour un ancien worker.
        session.confirmFallbackTimer = setTimeout(() => {
          session.confirmFallbackTimer = null;
          if (session.finished || session.failed || session.sourceConfirmed) return;
          session.sourceConfirmed = true;
          session.finished = true;
          cleanupSession();
          const current = getJob(jobId);
          if (current && current.uploadComplete !== true) {
            updateJob(jobId, {
              size: current.size || session.bytes,
              relayReceived: session.bytes,
              uploadComplete: true,
            });
            void saveJob(getJob(jobId) || current).catch(() => {});
          }
          resolveUploadOnce(session.bytes);
        }, RELAY_CONFIRM_FALLBACK_MS);
        session.confirmFallbackTimer.unref?.();
        return;
      }
      session.finished = true;
      cleanupSession();
      resolveUploadOnce(session.bytes);
    } catch (err) {
      if (session.finished) {
        try {
          stream.resume();
        } catch {}
        return;
      }
      if (err?.workerClosed && sourceNoLongerNeeded(getJob(jobId))) {
        finishSilently();
        return;
      }
      const wrapped =
        err instanceof DiskSpaceError || Number.isFinite(err?.statusCode)
          ? err
          : relayError(
              `Envoi de la vidéo interrompu ou impossible : ${err?.message || "erreur inconnue"}.`,
              502
            );
      fail(wrapped);
    }
  };
  session.pump = pump;

  stream.pause?.();
  // Navigateur déconnecté avant l'arrivée du worker : échouer tout de suite
  // sans laisser le job en attente ni de gros tampons en mémoire.
  stream.on("error", (err) => {
    if (session.finished || session.failed || session.attached) return;
    fail(
      relayError(
        `Envoi de la vidéo interrompu ou impossible : ${err?.message || "connexion perdue"}.`,
        502
      )
    );
  });
  stream.on("close", () => {
    if (session.finished || session.failed || session.attached) return;
    fail(
      relayError("Envoi de la vidéo interrompu : connexion perdue.", 502)
    );
  });
  session.waitTimer = setTimeout(() => {
    if (session.attached || session.finished) return;
    fail(
      relayError(
        "Aucun worker n'a récupéré la vidéo à temps. Vérifie qu'un worker est en ligne, puis renvoie la vidéo.",
        503
      )
    );
  }, Math.max(200, Number(waitMs) || 90_000));
  session.waitTimer.unref?.();
  sessions.set(jobId, session);
  return session;
}

// Un worker (externe, via HTTP) demande la source du job : la réponse HTTP
// devient le consommateur du flux envoyé par le navigateur.
export function attachRelayHttp(jobId, res) {
  const session = sessions.get(jobId);
  if (!session) {
    return { ok: false, status: 404, error: "Envoi de la vidéo introuvable ou déjà terminé." };
  }
  if (session.attached) {
    return { ok: false, status: 409, error: "Une autre connexion récupère déjà cette vidéo." };
  }
  if (session.failed || session.finished) {
    return { ok: false, status: 409, error: "Envoi de la vidéo déjà terminé." };
  }
  session.attached = true;
  // Worker externe : la réponse 202 attend sa confirmation que la source est
  // écrite et vérifiée sur son disque (spool), pas la fin du traitement.
  session.waitWorkerConfirm = true;
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": 'attachment; filename="source"',
    "Cache-Control": "no-store",
  };
  if (session.declaredSize) headers["Content-Length"] = String(session.declaredSize);
  // Envoi continu de petits blocs sans délai Nagle côté serveur.
  try {
    res.socket?.setNoDelay?.(true);
  } catch {}
  res.writeHead(200, headers);
  const consumer = responseConsumer(res, () =>
    relayError(workerClosedMessage(jobId, getJob(jobId)), 502)
  );
  res.once("close", () => {
    if (session.sourceEnded || session.finished || session.failed) return;
    const job = getJob(jobId);
    if (sourceNoLongerNeeded(job)) {
      session.finishSilently();
      return;
    }
    session.fail(relayError(workerClosedMessage(jobId, job), 502));
  });
  void session.pump(consumer);
  return { ok: true };
}

// Worker local intégré (même processus) : le flux part directement dans FFmpeg.
export function attachRelayLocal(jobId) {
  const session = sessions.get(jobId);
  if (!session) {
    return { ok: false, error: "Envoi de la vidéo introuvable ou déjà terminé." };
  }
  if (session.attached) {
    return { ok: false, error: "Une autre connexion récupère déjà cette vidéo." };
  }
  if (session.failed || session.finished) {
    return { ok: false, error: "Envoi de la vidéo déjà terminé." };
  }
  session.attached = true;
  const consumer = localConsumer();
  void session.pump(consumer);
  return { ok: true, stream: consumer.stream, session };
}

// Le worker externe confirme que la source relayée est entièrement écrite et
// vérifiée sur son disque (spool) : l'envoi navigateur peut répondre 202.
export async function confirmRelaySourceSpooled(jobId, bytes) {
  const session = sessions.get(jobId);
  if (!session) {
    const job = getJob(jobId);
    if (job && job.sourceMode === "relay" && job.uploadComplete === true) {
      return { ok: true };
    }
    return { ok: false, status: 404, error: "Envoi de la vidéo introuvable ou déjà terminé." };
  }
  return session.confirmSource(bytes);
}

// Interrompt un relais sans modifier l'état du job (utilisé par le pipeline
// local, qui enregistre lui-même l'échec dans le job).
export function abortRelayUpload(jobId, err) {
  const session = sessions.get(jobId);
  if (!session) return;
  session.fail(
    err instanceof Error
      ? err
      : relayError(`Envoi de la vidéo interrompu : ${String(err || "erreur inconnue")}.`, 502),
    { markJob: false }
  );
}

// Interrompt un relais dont le job vient d'être passé en échec par un autre
// chemin (bail expiré, révocation du worker, redémarrage logique).
export function cancelRelayUpload(jobId, message) {
  const session = sessions.get(jobId);
  if (!session) return;
  session.fail(
    relayError(
      message || "Envoi de la vidéo interrompu. Renvoie la vidéo pour recommencer.",
      502
    ),
    { markJob: false }
  );
}
