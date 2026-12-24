import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import { config } from "./config.js";

const FFMPEG = config.ffmpegPath || ffmpegStatic;
const WATCHDOG_MS = 5 * 60 * 1000; // arrêt si FFmpeg ne donne plus signe de vie pendant 5 min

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
