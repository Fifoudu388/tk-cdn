import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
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

// Seuils de la copie sans perte : les segments HLS copiés ne peuvent couper
// qu'aux images clés. Au-delà de 15 s entre deux images clés (ou si la première
// arrive trop tard), on réencode pour garder des segments proches de 10 s.
export const COPY_MAX_KEYFRAME_GAP_SECONDS = 15;
export const MAX_FIRST_KEYFRAME_SECONDS = 1.5;
export const ENCODE_CRF = 19;
export const ENCODE_AUDIO_BITRATE = "192k";
const PROBE_TIMEOUT_MS = 15000;
const KEYFRAME_SCAN_TIMEOUT_MS = 120000;
const PROBE_MAX_PREFIX_BYTES = 8 * 1024 * 1024;
const PROBE_CHECKPOINTS = [64 * 1024, 256 * 1024, 1024 * 1024, 4 * 1024 * 1024, PROBE_MAX_PREFIX_BYTES];
const X264_PRESETS = new Set(["ultrafast", "superfast", "veryfast", "faster", "fast"]);

// Profil d'encodage x264 selon les cœurs utiles du conteneur : superfast sous
// 3,5 cœurs, veryfast au-delà. La qualité est en CRF 19, le profil Main, et la
// résolution d'origine est conservée (aucun redimensionnement).
export function hlsEncodeProfile(env = process.env, limits = detectFfmpegLimits()) {
  const cpus = Number(limits?.effectiveCpus) > 0 ? Number(limits.effectiveCpus) : 1;
  const forced = String(env?.FFMPEG_PRESET || "").trim().toLowerCase();
  const preset = X264_PRESETS.has(forced) ? forced : cpus < 3.5 ? "superfast" : "veryfast";
  return {
    preset,
    crf: ENCODE_CRF,
    audioBitrate: ENCODE_AUDIO_BITRATE,
  };
}

// Conserve la résolution d'origine (seules des dimensions impaires sont
// ramenées au pair inférieur, obligatoire en yuv420p) et passe en 8 bits
// 4:2:0 pour H.264.
function convertFilter() {
  return "scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2',format=yuv420p";
}

function hlsOutputArgs({ jobDir, playlistPath, segDuration }) {
  return [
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

// Arguments communs du pipeline HLS (Dashboard et worker). Deux modes :
// - copie sans perte (-c:v copy / -c:a copy) quand la vidéo H.264 8 bits 4:2:0
//   sans rotation et l'audio AAC-LC sont déjà lisibles par le navigateur ;
// - conversion H.264 CRF 19 à la même résolution + AAC 192 kbit/s sinon.
export function hlsEncodeArgs({
  inputArg,
  inputStream = false,
  jobDir,
  playlistPath,
  segDuration,
  threads,
  limits = detectFfmpegLimits(),
  profile = null,
  plan = null,
}) {
  const threadCount = threads ?? ffmpegThreadCount(process.env, limits);
  const encode = profile || hlsEncodeProfile(process.env, limits);
  const input = inputStream ? "pipe:0" : inputArg;
  const output = hlsOutputArgs({ jobDir, playlistPath, segDuration });
  const videoCopy = plan
    ? plan.videoAction
      ? plan.videoAction === "copy"
      : plan.mode === "copy"
    : false;
  if (videoCopy) {
    const audioAction = plan.audioAction || "copy";
    const audioArgs =
      audioAction === "copy"
        ? ["-c:a", "copy"]
        : audioAction === "convert"
          ? ["-c:a", "aac", "-b:a", ENCODE_AUDIO_BITRATE, "-ac", "2"]
          : ["-an"];
    return [
      "-y",
      "-hide_banner",
      "-nostdin",
      "-i",
      input,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "copy",
      ...audioArgs,
      ...output,
    ];
  }
  const audioAction = plan?.audioAction || "convert";
  const audioArgs =
    audioAction === "copy"
      ? ["-c:a", "copy"]
      : audioAction === "none"
        ? ["-an"]
        : ["-c:a", "aac", "-b:a", ENCODE_AUDIO_BITRATE, "-ac", "2"];
  return [
    "-y",
    "-hide_banner",
    "-nostdin",
    "-filter_threads",
    String(threadCount),
    "-threads",
    String(threadCount),
    "-i",
    input,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-vf",
    convertFilter(),
    "-c:v",
    "libx264",
    "-preset",
    encode.preset,
    "-profile:v",
    "main",
    "-crf",
    String(ENCODE_CRF),
    "-pix_fmt",
    "yuv420p",
    "-threads",
    String(threadCount),
    "-x264-params",
    "rc-lookahead=10:sync-lookahead=0",
    "-force_key_frames",
    `expr:gte(t,n_forced*${segDuration})`,
    "-sc_threshold",
    "0",
    ...audioArgs,
    ...output,
  ];
}

// ---------- Détection du format et choix copie / conversion ----------

function normalizeRotation(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  let deg = n % 360;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return Math.abs(deg) < 0.01 ? 0 : deg;
}

function parsePixFmt(pixFmt) {
  const pix = String(pixFmt || "").toLowerCase();
  let bitDepth = 8;
  if (/p10|10le|10be/.test(pix)) bitDepth = 10;
  else if (/p12|12le|12be/.test(pix)) bitDepth = 12;
  else if (/p14|14le|14be/.test(pix)) bitDepth = 14;
  else if (/p16|16le|16be/.test(pix)) bitDepth = 16;
  else if (/p09|9le|9be/.test(pix)) bitDepth = 9;
  let chroma = "unknown";
  if (/^gray/.test(pix)) chroma = "gray";
  else if (pix.includes("420")) chroma = "420";
  else if (pix.includes("422")) chroma = "422";
  else if (pix.includes("444")) chroma = "444";
  else if (pix.includes("411")) chroma = "411";
  else if (pix.includes("nv12") || pix.includes("nv21")) chroma = "420";
  return { bitDepth, chroma };
}

function resolveFfprobePath() {
  const explicit = String(process.env.FFPROBE_PATH || "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [];
  if (process.env.FFMPEG_PATH) {
    candidates.push(
      path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === "win32" ? "ffprobe.exe" : "ffprobe")
    );
  }
  if (FFMPEG) {
    candidates.push(
      path.join(path.dirname(FFMPEG), process.platform === "win32" ? "ffprobe.exe" : "ffprobe")
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runCapture(bin, args, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    let child = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    const finish = (extra = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut, ...extra });
    };
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        env: ffmpegSpawnEnv(bin),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      clearTimeout(timer);
      resolve({ stdout: "", stderr: "", timedOut: false, error: err.message, status: null });
      return;
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    child.on("error", (err) => finish({ error: err.message, status: null }));
    child.on("close", (code) => finish({ status: code }));
  });
}

function runLineCollector(bin, args, { streamName = "stdout", onLine, timeoutMs = KEYFRAME_SCAN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child = null;
    let done = false;
    let timedOut = false;
    let buffer = "";
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    const flush = () => {
      if (!buffer) return;
      const line = buffer;
      buffer = "";
      try {
        onLine?.(line);
      } catch {}
    };
    const consume = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        try {
          onLine?.(line);
        } catch {}
      }
    };
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      flush();
      resolve({ status, timedOut });
    };
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        env: ffmpegSpawnEnv(bin),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      clearTimeout(timer);
      resolve({ status: null, timedOut: false });
      return;
    }
    if (streamName === "stdout") {
      child.stdout.on("data", consume);
      child.stderr.on("data", () => {});
    } else {
      child.stderr.on("data", consume);
      child.stdout.on("data", () => {});
    }
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

function mediaFromFfprobe(data) {
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const vs = streams.find((stream) => stream.codec_type === "video");
  if (!vs) return null;
  const as = streams.find((stream) => stream.codec_type === "audio") || null;
  const pixFmt = vs.pix_fmt ? String(vs.pix_fmt).toLowerCase() : null;
  const side = Array.isArray(vs.side_data_list) ? vs.side_data_list : [];
  const rotSide = side.find(
    (entry) =>
      entry &&
      (entry.rotation !== undefined || /display matrix/i.test(String(entry.side_data_type || "")))
  );
  const rotationRaw =
    (rotSide && rotSide.rotation !== undefined ? rotSide.rotation : undefined) ??
    vs.tags?.rotate ??
    0;
  const fieldOrder = String(vs.field_order || "").toLowerCase();
  const duration = Number(data?.format?.duration);
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    video: {
      codec: vs.codec_name ? String(vs.codec_name).toLowerCase() : null,
      profile: typeof vs.profile === "string" ? vs.profile : null,
      pixFmt,
      ...parsePixFmt(pixFmt),
      width: Number(vs.width) || null,
      height: Number(vs.height) || null,
      rotation: normalizeRotation(rotationRaw),
      interlaced: Boolean(fieldOrder && !["progressive", "unknown", ""].includes(fieldOrder)),
    },
    audio: as
      ? {
          codec: as.codec_name ? String(as.codec_name).toLowerCase() : null,
          profile: typeof as.profile === "string" ? as.profile : null,
          channels: Number(as.channels) || null,
          sampleRate: Number(as.sample_rate) || null,
        }
      : null,
  };
}

function cleanProfile(value) {
  const profile = typeof value === "string" ? value.trim() : "";
  if (!profile) return null;
  // Sortie de secours de FFmpeg sur un flux non cherchable : « avc1 / 0x… ».
  if (/\/|0x|avc1|hvc1|hev1|mp4a|av01/i.test(profile)) return null;
  return profile;
}

function parseFfmpegProbe(stderr) {
  const text = String(stderr || "");
  let duration = null;
  const dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (dm) duration = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
  let video = null;
  let audio = null;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/Stream #\d+:\d+/.test(line) && /Video:/.test(line)) {
      const cm = /Video:\s*([A-Za-z0-9_]+)(?:\s*\(([^)]*)\))?/.exec(line);
      const pm = /Video:[^\n]*?,\s*([a-z0-9_]+)(?:\([^)]*\))?,\s*(\d{2,5})x(\d{2,5})/i.exec(line);
      const codec = cm ? cm[1].toLowerCase() : null;
      const profile = cleanProfile(cm?.[2]);
      const pixFmt = pm ? pm[1].toLowerCase() : null;
      if (!video) {
        video = {
          codec,
          profile,
          pixFmt,
          ...parsePixFmt(pixFmt),
          width: pm ? Number(pm[2]) : null,
          height: pm ? Number(pm[3]) : null,
          rotation: 0,
          interlaced: /\([^)]*interlaced/i.test(line),
        };
      }
      current = "video";
      continue;
    }
    if (/Stream #\d+:\d+/.test(line) && /Audio:/.test(line)) {
      const am = /Audio:\s*([A-Za-z0-9_]+)(?:\s*\(([^)]*)\))?/.exec(line);
      let channels = null;
      if (/,\s*mono\b/i.test(line)) channels = 1;
      else if (/,\s*stereo\b/i.test(line)) channels = 2;
      else {
        const ch = /,\s*(\d+)\s+channels?\b/i.exec(line);
        if (ch) channels = Number(ch[1]);
        else if (/\b7\.1\b/.test(line)) channels = 8;
        else if (/\b5\.1\b/.test(line)) channels = 6;
      }
      if (!audio) {
        audio = {
          codec: am ? am[1].toLowerCase() : null,
          profile: cleanProfile(am?.[2]),
          channels,
          sampleRate: null,
        };
      }
      current = "audio";
      continue;
    }
    if (/Stream #\d+:\d+/.test(line)) {
      current = null;
      continue;
    }
    if (current === "video" && video) {
      const rot =
        /displaymatrix:\s*rotation of\s*(-?[\d.]+)\s*degrees/i.exec(line) ||
        /rotation of\s*(-?[\d.]+)\s*degrees/i.exec(line);
      if (rot) video.rotation = normalizeRotation(rot[1]);
      const tagRot = /^\s*rotate\s*:\s*(-?\d+(?:\.\d+)?)/i.exec(line);
      if (tagRot) video.rotation = normalizeRotation(tagRot[1]);
    }
  }
  if (!video) return null;
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    video,
    audio,
  };
}

async function probeMediaFile(filePath) {
  const ffprobe = resolveFfprobePath();
  if (ffprobe) {
    const res = await runCapture(ffprobe, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    if (res.status === 0) {
      try {
        const media = mediaFromFfprobe(JSON.parse(res.stdout));
        if (media) return media;
      } catch {
        // Repli sur la lecture de la sortie texte de FFmpeg.
      }
    }
  }
  const res = await runCapture(FFMPEG, ["-hide_banner", "-nostdin", "-i", filePath]);
  return parseFfmpegProbe(`${res.stderr}\n${res.stdout}`);
}

function summarizeKeyframes(times, { complete = false } = {}) {
  const sorted = [...new Set(times.filter((value) => Number.isFinite(value)).map((value) => Math.round(value * 1000) / 1000))].sort(
    (a, b) => a - b
  );
  if (sorted.length === 0) {
    return { ok: false, complete, count: 0, first: null, maxGap: null, last: null, reason: "aucune image clé détectée" };
  }
  let maxGap = 0;
  for (let index = 1; index < sorted.length; index += 1) {
    const gap = sorted[index] - sorted[index - 1];
    if (gap > maxGap) maxGap = gap;
  }
  return {
    ok: true,
    complete,
    count: sorted.length,
    first: sorted[0],
    maxGap,
    last: sorted[sorted.length - 1],
  };
}

async function scanKeyframes(filePath, { complete = false } = {}) {
  const times = [];
  const ffprobe = resolveFfprobePath();
  if (ffprobe) {
    await runLineCollector(
      ffprobe,
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time,flags",
        "-of",
        "csv=p=0",
        filePath,
      ],
      {
        streamName: "stdout",
        timeoutMs: KEYFRAME_SCAN_TIMEOUT_MS,
        onLine(line) {
          const parts = line.split(",");
          if (parts.length < 2 || !parts[1].includes("K")) return;
          const value = Number(parts[0]);
          if (Number.isFinite(value)) times.push(value);
        },
      }
    );
  }
  if (times.length === 0) {
    await runLineCollector(
      FFMPEG,
      [
        "-hide_banner",
        "-nostdin",
        "-v",
        "info",
        "-skip_frame",
        "nokey",
        "-i",
        filePath,
        "-map",
        "0:v:0",
        "-an",
        "-vf",
        "showinfo",
        "-f",
        "null",
        "-",
      ],
      {
        streamName: "stderr",
        timeoutMs: KEYFRAME_SCAN_TIMEOUT_MS,
        onLine(line) {
          if (!line.includes("Parsed_showinfo") || !line.includes("pts_time:")) return;
          const match = /pts_time:\s*(-?[0-9.]+)/.exec(line);
          const value = match ? Number(match[1]) : NaN;
          if (Number.isFinite(value)) times.push(value);
        },
      }
    );
  }
  return summarizeKeyframes(times, { complete });
}

function videoCopyBlockers(media) {
  const reasons = [];
  const video = media?.video;
  if (!video) return ["vidéo absente"];
  const codec = String(video.codec || "").toLowerCase();
  if (codec !== "h264") reasons.push(`codec vidéo ${video.codec || "inconnu"} non copié`);
  if (Number(video.bitDepth) !== 8) reasons.push(`vidéo ${video.bitDepth ?? "?"} bits`);
  if (video.chroma !== "420") reasons.push(`sous-échantillonnage ${video.chroma || "inconnu"}`);
  const profile = String(video.profile || "").trim();
  const profileLower = profile.toLowerCase();
  const safeProfiles = new Set(["", "baseline", "constrained baseline", "main", "high"]);
  if (
    !safeProfiles.has(profileLower) ||
    profileLower.includes("10") ||
    profileLower.includes("4:2") ||
    profileLower.includes("4:4")
  ) {
    reasons.push(profile ? `profil vidéo ${profile}` : "profil vidéo inconnu");
  }
  if (video.interlaced) reasons.push("vidéo entrelacée");
  const rotation = normalizeRotation(video.rotation);
  if (rotation !== 0) reasons.push(`vidéo pivotée (${rotation}°` + ")");
  return reasons;
}

function planLabel(videoCopy, audioAction) {
  if (videoCopy) {
    if (audioAction === "copy") return "Copié sans perte (H.264 + AAC)";
    if (audioAction === "none") return "Copié sans perte (H.264, sans son)";
    return "Vidéo copiée sans perte, son converti en AAC 192 kbit/s";
  }
  if (audioAction === "copy") return "Converti en H.264 (CRF 19), son copié";
  if (audioAction === "none") return "Converti en H.264 (CRF 19)";
  return "Converti en H.264 (CRF 19) + AAC 192 kbit/s";
}

function summarizeMedia(media) {
  if (!media?.video) return null;
  return {
    duration: media.duration ?? null,
    video: { ...media.video },
    audio: media.audio ? { ...media.audio } : null,
  };
}

// Décision pure copie / conversion à partir du format détecté. La copie n'est
// autorisée que pour H.264 8 bits 4:2:0 (Baseline/Main/High), progressif, sans
// rotation, avec des images clés assez rapprochées ; l'audio AAC-LC (1 ou 2
// canaux) est copié, les autres sons sont convertis en AAC 192 kbit/s.
// HEVC/HDR10/AV1 ne sont pas copiés : le HLS MPEG-TS + hls.js ne les lit pas
// de façon fiable dans tous les navigateurs.
export function chooseHlsPlan(media, { keyframes = null, maxKeyframeGap = COPY_MAX_KEYFRAME_GAP_SECONDS } = {}) {
  if (!media || !media.video) {
    const plan = {
      mode: "convert",
      videoAction: "convert",
      audioAction: "convert",
      label: planLabel(false, "convert"),
      reasons: ["analyse du format impossible"],
      media: null,
      keyframes: null,
      keyframesVerified: false,
    };
    return plan;
  }
  const reasons = videoCopyBlockers(media);
  let videoCopy = reasons.length === 0;
  if (videoCopy && keyframes) {
    if (!keyframes.ok) {
      if (keyframes.complete) {
        videoCopy = false;
        reasons.push(keyframes.reason || "images clés non vérifiées");
      }
    } else {
      const first = Number(keyframes.first) || 0;
      const gap = Number(keyframes.maxGap) || 0;
      if (first > MAX_FIRST_KEYFRAME_SECONDS) {
        videoCopy = false;
        reasons.push(`première image clé trop tardive (${first.toFixed(1)} s)`);
      }
      if (videoCopy && gap > maxKeyframeGap + 0.01) {
        videoCopy = false;
        reasons.push(`images clés trop espacées (${gap.toFixed(1)} s > ${maxKeyframeGap} s)`);
      }
      if (videoCopy && keyframes.complete && keyframes.count === 1) {
        const duration = Number(media.duration);
        if (Number.isFinite(duration) && duration > maxKeyframeGap + 1) {
          videoCopy = false;
          reasons.push(`une seule image clé pour ${duration.toFixed(0)} s`);
        }
      }
    }
  }
  const audio = media.audio || null;
  let audioAction = "none";
  if (audio) {
    const codec = String(audio.codec || "").toLowerCase();
    const profile = String(audio.profile || "").trim().toLowerCase();
    const channels = Number(audio.channels);
    const safeAudio =
      codec === "aac" && profile === "lc" && (!Number.isFinite(channels) || channels <= 2);
    audioAction = safeAudio ? "copy" : "convert";
    if (!safeAudio) {
      const label = audio.profile ? `${audio.codec || "audio"} (${audio.profile})` : audio.codec || "audio";
      reasons.push(`audio ${label} converti en AAC 192 kbit/s`);
    }
  }
  const plan = {
    mode: videoCopy ? "copy" : "convert",
    videoAction: videoCopy ? "copy" : "convert",
    audioAction,
    label: planLabel(videoCopy, audioAction),
    reasons,
    media: summarizeMedia(media),
    keyframes: keyframes
      ? {
          ok: Boolean(keyframes.ok),
          complete: Boolean(keyframes.complete),
          count: keyframes.count || 0,
          first: keyframes.first,
          maxGap: keyframes.maxGap,
        }
      : null,
    keyframesVerified: Boolean(keyframes && keyframes.ok && keyframes.complete),
  };
  return plan;
}

// Écart maximal entre images clés pour garder des segments proches de la
// durée demandée : deux fois la durée de segment, au moins 2 s, plafonné à 15 s.
function keyframeGapLimit(segDuration) {
  const target = Number(segDuration) > 0 ? Number(segDuration) : 10;
  return Math.min(COPY_MAX_KEYFRAME_GAP_SECONDS, Math.max(2, target * 2));
}

async function planForMediaFile(filePath, media, { complete = true, segDuration = 10 } = {}) {
  let keyframes = null;
  if (videoCopyBlockers(media).length === 0) {
    keyframes = await scanKeyframes(filePath, { complete });
  }
  return chooseHlsPlan(media, { keyframes, maxKeyframeGap: keyframeGapLimit(segDuration) });
}

// Prépare le plan pour un fichier source local (Dashboard ou worker).
export async function planHlsFileInput(filePath, { segDuration = 10 } = {}) {
  const media = await probeMediaFile(filePath);
  if (!media) return chooseHlsPlan(null);
  return planForMediaFile(filePath, media, { complete: true, segDuration });
}

// Prépare le plan pour un flux (envoi du navigateur, relais ou source distante
// lue en flux). Le début du flux est lu jusqu'à un petit point de contrôle,
// écrit dans un fichier temporaire le temps de sonder le format, puis rejoué
// intégralement devant FFmpeg (aucun octet n'est perdu).
export async function planHlsStreamInput(
  stream,
  { probeDir = os.tmpdir(), maxBytes = PROBE_MAX_PREFIX_BYTES, segDuration = 10 } = {}
) {
  const iterator = stream[Symbol.asyncIterator]();
  const chunks = [];
  let total = 0;
  let ended = false;
  let media = null;
  const dir = probeDir || os.tmpdir();
  const tempPath = path.join(
    dir,
    `.probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  const checkpoints = [...new Set([...PROBE_CHECKPOINTS.filter((value) => value < maxBytes), maxBytes])].sort(
    (a, b) => a - b
  );
  try {
    for (let index = 0; index < checkpoints.length; index += 1) {
      const target = checkpoints[index];
      while (total < target && !ended) {
        const next = await iterator.next();
        if (next.done) {
          ended = true;
          break;
        }
        const value = next.value;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value || "");
        if (chunk.length > 0) {
          chunks.push(chunk);
          total += chunk.length;
        }
      }
      try {
        await fsp.writeFile(tempPath, Buffer.concat(chunks, total), { mode: 0o600 });
        media = await probeMediaFile(tempPath);
      } catch {
        media = null;
      }
      if (media || ended) break;
    }
    let plan;
    if (media) {
      plan = await planForMediaFile(tempPath, media, { complete: ended, segDuration });
    } else {
      plan = chooseHlsPlan(null);
    }
    const replay = Readable.from(
      (async function* replayStream() {
        for (const chunk of chunks) yield chunk;
        if (ended) return;
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          if (next.value && next.value.length) yield next.value;
        }
      })()
    );
    return { plan, stream: replay };
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
  }
}

// Lit l'en-tête d'un fichier MP4 pour dire si sa durée totale est fiable :
// "known" si mvhd (ou mehd dans mvex) donne une durée > 0, "unknown" pour un
// MP4 fragmenté à moov vide (ftyp/moov avec duration 0, sans mehd), "pending"
// s'il manque des octets pour conclure, "not-mp4" pour un autre format.
// Sur un flux (pipe), FFmpeg annonce alors seulement la durée du premier
// fragment (ex. 10,43 s pour un film de 1 h 50), ce qui bloque le pourcentage
// à 50 % et le temps restant à 0 s.
const MP4_TOP_BOXES = new Set([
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

function mehdDurationState(buffer, start, boxEnd, availEnd) {
  let offset = start;
  const end = Math.min(boxEnd, availEnd);
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > end) return "pending";
      const big = buffer.readBigUInt64BE(offset + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return "pending";
      size = Number(big);
      headerSize = 16;
    }
    if (size < headerSize) return "unknown";
    const body = offset + headerSize;
    if (type === "mehd") {
      if (body + 8 > end) return "pending";
      const version = buffer[body];
      if (version === 1) {
        if (body + 12 > end) return "pending";
        return Number(buffer.readBigUInt64BE(body + 4)) > 0 ? "known" : "unknown";
      }
      return buffer.readUInt32BE(body + 4) > 0 ? "known" : "unknown";
    }
    if (offset + size > end) return "pending";
    offset += size;
  }
  return boxEnd > availEnd ? "pending" : "unknown";
}

function moovDurationState(buffer, start, boxEnd, availEnd) {
  let offset = start;
  const end = Math.min(boxEnd, availEnd);
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > end) return "pending";
      const big = buffer.readBigUInt64BE(offset + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return "pending";
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = boxEnd - offset;
    }
    if (size < headerSize) break;
    const body = offset + headerSize;
    const childEnd = Math.min(offset + size, end);
    if (type === "mvhd") {
      if (body + 4 > childEnd) return "pending";
      const version = buffer[body];
      if (version === 1) {
        if (body + 32 > childEnd) return "pending";
        const timescale = buffer.readUInt32BE(body + 20);
        const duration = Number(buffer.readBigUInt64BE(body + 24));
        if (timescale > 0 && duration > 0) return "known";
      } else {
        if (body + 20 > childEnd) return "pending";
        const timescale = buffer.readUInt32BE(body + 12);
        const duration = buffer.readUInt32BE(body + 16);
        if (timescale > 0 && duration > 0) return "known";
      }
    } else if (type === "mehd") {
      const state = mehdDurationState(buffer, offset, offset + size, availEnd);
      if (state === "known") return "known";
    } else if (type === "mvex") {
      const state = mehdDurationState(buffer, body, offset + size, availEnd);
      if (state === "known") return "known";
      if (state === "pending" && offset + size > availEnd) return "pending";
    }
    if (offset + size > end) return boxEnd > availEnd ? "pending" : "unknown";
    offset += size;
  }
  return boxEnd > availEnd ? "pending" : "unknown";
}

export function mp4DurationStateFromHeader(buffer) {
  try {
    if (!buffer || buffer.length < 8) return "not-mp4";
    const firstType = buffer.toString("latin1", 4, 8);
    if (!MP4_TOP_BOXES.has(firstType)) return "not-mp4";
    let offset = 0;
    while (offset + 8 <= buffer.length) {
      let size = buffer.readUInt32BE(offset);
      const type = buffer.toString("latin1", offset + 4, offset + 8);
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > buffer.length) return "pending";
        const big = buffer.readBigUInt64BE(offset + 8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return "unknown";
        size = Number(big);
        headerSize = 16;
      } else if (size === 0) {
        size = buffer.length - offset;
      }
      if (size < headerSize) return "unknown";
      if (type === "moov") {
        return moovDurationState(buffer, offset + headerSize, offset + size, buffer.length);
      }
      if (type === "mdat" || type === "styp" || type === "moof") {
        // MP4 sans moov en tête : pas de durée totale dans l'en-tête.
        return "unknown";
      }
      if (offset + size > buffer.length) return "pending";
      offset += size;
      if (offset > 1024 * 1024) return "unknown";
    }
    return "pending";
  } catch {
    return "unknown";
  }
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
