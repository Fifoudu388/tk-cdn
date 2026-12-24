import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import { config } from "./config.js";

const FFMPEG = config.ffmpegPath || ffmpegStatic;
const WATCHDOG_MS = 5 * 60 * 1000; // arrêt si FFmpeg ne donne plus signe de vie pendant 5 min
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function readCgroupText(file) {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

// Limites réelles du conteneur (cgroup v2 ou v1). Un worker de 1,25 cœur
// peut voir 16 ou 32 cœurs dans os.cpus() : sans cette lecture, FFmpeg et x264
// lancent un thread par cœur de la machine hôte et dépassent la RAM allouée
// (SIGKILL par manque de mémoire).
export function detectFfmpegLimits() {
  let cpuQuota = null;
  const cpuMax = readCgroupText("/sys/fs/cgroup/cpu.max");
  if (cpuMax) {
    const [quotaRaw, periodRaw] = cpuMax.split(/\s+/);
    const quota = Number(quotaRaw);
    const period = Number(periodRaw) || 100000;
    if (quotaRaw !== "max" && Number.isFinite(quota) && quota > 0 && period > 0) {
      cpuQuota = quota / period;
    }
  } else {
    const quota = Number(readCgroupText("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"));
    const period = Number(readCgroupText("/sys/fs/cgroup/cpu/cpu.cfs_period_us"));
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
      cpuQuota = quota / period;
    }
  }
  const hostCpus =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : Math.max(1, os.cpus()?.length || 1);
  const effectiveCpus = cpuQuota ? Math.max(1, cpuQuota) : Math.max(1, hostCpus || 1);

  let memoryLimit = null;
  const memMax = readCgroupText("/sys/fs/cgroup/memory.max");
  if (memMax && memMax !== "max") {
    const value = Number(memMax);
    if (Number.isFinite(value) && value > 0) memoryLimit = value;
  }
  if (!memoryLimit) {
    const value = Number(readCgroupText("/sys/fs/cgroup/memory/memory.limit_in_bytes"));
    // Les anciens noyaux exposent une valeur immense quand aucune limite n'est posée.
    if (Number.isFinite(value) && value > 0 && value < 2 ** 50) memoryLimit = value;
  }
  const hostMemBytes = Math.max(0, Number(os.totalmem()) || 0);
  const effectiveMemBytes =
    memoryLimit && hostMemBytes > 0
      ? Math.min(memoryLimit, hostMemBytes)
      : memoryLimit || hostMemBytes;
  return {
    hostCpus: Math.max(1, hostCpus || 1),
    cpuQuota,
    effectiveCpus,
    hostMemBytes,
    memoryLimit,
    effectiveMemBytes,
  };
}

// Nombre de threads FFmpeg/x264 volontairement bas : au plus 4, au plus le
// nombre de cœurs utiles du conteneur, et environ 1,5 Go de RAM par thread.
// FFMPEG_THREADS permet de forcer une valeur (1 à 16) pour un diagnostic.
export function ffmpegThreadCount(env = process.env, limits = detectFfmpegLimits()) {
  const forced = Number(env.FFMPEG_THREADS);
  if (Number.isFinite(forced) && forced >= 1) return Math.min(16, Math.max(1, Math.round(forced)));
  const cpuThreads = Math.max(1, Math.ceil(limits.effectiveCpus - 1e-6));
  const memGB = limits.effectiveMemBytes > 0 ? limits.effectiveMemBytes / GIB : 0;
  const memThreads = memGB > 0 ? Math.max(1, Math.floor(memGB / 1.5)) : 4;
  return Math.max(1, Math.min(4, cpuThreads, memThreads));
}

export function ffmpegResourceSummary(env = process.env, limits = detectFfmpegLimits()) {
  const threads = ffmpegThreadCount(env, limits);
  const cpu =
    limits.cpuQuota != null
      ? `${Number(limits.cpuQuota.toFixed(2))} cœur(s) (limite conteneur)`
      : `${limits.hostCpus} cœur(s) visibles`;
  const mem =
    limits.effectiveMemBytes > 0
      ? `${Math.round(limits.effectiveMemBytes / MIB)} Mo${limits.memoryLimit ? " (limite conteneur)" : ""}`
      : "inconnue";
  return { threads, cpu, mem };
}

// Bord le plus long de la vidéo HLS produite : une source 4K (par exemple un
// film HEVC 3840×2076) est ramenée à 1920 px au plus. Sans cette limite, un
// worker à 1,25 cœur encode du H.264 4K à environ 0,3× (mesuré : 0,46× sur
// 2 cœurs) et produit des segments inutilement énormes pour TikTok.
export const MAX_OUTPUT_EDGE = 1920;
const SCALE_FILTER = `scale=w='min(${MAX_OUTPUT_EDGE},iw)':h='min(${MAX_OUTPUT_EDGE},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;

// Arguments communs du pipeline HLS (Dashboard et worker) : limites mémoire
// basses, sortie 1920 px au plus et lecture d'un fichier ou du flux standard.
export function hlsEncodeArgs({
  inputArg,
  inputStream = false,
  jobDir,
  playlistPath,
  segDuration,
  threads = ffmpegThreadCount(),
}) {
  return [
    "-y",
    "-hide_banner",
    "-nostdin",
    "-filter_threads",
    String(threads),
    "-threads",
    String(threads),
    "-i",
    inputStream ? "pipe:0" : inputArg,
    "-vf",
    SCALE_FILTER,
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
    "-threads",
    String(threads),
    "-x264-params",
    "rc-lookahead=10:sync-lookahead=0",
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
}


// Le binaire ffmpeg-static Linux (build statique johnvansickle 7.0.2) plante en
// SIGSEGV dès qu'il lit un MPEG-TS (segment HLS .ts) : le démultiplexeur mpegts
// convertit le nom de service SDT avec iconv, et la glibc statique se casse sur
// le cache gconv de la machine. Définir GCONV_PATH (même vers le dossier du
// binaire, sans modules) fait ignorer ce cache par glibc et supprime le
// plantage. Les binaires système (Docker, FFMPEG_PATH) ne sont pas modifiés.
export function ffmpegSpawnEnv(binPath = FFMPEG) {
  const env = { ...process.env };
  if (process.platform !== "linux" || env.GCONV_PATH) return env;
  const resolved = String(binPath || "");
  const isBundled =
    (ffmpegStatic && resolved === String(ffmpegStatic)) ||
    /[\\/]ffmpeg-static[\\/]/.test(resolved);
  if (isBundled) env.GCONV_PATH = path.dirname(resolved);
  return env;
}

function friendlyError(stderr, code, signal, killedByWatchdog) {
  if (killedByWatchdog) {
    return "FFmpeg ne répond plus : le traitement a été arrêté après 5 minutes sans activité.";
  }
  if (signal) {
    if (signal === "SIGKILL") {
      return "FFmpeg a été arrêté (SIGKILL) : le worker a manqué de mémoire (limite du conteneur).";
    }
    return `FFmpeg a été arrêté (${signal}).`;
  }
  if (/No space left on device/i.test(stderr)) {
    return "Espace disque insuffisant sur le serveur pour cette vidéo.";
  }
  if (/moov atom not found/i.test(stderr)) {
    return "Vidéo MP4 illisible en flux : son index (moov) est à la fin du fichier. Réexporte-la avec l'option « Fast Start » (index au début), puis renvoie-la.";
  }
  if (/Permission denied/i.test(stderr)) {
    return "FFmpeg ne peut pas écrire les fichiers de travail (droits insuffisants).";
  }
  if (
    /Invalid data found|moov atom not found|could not find codec parameters|Error opening input|does not contain any stream|Unknown decoder|No such file or directory/i.test(
      stderr
    )
  ) {
    return "Fichier illisible : ce n'est pas une vidéo valide, ou le format n'est pas pris en charge.";
  }
  return `FFmpeg a échoué (code ${code}).`;
}

// Lance FFmpeg et signale la progression réelle :
// - onMeta(duration) dès que la durée totale de la vidéo est connue ;
// - onProgress({ outTime, speed, done }) à chaque bloc de -progress ;
// - inputStream : entrée lue en flux sur l'entrée standard (pipe:0) ;
// - onControl({ abort, pause, resume }) : arrêt propre et pause/reprise
//   (SIGSTOP/SIGCONT) pour laisser l'envoi TikTok suivre la conversion.
export function runFfmpeg(
  args,
  { onProgress, onMeta, shouldStop, inputStream = null, onControl } = {}
) {
  return new Promise((resolve, reject) => {
    console.log(`ffmpeg ${args.join(" ")}`);

    if (!FFMPEG || !fs.existsSync(FFMPEG)) {
      return reject(
        new Error("FFmpeg est introuvable. Lancez `npm install` ou définissez FFMPEG_PATH.")
      );
    }

    const child = spawn(FFMPEG, args, {
      windowsHide: true,
      env: ffmpegSpawnEnv(FFMPEG),
      stdio: [inputStream ? "pipe" : "ignore", "pipe", "pipe"],
    });

    let stderr = "";
    let stdoutBuffer = "";
    let lastOutput = Date.now();
    let durationReported = false;
    let killedByWatchdog = false;
    let lastOutTime = 0;
    let lastSpeed = null;
    let stopError = null;
    let stopped = false;
    let stopCheckRunning = false;
    let stopTimer = null;
    let paused = false;
    let closed = false;

    // Arrêt propre demandé par l'appelant (ex. disque presque plein ou échec
    // définitif d'un segment).
    const abortWith = (error) => {
      if (stopped) return;
      stopped = true;
      stopError = error;
      clearInterval(watchdog);
      if (paused) {
        paused = false;
        try {
          child.kill("SIGCONT");
        } catch {}
      }
      try {
        child.kill("SIGTERM");
      } catch {}
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 3000);
      killTimer.unref?.();
    };

    const pause = () => {
      if (closed || paused) return;
      paused = true;
      try {
        child.kill("SIGSTOP");
      } catch {}
    };

    const resume = () => {
      if (closed || !paused) return;
      paused = false;
      try {
        child.kill("SIGCONT");
      } catch {}
    };

    const checkStop = () => {
      if (typeof shouldStop !== "function" || stopped || stopCheckRunning) return;
      stopCheckRunning = true;
      Promise.resolve()
        .then(() => shouldStop())
        .then((error) => {
          if (error) abortWith(error);
        })
        .catch(() => {})
        .finally(() => {
          stopCheckRunning = false;
        });
    };

    const reportDuration = (seconds) => {
      if (durationReported || !Number.isFinite(seconds) || seconds <= 0) return;
      durationReported = true;
      try {
        onMeta?.(seconds);
      } catch (err) {
        console.warn("onMeta :", err.message);
      }
    };

    const parseDurationFromStderr = (text) => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
      if (!match) return;
      reportDuration(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
    };

    const emitProgress = (done) => {
      try {
        onProgress?.({ outTime: lastOutTime, speed: lastSpeed, done });
      } catch (err) {
        console.warn("onProgress :", err.message);
      }
      checkStop();
    };

    const parseClock = (value) => {
      const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(value).trim());
      if (match) return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      const numeric = Number(value);
      return Number.isFinite(numeric) ? numeric / 1_000_000 : null;
    };

    const watchdog = setInterval(() => {
      if (Date.now() - lastOutput > WATCHDOG_MS) {
        killedByWatchdog = true;
        console.error("FFmpeg ne répond plus, arrêt forcé.");
        child.kill("SIGKILL");
      }
    }, 10_000);

    if (typeof shouldStop === "function") {
      stopTimer = setInterval(checkStop, 500);
    }

    // Entrée en flux : pipe:0. La pression arrière de stdin ralentit la lecture
    // de l'envoi quand FFmpeg est en pause ou que les segments attendent.
    if (inputStream) {
      child.stdin.on("error", () => {
        // EPIPE quand FFmpeg s'arrête avant la fin de l'envoi : ignoré ici.
      });
      inputStream.on("error", (err) => {
        if (stopped || closed) return;
        const message =
          err?.userMessage ||
          `Envoi de la vidéo interrompu ou illisible : ${err?.message || "connexion perdue"}.`;
        const wrapped = new Error(message);
        wrapped.userMessage = message;
        abortWith(wrapped);
      });
      inputStream.pipe(child.stdin);
    }

    try {
      onControl?.({ abort: abortWith, pause, resume });
    } catch (err) {
      console.warn("onControl :", err.message);
    }

    child.stdout.on("data", (chunk) => {
      lastOutput = Date.now();
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop();
      for (const line of lines) {
        const index = line.indexOf("=");
        if (index < 0) continue;
        const key = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        if (key === "out_time_us" || key === "out_time_ms") {
          const seconds = Number(value) / 1_000_000;
          if (Number.isFinite(seconds) && seconds >= 0) lastOutTime = seconds;
        } else if (key === "out_time") {
          const seconds = parseClock(value);
          if (seconds != null && seconds >= 0) lastOutTime = seconds;
        } else if (key === "speed") {
          const parsed = parseFloat(value);
          if (Number.isFinite(parsed) && parsed > 0) lastSpeed = parsed;
        } else if (key === "progress") {
          emitProgress(value === "end");
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      lastOutput = Date.now();
      stderr += chunk.toString();
      if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
      parseDurationFromStderr(stderr);
    });

    child.on("error", (err) => {
      clearInterval(watchdog);
      if (stopTimer) clearInterval(stopTimer);
      reject(err);
    });

    child.on("close", (code) => {
      closed = true;
      clearInterval(watchdog);
      if (stopTimer) clearInterval(stopTimer);
      if (inputStream && !inputStream.readableEnded) {
        try {
          inputStream.destroy();
        } catch {}
      }
      if (stopError) {
        stopError.detail = stderr.slice(-4000);
        return reject(stopError);
      }
      if (code === 0) {
        if (!durationReported) parseDurationFromStderr(stderr);
        return resolve();
      }
      const message = friendlyError(stderr, code, child.signalCode, killedByWatchdog);
      const error = new Error(message);
      if (/No space left on device|ENOSPC/i.test(stderr)) error.code = "ENOSPC";
      error.detail = stderr.slice(-4000);
      reject(error);
    });
  });
}
