// Test d'intégration complet : upload réel (FFmpeg + pipeline), couverture
// stockée sur TikTok (mock), dossiers/corbeille, sauvegarde Dropbox (mock) et
// restauration sur un serveur vierge (autre DATA_DIR), y compris couverture
// disparue de TikTok. TikTok et Dropbox sont simulés par mock-server.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import vm from "node:vm";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createZip, readZip, sanitizeArchiveBundles } from "../../lib/archive.js";
import { createPublicPlayToken } from "../../lib/media.js";
import { embedSegment, extractSegment } from "../../lib/png.js";
import { parseEnvContent } from "../../lib/env.js";
import { validateWorkerPlaylist } from "../../lib/workers.js";
import {
  buildBundlePlaylist,
  BUNDLE_BMP_DATA_OFFSET,
  BUNDLE_BMP_HEADER_BYTES,
  BUNDLE_BMP_MAX_FILE_BYTES,
  BUNDLE_BMP_ROW_BYTES,
  BUNDLE_BMP_WIDTH,
  SegmentBundler,
  bundleBmpHeader,
  bundleBmpHeaderLength,
  bundleBmpHeightForFileSize,
  bundleBmpLayout,
} from "../../lib/bundle.js";
import {
  buildFallbackPlaylist,
  isBundleJob,
  rewritePlaylist,
} from "../../lib/playlist.js";
import {
  adSiteUrlExpiresAt,
  adSiteUrlFromWebUri,
  uploadAdSiteBundle,
} from "../../lib/tiktok.js";
import {
  HF_DEFAULT_REPO,
  HF_PATH_RE,
  fetchHfSegment,
  isHfEnabled,
  isHfPath,
  isHfSegment,
  newHfSegmentPath,
  uploadHfSegment,
  uploadHfSegments,
} from "../../lib/huggingface.js";
import { config as appConfig } from "../../lib/config.js";
import { collectMediaUrlRefreshCandidates } from "../../lib/url-refresh.js";
import {
  COPY_MAX_KEYFRAME_GAP_SECONDS,
  ENCODE_AUDIO_BITRATE,
  ENCODE_CRF,
  chooseHlsPlan,
  detectFfmpegLimits,
  ffmpegResourceSummary,
  ffmpegSpawnEnv,
  ffmpegThreadCount,
  hlsEncodeArgs,
  hlsEncodeProfile,
  mp4DurationStateFromHeader,
  planHlsFileInput,
  planHlsStreamInput,
} from "../../lib/ffmpeg.js";
import { Readable } from "node:stream";
import { WORKER_PACKAGE_FILES, computeInstalledWorkerVersion } from "../../lib/worker-package.js";
import { verifyWorkerPackage } from "../../lib/worker-update.js";
import { MAX_UPLOAD_BYTES } from "../../lib/pipeline.js";
import {
  collectJobSegments,
  computeProgress,
  hasAllSegments,
  isLateFailure,
} from "../../lib/jobs.js";
import {
  buildPublicMediaList,
  buildPublicStatus,
  PUBLIC_ERROR_MESSAGE,
  PUBLIC_MEDIA_ITEM_KEYS,
  PUBLIC_STATUS_KEYS,
} from "../../lib/public-status.js";
import {
  buildStorageReport,
  cleanupStorage,
  STALE_MIN_AGE_MS,
  WISPBYTE_LIMITS,
} from "../../lib/storage.js";
import {
  MAX_REMOTE_BYTES,
  REMOTE_IDLE_TIMEOUT_MS,
  REMOTE_TOTAL_TIMEOUT_MS,
  buildRemoteHeaders,
  formatRemoteDuration,
  normalizeOriginHeader,
  normalizeRefererHeader,
  openRemoteMedia,
  pinnedLookup,
  remoteUrlForLog,
  resolveAllowedRemoteAddress,
} from "../../lib/remote-media.js";
import {
  MAX_SOURCE_BYTES,
  SOURCE_DOWNLOAD_TIMEOUT_MS,
  SOURCE_IDLE_TIMEOUT_MS,
  rangeChunkPlan,
  resolveRangeConnections,
} from "../../lib/worker-runner.js";

const ROOT = process.cwd();
// Les tests serveur et sondes gardent la pagination rapide : la pause de
// production est vérifiée par la sonde dédiée du bloc 7y6.
if (process.env.TIKTOK_SCAN_PAGE_DELAY_MS === undefined) {
  process.env.TIKTOK_SCAN_PAGE_DELAY_MS = "0";
}
const FULL_DIR = "/tmp/tkcdn-full";
const MOCK_PORT = 4599;
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
const DIR1 = path.join(FULL_DIR, "run1");
const DIR2 = path.join(FULL_DIR, "run2");
const DIR3 = path.join(FULL_DIR, "run3");
const DIR4 = path.join(FULL_DIR, "run4");
const DIR5 = path.join(FULL_DIR, "run5");
const DIR6 = path.join(FULL_DIR, "run6");
const DIR7 = path.join(FULL_DIR, "run7");
const DIR8 = path.join(FULL_DIR, "run8");
const DIR9 = path.join(FULL_DIR, "run9");
const DIR10 = path.join(FULL_DIR, "run10");
const DIR12 = path.join(FULL_DIR, "run12");
const TELEGRAM_PORT = 4699;
const TELEGRAM_BASE = `http://127.0.0.1:${TELEGRAM_PORT}`;
const TG_TOKEN = "123456:TEST-telegram-token-0123456789";
const DIR5_WORKER = path.join(FULL_DIR, "worker5");
const DIR7_WORKER = path.join(FULL_DIR, "worker7");
const DIR8_WORKER = path.join(FULL_DIR, "worker8");
const DIR11_WORKER = path.join(FULL_DIR, "worker11");
const IP_A = "203.0.113.10";
const IP_B = "198.51.100.20";
const FFMPEG = path.join(ROOT, "node_modules", "ffmpeg-static", "ffmpeg");
const ADMIN_USER = "Rafael";
const ADMIN_PASS = "rafael-test-pass-123";
const BOB_USER = "bob";
const BOB_PASS = "bob-test-pass-123";
const PUBLIC_STATUS_TEST_KEY = "public-status-test-key-0123456789abcdef";

let pass = 0;
let filmShareToken = "";
let folderPlayBeforeBackup = "";
const folderShareSecrets = [];
const failures = [];
function check(cond, message) {
  if (cond) {
    pass++;
    console.log(`  ok - ${message}`);
  } else {
    failures.push(message);
    console.log(`  FAIL - ${message}`);
  }
}
function eq(actual, expected, message) {
  check(actual === expected, `${message}${actual === expected ? "" : ` (reçu ${JSON.stringify(actual)}, attendu ${JSON.stringify(expected)})`}`);
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}
const canon = (value) => JSON.stringify(canonical(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const UUID_RE_TEST = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));

function makeServerEnv(dir, port, extra = {}) {
  return {
    ...process.env,
    DATA_DIR: dir,
    PORT: String(port),
    HOST: "127.0.0.1",
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    SESSION_SECRET: "integration-test-secret-0123456789abcdef",
    PUBLIC_STATUS_KEY: PUBLIC_STATUS_TEST_KEY,
    PUBLIC_STATUS_RATE_LIMIT: "600",
    TIKTOK_ORG_ID: "org_test_integration",
    TIKTOK_COOKIE: "csrftoken=testcsrf; sessionid=test-session",
    TIKTOK_CSRF_TOKEN: "testcsrf",
    DROPBOX_APP_KEY: "dbx_test_key",
    DROPBOX_APP_SECRET: "dbx_test_secret",
    DROPBOX_REFRESH_TOKEN: "dbx_test_refresh",
    DROPBOX_BACKUP_INTERVAL_MINUTES: "60",
    // Le battement de cœur des liens TikTok est testé séparément : différé
    // pendant les tests serveur pour ne pas fausser les compteurs du mock.
    TIKTOK_URL_REFRESH_INITIAL_DELAY_SECONDS: "3600",
    // Délai sans données court pour tester un lien bloqué sans attendre 60 s.
    REMOTE_IDLE_TIMEOUT_MS: "1500",
    TIKTOK_SCAN_PAGE_DELAY_MS: "0",
    ARCHIVE_DEEP_LIBRARY_PAGE_DELAY_MS: "0",
    // Les serveurs de test téléchargent depuis le mock sur 127.0.0.1.
    REMOTE_ALLOW_PRIVATE_HOSTS: "1",
    HF_TOKEN: "",
    HF_REPO: "",
    MOCK_BASE,
    ...extra,
  };
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // pas encore prêt
    }
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout: ${label}`);
    await sleep(100);
  }
}

function startMock() {
  const child = spawn(process.execPath, ["tests/full/mock-server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  return { child, logs };
}

// Mock local de l'API Bot Telegram : reçoit les messages envoyés par le serveur
// et les enregistre pour les tests (aucun réseau réel, aucun vrai bot).
let telegramMock = null;
const telegramDeliveries = [];
let telegramFailMode = false;
async function startTelegramMock() {
  const http = await import("node:http");
  telegramMock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    telegramDeliveries.push({ method: req.method, url: req.url, body, raw });
    if (telegramFailMode) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, description: "Panne Telegram simulée" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, result: { message_id: telegramDeliveries.length } }));
  });
  await new Promise((resolve) => telegramMock.listen(TELEGRAM_PORT, "127.0.0.1", resolve));
}
async function waitForTelegram(predicate, message, timeoutMs = 10_000) {
  return waitFor(async () => telegramDeliveries.find(predicate) || null, timeoutMs, message);
}

async function startServer(dir, port, extraEnv = {}) {
  const child = spawn(process.execPath, ["--import", path.join(ROOT, "tests/full/hook.mjs"), "server.js"], {
    cwd: ROOT,
    env: makeServerEnv(dir, port, extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error(`Serveur arrêté (${logs.join("").slice(-500)})`);
      const res = await fetch(`${base}/login`);
      return res.status === 200;
    },
    20_000,
    `démarrage serveur ${port}`
  );
  return { child, base, logs, dir };
}

async function stopServer(server) {
  if (!server?.child || server.child.exitCode !== null) return;
  server.child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.child.kill("SIGKILL");
      resolve();
    }, 3000);
    server.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function makeClient(base, defaultIp = "") {
  let cookie = "";
  const client = {
    get cookie() {
      return cookie;
    },
    async login(username, password) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const body = await res.json().catch(() => ({}));
      const setCookie = res.headers.getSetCookie?.()[0] || res.headers.get("set-cookie") || "";
      const match = /tkcdn_session=([^;]+)/.exec(setCookie);
      if (res.ok && match) cookie = `tkcdn_session=${match[1]}`;
      return { status: res.status, data: body };
    },
    async request(method, apiPath, { json, form, raw, headers = {} } = {}) {
      const h = defaultIp ? { "X-Forwarded-For": defaultIp, ...headers } : { ...headers };
      if (cookie) h.cookie = cookie;
      let body;
      if (json !== undefined) {
        h["Content-Type"] = "application/json";
        body = JSON.stringify(json);
      } else if (form !== undefined) {
        body = form;
      } else if (raw !== undefined) {
        body = raw;
      }
      const res = await fetch(`${base}${apiPath}`, { method, headers: h, body, redirect: "manual" });
      const contentType = res.headers.get("content-type") || "";
      let data;
      if (contentType.includes("application/json")) {
        data = await res.json().catch(() => null);
      } else if (
        contentType.startsWith("image/") ||
        contentType.includes("application/zip") ||
        contentType.startsWith("video/mp2t") ||
        contentType.startsWith("application/octet-stream")
      ) {
        data = Buffer.from(await res.arrayBuffer());
      } else {
        data = await res.text();
      }
      return { status: res.status, headers: res.headers, data };
    },
  };
  return client;
}

// Ouvre le player public avec le lien stable et lit le jeton éphémère injecté.
async function openPublicPlayer(client, jobId, shareToken) {
  const res = await client.request(
    "GET",
    `/player.html?job=${encodeURIComponent(jobId)}&t=${encodeURIComponent(shareToken)}`
  );
  let play = null;
  if (res.status === 200) {
    const match = /window\.TK_PUBLIC_PLAY = (\{[^<]*\});/.exec(String(res.data));
    if (match) {
      try {
        play = JSON.parse(match[1]);
      } catch {
        play = null;
      }
    }
  }
  return { res, play, html: String(res.data || "") };
}

// Ouvre une vidéo depuis la page publique d'un dossier partagé et lit le
// jeton de lecture éphémère injecté par le serveur.
async function openPublicFolderVideo(client, folderToken, jobId) {
  const res = await client.request(
    "GET",
    `/partage/${encodeURIComponent(folderToken)}/video/${encodeURIComponent(jobId)}`
  );
  let play = null;
  if (res.status === 200) {
    const match = /window\.TK_PUBLIC_PLAY = (\{[^<]*\});/.exec(String(res.data));
    if (match) {
      try {
        play = JSON.parse(match[1]);
      } catch {
        play = null;
      }
    }
  }
  return { res, play, html: String(res.data || "") };
}

// URLs de segments d'une playlist publique (lignes hors commentaires).
function cdnSegmentUrls(playlistText) {
  return String(playlistText)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

// Analyse le BMP d'un bundle ad-site : en-tête BMP 24 bits valide ("BM",
// offset données 54, DIB 40, largeur 3128, 24 bits/pixel, compression 0,
// fichier complet cohérent avec la zone pixels).
function inspectAdSiteBundleBmp(buffer) {
  const result = {
    valid: false,
    startsBm: false,
    headerValid: false,
    sizeValid: false,
    width: 0,
    height: 0,
    bpp: 0,
    dataOffset: 0,
    pixelBytes: 0,
    fileSize: 0,
    size: 0,
  };
  if (!Buffer.isBuffer(buffer) || buffer.length < 54) return result;
  result.size = buffer.length;
  result.startsBm = buffer[0] === 0x42 && buffer[1] === 0x4d;
  if (!result.startsBm) return result;
  result.fileSize = buffer.readUInt32LE(2);
  const reserved = buffer.readUInt32LE(6);
  result.dataOffset = buffer.readUInt32LE(10);
  const dibSize = buffer.readUInt32LE(14);
  result.width = buffer.readInt32LE(18);
  result.height = buffer.readInt32LE(22);
  const planes = buffer.readUInt16LE(26);
  result.bpp = buffer.readUInt16LE(28);
  const compression = buffer.readUInt32LE(30);
  result.pixelBytes = buffer.readUInt32LE(34);
  const rowBytes = Math.ceil((result.width * 3) / 4) * 4;
  result.headerValid =
    reserved === 0 &&
    result.dataOffset === BUNDLE_BMP_HEADER_BYTES &&
    dibSize === 40 &&
    result.width === BUNDLE_BMP_WIDTH &&
    result.height > 0 &&
    result.height <= 3124 &&
    planes === 1 &&
    result.bpp === 24 &&
    compression === 0 &&
    result.pixelBytes === rowBytes * result.height &&
    result.fileSize === BUNDLE_BMP_HEADER_BYTES + result.pixelBytes;
  result.sizeValid = result.fileSize === buffer.length;
  result.valid = result.startsBm && result.headerValid && result.sizeValid;
  return result;
}

// Lit une plage #EXT-X-BYTERANGE sur le CDN TikTok simulé, directement comme
// hls.js dans le navigateur (aucun service worker, aucun retrait de bloc).
async function readAdSiteRange(url, offset, length) {
  const parsed = new URL(url);
  const res = await fetch(`${MOCK_BASE}/cdn${parsed.pathname}${parsed.search}`, {
    headers: { Range: `bytes=${offset}-${offset + length - 1}` },
  });
  const raw = Buffer.from(await res.arrayBuffer());
  return { res, raw };
}

// Empreinte des trames vidéo décodées par FFmpeg (identique si le flux
// décodé est identique, quels que soient le conteneur et les horodatages).
function ffmpegDecodedVideoHash(filePath) {
  const res = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", filePath, "-map", "0:v:0", "-f", "hash", "-hash", "sha256", "-"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  if (res.status !== 0) return null;
  return /SHA256=([0-9a-f]+)/.exec(res.stdout || "")?.[1] || null;
}

// Lit le premier segment directement sur le CDN TikTok simulé, comme le ferait
// le navigateur avec son service worker (PNG -> TS), sans passer par tk-cdn.
async function readDirectSegment(playlistText) {
  const urls = cdnSegmentUrls(playlistText);
  const url = urls[0] || "";
  if (!/^https:\/\/mockcdn\.tiktok\.test\//.test(url)) {
    return { urls, url, status: 0, contentType: "", payload: null };
  }
  const res = await fetch(url.replace("https://mockcdn.tiktok.test", `${MOCK_BASE}/cdn`));
  if (!res.ok) return { urls, url, status: res.status, contentType: "", payload: null };
  const bytes = Buffer.from(await res.arrayBuffer());
  let payload = null;
  try {
    payload = await extractSegment(bytes);
  } catch {
    payload = null;
  }
  return {
    urls,
    url,
    status: res.status,
    contentType: res.headers.get("content-type") || "",
    payload,
  };
}

async function mockCall(pathname, { method = "GET", json } = {}) {
  const res = await fetch(`${MOCK_BASE}${pathname}`, {
    method,
    headers: json !== undefined ? { "Content-Type": "application/json" } : {},
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  if (pathname === "/__mock/download") {
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  }
  return res.json().catch(() => null);
}
const mockState = () => mockCall("/__mock/state");
const mockConfig = (patch) => mockCall("/__mock/config", { method: "POST", json: patch });
const mockDownload = (remotePath) => mockCall("/__mock/download", { method: "POST", json: { path: remotePath } });
async function mockDropboxUpload(remotePath, buffer) {
  const res = await fetch(`${MOCK_BASE}/dropbox-content/2/files/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": JSON.stringify({ path: remotePath, mode: "overwrite", autorename: false, mute: false }),
    },
    body: buffer,
  });
  return res.ok;
}

function createUserInDir(dir, username, password) {
  const usersModule = path.join(ROOT, "lib", "users.js");
  const code = `import(${JSON.stringify(usersModule)}).then((m) => m.createUser({ username: ${JSON.stringify(username)}, password: ${JSON.stringify(password)} })).then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); })`;
  const result = spawnSync(process.execPath, ["-e", code], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dir, ADMIN_USER, ADMIN_PASSWORD: ADMIN_PASS },
    encoding: "utf8",
  });
  check(result.status === 0, `Création du compte « ${username} » dans ${path.basename(dir)}`);
}

async function waitJob(client, id, timeoutMs = 60_000) {
  return waitFor(
    async () => {
      const res = await client.request("GET", `/api/jobs/${id}`);
      if (res.status !== 200 || !res.data) return null;
      return ["done", "error"].includes(res.data.status) ? res.data : null;
    },
    timeoutMs,
    `fin du traitement ${id}`
  );
}

async function uploadMedia(client, base, samplePath, name, seg = 2) {
  const id = crypto.randomUUID();
  const form = new FormData();
  form.append("seg", String(seg));
  form.append("video", new Blob([fs.readFileSync(samplePath)], { type: "video/mp4" }), name);
  const res = await fetch(`${base}/upload?id=${encodeURIComponent(id)}&seg=${seg}`, {
    method: "POST",
    headers: client.cookie ? { cookie: client.cookie } : {},
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  check(res.status === 202 && data.jobId === id, `Upload accepté (HTTP 202) pour « ${name} »`);
  const job = await waitJob(client, id);
  eq(job.status, "done", `Conversion terminée pour « ${name} »`);
  check(job.segmentsTotal >= 1, `Segments produits pour « ${name} » : ${job.segmentsTotal}`);
  return { id, job };
}

// Envoie une vidéo sans attendre la fin : en mode distribuée, le job reste
// en file jusqu'à ce qu'un worker le réclame.
async function uploadOnly(client, base, samplePath, name, seg = 2) {
  const id = crypto.randomUUID();
  const form = new FormData();
  form.append("seg", String(seg));
  form.append("video", new Blob([fs.readFileSync(samplePath)], { type: "video/mp4" }), name);
  const res = await fetch(`${base}/upload?id=${encodeURIComponent(id)}&seg=${seg}`, {
    method: "POST",
    headers: client.cookie ? { cookie: client.cookie } : {},
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return { id, status: res.status, data };
}

// Démarre un envoi sans attendre la réponse : le relais en mode distribué
// attend qu'un worker vienne récupérer le flux avant de répondre.
function startUploadRequest(client, base, samplePath, name, seg = 2, id = crypto.randomUUID()) {
  const fileBytes = fs.readFileSync(samplePath);
  const form = new FormData();
  form.append("seg", String(seg));
  form.append("video", new Blob([fileBytes], { type: "video/mp4" }), name);
  const headers = {
    ...(client.cookie ? { cookie: client.cookie } : {}),
    "x-upload-size": String(fileBytes.length),
  };
  const promise = fetch(`${base}/upload?id=${encodeURIComponent(id)}&seg=${seg}`, {
    method: "POST",
    headers,
    body: form,
  }).then(async (res) => ({
    status: res.status,
    data: await res.json().catch(() => ({})),
  }));
  return { id, promise };
}

// Envoi lent depuis le navigateur (corps multipart envoyé par morceaux) pour
// vérifier que le worker démarre FFmpeg avant la fin de l'envoi.
function startSlowUploadRequest(client, base, samplePath, name, seg = 2, options = {}) {
  const id = crypto.randomUUID();
  const fileBytes = fs.readFileSync(samplePath);
  const boundary = `----tkcdn${crypto.randomBytes(8).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${name}"\r\nContent-Type: video/mp4\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const total = head.length + fileBytes.length + tail.length;
  const chunks = Math.max(2, options.chunks || 14);
  const delayMs = options.delayMs ?? 120;
  const chunkSize = Math.max(1, Math.ceil(fileBytes.length / chunks));
  const progress = { sentFileBytes: 0, finishedBody: false };
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(new Uint8Array(head));
      let offset = 0;
      while (offset < fileBytes.length) {
        const end = Math.min(fileBytes.length, offset + chunkSize);
        controller.enqueue(new Uint8Array(fileBytes.subarray(offset, end)));
        offset = end;
        progress.sentFileBytes = offset;
        await sleep(delayMs);
      }
      controller.enqueue(new Uint8Array(tail));
      progress.finishedBody = true;
      controller.close();
    },
  });
  const promise = fetch(`${base}/upload?id=${encodeURIComponent(id)}&seg=${seg}`, {
    method: "POST",
    headers: {
      ...(client.cookie ? { cookie: client.cookie } : {}),
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(total),
      "x-upload-size": String(fileBytes.length),
    },
    body,
    duplex: "half",
  }).then(async (res) => ({ status: res.status, data: await res.json().catch(() => ({})) }));
  return { id, promise, progress, fileBytes };
}

async function waitRelayQueued(client, id) {
  return waitFor(
    async () => {
      const response = await client.request("GET", `/api/jobs/${id}`);
      return response.status === 200 && response.data?.status === "queued" ? response.data : null;
    },
    10_000,
    `job en file ${id}`
  );
}

async function downloadRelaySource(base, token, jobId, leaseId) {
  const response = await fetch(`${base}/api/workers/jobs/${jobId}/source`, {
    headers: { Authorization: `Bearer ${token}`, "X-Worker-Lease": leaseId },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const confirmed = await fetch(`${base}/api/workers/jobs/${jobId}/source-spooled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ leaseId, bytes: bytes.length }),
  });
  return { status: response.status, bytes: bytes.length, confirmed: confirmed.status };
}

async function confirmRelaySource(base, token, jobId, leaseId, bytes) {
  const response = await fetch(`${base}/api/workers/jobs/${jobId}/source-spooled`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ leaseId, bytes }),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

function makeWorkerEnv(dir, extra = {}) {
  return {
    ...process.env,
    DATA_DIR: dir,
    MOCK_BASE,
    TIKTOK_ORG_ID: "",
    TIKTOK_COOKIE: "",
    TIKTOK_CSRF_TOKEN: "",
    HF_TOKEN: "",
    HF_REPO: "",
    ...extra,
  };
}

async function startWorkerProcess(dir, extra = {}, options = {}) {
  const root = options.root || ROOT;
  const child = spawn(
    process.execPath,
    ["--import", path.join(ROOT, "tests/full/hook.mjs"), path.join(root, "worker.js")],
    { cwd: root, env: makeWorkerEnv(dir, extra), stdio: ["ignore", "pipe", "pipe"] }
  );
  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  try {
    await waitFor(
      async () => {
        if (child.exitCode !== null) return false;
        return logs.join("").includes("prêt");
      },
      15_000,
      "démarrage du worker FFmpeg"
    );
  } catch (err) {
    throw new Error(`${err.message} — code=${child.exitCode} logs=${logs.join("").slice(-1500)}`);
  }
  return { child, logs };
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const start = Date.now();
  while (Date.now() - start < 3000) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // déjà arrêté
  }
}

function readPidFile(pidPath) {
  try {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function copyWorkerInstall(dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  for (const rel of WORKER_PACKAGE_FILES) {
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), target);
  }
  fs.chmodSync(path.join(dest, "bin", "tk.mjs"), 0o755);
  fs.chmodSync(path.join(dest, "scripts", "install-tk.sh"), 0o755);
  // Les dépendances npm (ffmpeg-static) restent celles du dossier du projet.
  const modules = path.join(dest, "node_modules");
  if (!fs.existsSync(modules)) fs.symlinkSync(path.join(ROOT, "node_modules"), modules, "dir");
}

function runCommand(command, args, { cwd = ROOT, env = process.env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let done = false;
    let timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // déjà arrêté
      }
    }, timeoutMs);
    const finish = (status, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Laisse arriver la fin de la sortie déjà envoyée.
      setTimeout(() => resolve({ status, signal, output: chunks.join("") }), 150);
    };
    child.stdout.on("data", (d) => chunks.push(d.toString()));
    child.stderr.on("data", (d) => chunks.push(d.toString()));
    child.on("error", () => finish(1, null));
    child.on("exit", (code, signal) => finish(code, signal));
  });
}

async function uploadCover(client, contentId, buffer, filename = "cover.png", type = "image/png") {
  const form = new FormData();
  form.append("cover", new Blob([buffer], { type }), filename);
  return client.request("POST", `/api/media/${contentId}/cover`, { form });
}

function mediaSnapshot(payload) {
  return {
    folders: (payload.folders || [])
      .map((folder) => ({
        id: folder.id,
        name: folder.name,
        parentId: folder.parentId || null,
        createdAt: folder.createdAt || null,
        shared: Boolean(folder.shared),
        publicFolderUrl: folder.publicFolderUrl || null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    items: (payload.items || [])
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description || "",
        folderId: item.folderId || null,
        folderPath: (item.folderPath || []).map((folder) => ({ id: folder.id, name: folder.name })),
        trashedAt: item.trashedAt || null,
        status: item.status,
        playerUrl: item.playerUrl || null,
        publicPlayerUrl: item.publicPlayerUrl || null,
        segmentsTotal: item.segmentsTotal || 0,
        coverUrl: item.coverUrl ? item.coverUrl.replace(/\?v=\d+/, "?v=*") : null,
        coverMissing: Boolean(item.coverMissing),
        backupStatus: item.backup?.status || null,
        backupOutdated: item.backup?.outdated ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function contentsSnapshot(payload) {
  return (payload.contents || [])
    .map((content) => ({
      id: content.id,
      name: content.name,
      status: content.status,
      quality: content.quality || null,
      duration: content.duration ?? null,
      size: content.size ?? null,
      segmentsTotal: content.segmentsTotal || 0,
      segments: (content.segments || []).map((segment) => segment.name),
      playerUrl: content.playerUrl || null,
      publicPlayerUrl: content.publicPlayerUrl || null,
      archivable: Boolean(content.archivable),
      backup: content.backup
        ? {
            status: content.backup.status,
            outdated: Boolean(content.backup.outdated),
            path: content.backup.path || null,
            filename: content.backup.filename || null,
            size: content.backup.size ?? null,
            uploadedAt: content.backup.uploadedAt ?? null,
            automatic: Boolean(content.backup.automatic),
          }
        : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

const mock = startMock();
let server1 = null;
let server2 = null;
let server3 = null;
let server4 = null;
let server5 = null;
let server6 = null;
let server7 = null;
let server8 = null;
let server9 = null;
let server10 = null;
let server12 = null;
let remoteSourceServer = null;
let worker5 = null;
let worker7 = null;
let worker8 = null;
let worker11 = null;
let worker11Shell = null;
let worker11Url = null;
let workerLogs = [];
let serverLogs = [];
try {
  await waitFor(async () => (await mockState())?.images, 10_000, "démarrage du mock");
  console.log("Mock TikTok + Dropbox prêt (simulation locale, aucun compte réel).");
  await startTelegramMock();

  fs.rmSync(FULL_DIR, { recursive: true, force: true });
  fs.mkdirSync(FULL_DIR, { recursive: true });
  fs.mkdirSync(DIR1, { recursive: true });
  fs.mkdirSync(DIR2, { recursive: true });
  fs.mkdirSync(DIR3, { recursive: true });
  fs.mkdirSync(DIR4, { recursive: true });
  fs.mkdirSync(DIR5, { recursive: true });
  fs.mkdirSync(DIR6, { recursive: true });
  fs.mkdirSync(DIR7, { recursive: true });
  fs.mkdirSync(DIR8, { recursive: true });
  fs.mkdirSync(DIR9, { recursive: true });
  fs.mkdirSync(DIR10, { recursive: true });
  fs.mkdirSync(DIR12, { recursive: true });
  fs.mkdirSync(DIR5_WORKER, { recursive: true });
  const samplePath = path.join(FULL_DIR, "sample.mp4");
  const cover1Path = path.join(FULL_DIR, "cover1.png");
  const cover2Path = path.join(FULL_DIR, "cover2.png");

  console.log("0. Préparation de la vidéo et des images de couverture");
  let ff = spawnSync(
    FFMPEG,
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
      "-f", "lavfi", "-i", "sine=frequency=440",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart",
      samplePath,
    ],
    { encoding: "utf8" }
  );
  check(ff.status === 0 && fs.existsSync(samplePath) && fs.statSync(samplePath).size > 1000, "Vidéo MP4 de test générée par FFmpeg");
  ff = spawnSync(
    FFMPEG,
    ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=800x450:d=0.1", "-frames:v", "1", cover1Path],
    { encoding: "utf8" }
  );
  check(ff.status === 0 && fs.existsSync(cover1Path), "Image de couverture 1 générée");
  ff = spawnSync(
    FFMPEG,
    ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=1024x576:d=0.1", "-frames:v", "1", cover2Path],
    { encoding: "utf8" }
  );
  check(ff.status === 0 && fs.existsSync(cover2Path), "Image de couverture 2 générée");
  const cover1 = fs.readFileSync(cover1Path);
  const cover2 = fs.readFileSync(cover2Path);

  console.log("1. Démarrage du serveur 1 et création du compte bob");
  server1 = await startServer(DIR1, 3311);
  createUserInDir(DIR1, BOB_USER, BOB_PASS);
  const admin1 = makeClient(server1.base);
  const bob1 = makeClient(server1.base);
  let login = await admin1.login(ADMIN_USER, ADMIN_PASS);
  eq(login.status, 200, "Connexion admin sur le serveur 1");
  login = await bob1.login(BOB_USER, BOB_PASS);
  eq(login.status, 200, "Connexion de bob sur le serveur 1");

  const anon = makeClient(server1.base, IP_A);
  eq((await anon.request("GET", "/api/media")).status, 401, "GET /api/media sans session refusé (401)");
  eq((await anon.request("GET", "/api/media/00000000-0000-4000-8000-000000000000/cover")).status, 401, "GET couverture sans session refusé (401)");
  eq((await anon.request("POST", "/api/contents/backup/restore")).status, 401, "POST restauration sans session refusé (401)");
  eq((await anon.request("POST", "/api/backup/save")).status, 401, "POST sauvegarde état sans session refusé (401)");

  console.log("1b. Sécurité : en-têtes, révocation de session, frein de connexion");
  const loginPageRes = await fetch(`${server1.base}/login`);
  check(
    loginPageRes.headers.get("x-content-type-options") === "nosniff" &&
      loginPageRes.headers.get("x-frame-options") === "SAMEORIGIN" &&
      loginPageRes.headers.get("referrer-policy") === "no-referrer" &&
      String(loginPageRes.headers.get("content-security-policy") || "").includes("frame-ancestors 'self'") &&
      !loginPageRes.headers.get("x-powered-by"),
    "Page de connexion : en-têtes de sécurité présents et X-Powered-By absent"
  );
  const configHeaders = await admin1.request("GET", "/api/config");
  check(
    String(configHeaders.headers.get("cache-control") || "").includes("no-store") &&
      configHeaders.headers.get("x-content-type-options") === "nosniff" &&
      configHeaders.headers.get("x-frame-options") === "SAMEORIGIN" &&
      configHeaders.headers.get("referrer-policy") === "no-referrer" &&
      !configHeaders.headers.get("x-powered-by"),
    "API privée : no-store, nosniff, anti-clickjacking et Referrer-Policy"
  );
  const libraryHeaders = await admin1.request("GET", "/api/library");
  check(
    String(libraryHeaders.headers.get("cache-control") || "").includes("no-store"),
    "GET /api/library servi sans cache (no-store)"
  );
  const tempSession = makeClient(server1.base);
  await tempSession.login(ADMIN_USER, ADMIN_PASS);
  const copiedCookie = tempSession.cookie;
  check(
    Boolean(copiedCookie) &&
      (await tempSession.request("GET", "/api/auth/me")).status === 200,
    "Session temporaire valide avant déconnexion"
  );
  eq((await tempSession.request("POST", "/api/auth/logout")).status, 200, "Déconnexion de la session temporaire");
  const reusedAfterLogout = await fetch(`${server1.base}/api/auth/me`, {
    headers: { cookie: copiedCookie },
  });
  eq(reusedAfterLogout.status, 401, "Cookie copié avant logout refusé après déconnexion (401)");
  eq((await admin1.request("GET", "/api/auth/me")).status, 200, "La déconnexion d'une session ne coupe pas les autres sessions");
  const csrfEvil = await fetch(`${server1.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example", "X-Forwarded-For": "192.0.2.70" },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  const csrfSame = await fetch(`${server1.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server1.base, "X-Forwarded-For": "192.0.2.71" },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  check(
    csrfEvil.status === 403 && csrfSame.status === 200,
    "CSRF : méthode mutante avec Origin étranger refusée (403), même origine acceptée"
  );

  const longUsernameRes = await fetch(`${server1.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.60" },
    body: JSON.stringify({ username: "a".repeat(200), password: "x" }),
  });
  eq(longUsernameRes.status, 400, "Identifiant trop long refusé avant calcul scrypt (400)");
  let ipSprayLastStatus = 0;
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${server1.base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.61" },
      body: JSON.stringify({ username: `inconnu-${i}`, password: "mauvais" }),
    });
    ipSprayLastStatus = r.status;
    await r.arrayBuffer().catch(() => {});
  }
  eq(ipSprayLastStatus, 401, "Trente essais sur des identifiants différents restent des 401");
  const ipLockedRes = await fetch(`${server1.base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.61" },
    body: JSON.stringify({ username: "encore-un-autre", password: "mauvais" }),
  });
  check(
    ipLockedRes.status === 429 && Number(ipLockedRes.headers.get("retry-after")) > 0,
    "Verrou global par IP : varier les identifiants ne contourne plus le frein (429)"
  );
  await ipLockedRes.arrayBuffer().catch(() => {});

  console.log("2. Upload réel de deux médias via le pipeline");
  const mediaA = await uploadMedia(admin1, server1.base, samplePath, "Film principal.mp4", 2);
  const mediaB = await uploadMedia(admin1, server1.base, samplePath, "Brouillon série.mp4", 2);
  const idA = mediaA.id;
  const idB = mediaB.id;
  check(
    mediaA.job.encodeMode === "copy" &&
      mediaA.job.videoAction === "copy" &&
      mediaA.job.audioAction === "copy" &&
      mediaA.job.encodeLabel === "Copié sans perte (H.264 + AAC)",
    "Pipeline local : vidéo H.264/AAC copiée sans perte (encodeMode copy, libellé affiché)"
  );
  const mediaState = await admin1.request("GET", "/api/media");
  eq(mediaState.status, 200, "GET /api/media admin répond 200");
  const initialItems = mediaState.data.items || [];
  check(initialItems.some((item) => item.id === idA) && initialItems.some((item) => item.id === idB), "Les deux médias uploadés sont listés dans Médias");
  const filmFolder = mediaState.data.folders.find((folder) => folder.name === "Film");
  const serieFolder = mediaState.data.folders.find((folder) => folder.name === "Série");
  check(Boolean(filmFolder && serieFolder), "Dossiers par défaut Film et Série présents");
  eq(initialItems.find((item) => item.id === idA).coverUrl, null, "Aucune couverture initialement");
  const keyFileA = path.join(DIR1, "outputs", idA, "enc.key");
  const jobFileA = path.join(DIR1, "outputs", idA, "job.json");
  const masterFileA = path.join(DIR1, "outputs", idA, "master.m3u8");
  const jobDirA = path.join(DIR1, "outputs", idA);
  check(
    [keyFileA, jobFileA, masterFileA].every((file) => (fs.statSync(file).mode & 0o077) === 0) &&
      (fs.statSync(jobDirA).mode & 0o077) === 0,
    "Clé AES, playlist, job.json et dossier de contenu non accessibles aux autres utilisateurs"
  );
  const initialItemA = initialItems.find((item) => item.id === idA);
  const initialItemB = initialItems.find((item) => item.id === idB);
  const publicLinkA = initialItemA?.publicPlayerUrl || "";
  const publicLinkB = initialItemB?.publicPlayerUrl || "";
  let tokenA = new URL(publicLinkA || "http://x/", "http://x").searchParams.get("t") || "";
  const tokenB = new URL(publicLinkB || "http://x/", "http://x").searchParams.get("t") || "";
  check(
    publicLinkA.startsWith(`/player.html?job=${idA}&t=`) && /^[A-Za-z0-9_-]{24,64}$/.test(tokenA),
    "Média A : lien public stable avec jeton non devinable"
  );
  check(
    publicLinkB.startsWith(`/player.html?job=${idB}&t=`) && /^[A-Za-z0-9_-]{24,64}$/.test(tokenB) && tokenA !== tokenB,
    "Média B : jeton public distinct de celui de A"
  );
  const contentsInitial = await admin1.request("GET", "/api/contents");
  eq(
    contentsInitial.data.contents.find((content) => content.id === idA)?.publicPlayerUrl,
    publicLinkA,
    "Onglet Contenus : même lien public que dans Médias"
  );
  const contentAInitial = contentsInitial.data.contents.find((content) => content.id === idA);
  check(
    contentAInitial?.encodeMode === "copy" && /Copié sans perte/.test(contentAInitial?.encodeLabel || ""),
    "Onglet Contenus : information « Copié sans perte » présente avec son libellé"
  );

  console.log("2b. Lecteur public : jetons de lecture éphémères liés à l'IP");
  const anonOtherIp = makeClient(server1.base, IP_B);
  const visitA1 = await openPublicPlayer(anon, idA, tokenA);
  check(
    visitA1.res.status === 200 && visitA1.html.includes("/js/player.js"),
    "Page du player public accessible sans session (HTTP 200)"
  );
  check(
    String(visitA1.res.headers.get("cache-control") || "").includes("no-store"),
    "Page du player public servie sans cache (Cache-Control: no-store)"
  );
  check(
    visitA1.res.headers.get("referrer-policy") === "no-referrer" &&
      visitA1.res.headers.get("x-content-type-options") === "nosniff" &&
      String(visitA1.res.headers.get("x-robots-tag") || "").includes("noindex"),
    "Player public média : Referrer-Policy no-referrer, nosniff et noindex"
  );
  const playA1 = visitA1.play;
  check(
    Boolean(playA1 && playA1.job === idA && /^[A-Za-z0-9_-]{24,64}$/.test(playA1.token || "")),
    "Visite 1 : jeton de lecture éphémère aléatoire créé pour le média A"
  );
  check(playA1?.token !== tokenA, "Jeton de lecture différent du jeton stable du lien de partage");
  check(!visitA1.html.includes(tokenA), "Page du player : le jeton stable du lien de partage n'apparaît pas");
  check(playA1?.ttlSeconds === 14400, "Jeton de lecture valable 4 heures (TTL 14400 s)");
  check(
    Number.isFinite(playA1?.expiresAt) &&
      playA1.expiresAt - Date.now() > 14_390_000 &&
      playA1.expiresAt - Date.now() <= 14_400_000,
    "Expiration du jeton fixée à environ 4 heures après sa création"
  );
  const visitA2 = await openPublicPlayer(anon, idA, tokenA);
  check(
    visitA2.res.status === 200 && Boolean(visitA2.play?.token) && visitA2.play.token !== playA1?.token,
    "Deuxième visite (même IP) : nouveau jeton de lecture différent du premier"
  );
  const playA2 = visitA2.play;
  eq((await anon.request("GET", "/js/player.js")).status, 200, "Script du player accessible sans session");
  eq((await anon.request("GET", "/vendor/hls.min.js")).status, 200, "hls.js accessible sans session");
  check(
    [401, 404].includes((await anon.request("GET", "/js/png-payload.js")).status) &&
      !fs.existsSync(path.join(ROOT, "public", "js", "png-payload.js")),
    "Décodeur interne retiré des fichiers publics (plus servi, aucune fuite du format)"
  );
  const swRemovedRes = await anon.request("GET", "/sw.js");
  const jpegBlocksRemovedRes = await anon.request("GET", "/js/jpeg-blocks.js");
  check(
    [401, 404].includes(swRemovedRes.status) && [401, 404].includes(jpegBlocksRemovedRes.status),
    "Service worker et js/jpeg-blocks.js supprimés (plus servis, lecture directe par hls.js)"
  );

  console.log("2a-bis. Page et API de statut publiques");
  const statusPageAnon = await anon.request("GET", "/status.html");
  check(
    statusPageAnon.status === 200 &&
      String(statusPageAnon.data).includes("Traitement de votre média en cours, merci de patienter") &&
      String(statusPageAnon.data).includes("/api/public/status/") &&
      String(statusPageAnon.data).includes("statusProgressFill") &&
      String(statusPageAnon.data).includes("statusEta") &&
      !String(statusPageAnon.data).includes("tokenA"),
    "Page publique /status.html accessible sans session, sans donnée sensible"
  );
  check(
    String(statusPageAnon.data).includes("statusList") &&
      String(statusPageAnon.data).includes("Suivi de tous les médias") &&
      String(statusPageAnon.data).includes("/api/public/status") &&
      String(statusPageAnon.data).includes("LIST_ACTIVE_POLL_MS = 2000") &&
      String(statusPageAnon.data).includes("LIST_IDLE_POLL_MS = 6000"),
    "Page publique /status.html : mode liste de tous les médias sans paramètre et suivi d'un média conservé"
  );
  const statusPageNoIndex = await anon.request("GET", "/status.html");
  check(
    String(statusPageNoIndex.headers.get("cache-control") || "").includes("no-store") ||
      String(statusPageNoIndex.data).includes('name="robots" content="noindex, nofollow"'),
    "Page de statut publique non indexable"
  );
  eq(
    (await anon.request("GET", `/api/public/status/${idA}`)).status,
    401,
    "Statut public sans jeton refusé (401)"
  );
  eq(
    (await anon.request("GET", `/api/public/status/${idA}?t=${encodeURIComponent("mauvais-jeton-public-1234567890")}`)).status,
    403,
    "Statut public avec mauvais jeton refusé (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/status/${idA}?t=${encodeURIComponent(tokenB)}`)).status,
    403,
    "Statut public avec le jeton d'un autre média refusé (403)"
  );
  const statusA = await anon.request(
    "GET",
    `/api/public/status/${idA}?t=${encodeURIComponent(tokenA)}`
  );
  const statusKeysA = Object.keys(statusA.data || {});
  check(
    statusA.status === 200 &&
      statusA.data?.ok === true &&
      statusA.data?.status === "ready" &&
      statusA.data?.stage === "done" &&
      statusA.data?.stageLabel === "Prêt" &&
      statusA.data?.percent === 100 &&
      statusA.data?.etaSeconds === 0 &&
      statusA.data?.ready === true &&
      statusA.data?.message === null &&
      statusKeysA.length === 8 &&
      statusKeysA.every((key) =>
        ["ok", "status", "stage", "stageLabel", "percent", "etaSeconds", "ready", "message"].includes(key)
      ),
    "API /api/public/status : média prêt, pourcentage 100 %, temps 0, champs publics uniquement"
  );
  const statusAJson = JSON.stringify(statusA.data || {});
  check(
    !statusAJson.includes(idA) &&
      !statusAJson.includes(tokenA) &&
      !statusAJson.includes("Film principal") &&
      !statusAJson.includes(DIR1) &&
      !statusAJson.includes("source") &&
      String(statusA.headers.get("cache-control") || "").includes("no-store"),
    "API de statut publique : aucune URL source, aucun jeton, aucun chemin, aucun titre ni identifiant interne, sans cache"
  );
  eq(
    (await anon.request("GET", `/api/status?t=${encodeURIComponent(tokenA)}`)).status,
    401,
    "Le statut privé /api/status reste refusé sans session (401)"
  );

  console.log("2a-ter. Liste publique de tous les médias");
  const publicListNoKey = await anon.request("GET", "/api/public/status");
  const publicListBadKey = await anon.request("GET", "/api/public/status", {
    headers: { "X-API-Key": "mauvaise-cle" },
  });
  check(
    publicListNoKey.status === 401 &&
      publicListBadKey.status === 401 &&
      publicListNoKey.data?.ok === false &&
      publicListBadKey.data?.ok === false,
    "Liste publique /api/public/status : refusée sans clé ou avec mauvaise clé (401)"
  );
  const publicList = await anon.request("GET", "/api/public/status", {
    headers: { "X-API-Key": PUBLIC_STATUS_TEST_KEY },
  });
  const publicListQuery = await anon.request(
    "GET",
    `/api/public/status?key=${encodeURIComponent(PUBLIC_STATUS_TEST_KEY)}`
  );
  check(
    publicListQuery.status === 200 && publicListQuery.data?.ok === true,
    "Liste publique /api/public/status : clé acceptée aussi par le paramètre ?key="
  );
  const publicListMedia = Array.isArray(publicList.data?.media) ? publicList.data.media : [];
  const publicListItemA = publicListMedia.find(
    (item) => typeof item?.publicPlayerUrl === "string" && item.publicPlayerUrl.includes(`job=${idA}&`)
  );
  const publicListItemB = publicListMedia.find(
    (item) => typeof item?.publicPlayerUrl === "string" && item.publicPlayerUrl.includes(`job=${idB}&`)
  );
  check(
    publicList.status === 200 &&
      publicList.data?.ok === true &&
      publicList.data?.count === publicListMedia.length &&
      publicListMedia.length >= 2 &&
      Boolean(publicListItemA) &&
      Boolean(publicListItemB) &&
      String(publicList.headers.get("cache-control") || "").includes("no-store") &&
      String(publicList.headers.get("x-robots-tag") || "").includes("noindex") &&
      publicList.headers.get("ratelimit-limit") === "600" &&
      /^\d+$/.test(String(publicList.headers.get("ratelimit-remaining") || "")) &&
      /^\d+$/.test(String(publicList.headers.get("ratelimit-reset") || "")),
    "Liste publique /api/public/status : bonne clé, sans session, sans cache, en-têtes de limite présents"
  );
  check(
    publicListMedia.every((item) => {
      const keys = Object.keys(item || {});
      return (
        keys.length === PUBLIC_MEDIA_ITEM_KEYS.length &&
        keys.every((key) => PUBLIC_MEDIA_ITEM_KEYS.includes(key))
      );
    }) &&
      publicListItemA?.ok === true &&
      publicListItemA?.status === "ready" &&
      publicListItemA?.stage === "done" &&
      publicListItemA?.percent === 100 &&
      publicListItemA?.etaSeconds === 0 &&
      publicListItemA?.ready === true &&
      publicListItemA?.message === null &&
      publicListItemA?.publicPlayerUrl === `/player.html?job=${idA}&t=${encodeURIComponent(tokenA)}` &&
      publicListItemA?.publicStatusUrl === `/status.html?job=${idA}&t=${encodeURIComponent(tokenA)}`, 
    "Liste publique : champs publics d'un média + liens player et suivi exacts"
  );
  const publicListJson = JSON.stringify(publicListMedia);
  check(
    !publicListJson.includes(DIR1) &&
      !publicListJson.includes("Film principal") &&
      !publicListJson.includes("source") &&
      !publicListJson.includes("workerName") &&
      !publicListJson.includes("owner") &&
      !publicListJson.includes("Rafael") &&
      !publicListJson.includes("error\":\"") &&
      publicListMedia.every(
        (item) =>
          !("name" in item) &&
          !("error" in item) &&
          !("workerName" in item) &&
          !("owner" in item) &&
          !("sourceRemote" in item) &&
          !("token" in item)
      ),
    "Liste publique : aucune donnée sensible (chemin, source, worker, propriétaire, erreur interne, nom de fichier)"
  );

  const publicPlaylistA = await anon.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}`
  );
  const publicPlaylistTextA = String(publicPlaylistA.data);
  check(
    publicPlaylistA.status === 200 &&
      String(publicPlaylistA.headers.get("cache-control") || "").includes("no-store"),
    "Playlist publique A servie sans session et sans cache"
  );
  check(
    publicPlaylistTextA.includes(`/api/public/player/${idA}/key?t=${encodeURIComponent(playA1.token)}`) &&
      !publicPlaylistTextA.includes(tokenA),
    "Playlist publique A : clé avec jeton éphémère, jamais le jeton stable"
  );
  const directSegmentA = await readDirectSegment(publicPlaylistTextA);
  check(
    directSegmentA.urls.length > 0 &&
      directSegmentA.urls.every(
        (url) => url.startsWith("https://mockcdn.tiktok.test/") && url.includes("x-expires=")
      ),
    "Playlist publique A : segments pointent directement sur les URLs signées du CDN TikTok"
  );
  check(
    !publicPlaylistTextA.includes(`/api/public/player/${idA}/seg_`) &&
      !publicPlaylistTextA.includes(encodeURIComponent(tokenA)),
    "Playlist publique A : aucune URL de segment tk-cdn et jamais le jeton stable"
  );
  check(
    directSegmentA.status === 200 &&
      directSegmentA.contentType === "image/png" &&
      Buffer.isBuffer(directSegmentA.payload) &&
      directSegmentA.payload.length > 100,
    "Segment public A lu directement sur le CDN TikTok (PNG décodé en TS côté navigateur)"
  );
  const removedSegmentA = `/api/public/player/${idA}/seg_00000.ts?t=${encodeURIComponent(playA1.token)}`;
  const removedSegmentRes = await anon.request("GET", removedSegmentA);
  check(
    removedSegmentRes.status === 404 &&
      !String(removedSegmentRes.headers.get("content-type") || "").startsWith("video/"),
    "Aucune route de segment public : le flux vidéo ne passe jamais par tk-cdn (404)"
  );
  const publicKeyA = await anon.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(playA1.token)}`
  );
  check(
    publicKeyA.status === 200 &&
      Buffer.isBuffer(publicKeyA.data) &&
      publicKeyA.data.length === 16 &&
      String(publicKeyA.headers.get("cache-control") || "").includes("no-store"),
    "Clé AES publique A servie sans session et sans cache"
  );
  check(
    (() => {
      if (!Buffer.isBuffer(publicKeyA.data) || !Buffer.isBuffer(directSegmentA.payload)) return false;
      try {
        const ivMatch = /#EXT-X-KEY:[^\n]*IV=0x([0-9a-fA-F]+)/.exec(publicPlaylistTextA);
        const iv = ivMatch
          ? Buffer.from(ivMatch[1].padStart(32, "0").slice(-32), "hex")
          : Buffer.alloc(16);
        const decipher = crypto.createDecipheriv("aes-128-cbc", publicKeyA.data, iv);
        const ts = Buffer.concat([decipher.update(directSegmentA.payload), decipher.final()]);
        return ts.length > 100 && ts[0] === 0x47;
      } catch {
        return false;
      }
    })(),
    "Clé AES publique + segment CDN donnent un flux TS valide (déchiffrement côté navigateur)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA2.token)}`)).status,
    200,
    "Jeton de la deuxième visite A fonctionnel"
  );

  console.log("2b-2. CORS du player public (Visionary)");
  const VISIONARY_ORIGIN = "https://alpha-visionary.xo.je";
  const CORS_LOCAL_ORIGIN = "http://localhost:3000";
  const UNKNOWN_ORIGIN = "https://evil.example";
  const playlistUrlA = `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}`;
  const keyUrlA = `/api/public/player/${idA}/key?t=${encodeURIComponent(playA1.token)}`;
  const playerPageUrlA = `/player.html?job=${idA}&t=${encodeURIComponent(tokenA)}`;
  const withOrigin = (origin, headers = {}) => ({ headers: { Origin: origin, ...headers } });

  const corsPage = await anon.request("GET", playerPageUrlA, withOrigin(VISIONARY_ORIGIN));
  check(
    corsPage.status === 200 &&
      corsPage.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN &&
      String(corsPage.headers.get("vary") || "")
        .toLowerCase()
        .split(",")
        .map((value) => value.trim())
        .includes("origin"),
    "CORS : page du player autorisée pour Visionary (origine exacte, Vary: Origin)"
  );
  const corsStatusPage = await anon.request("GET", "/status.html", withOrigin(VISIONARY_ORIGIN));
  check(
    corsStatusPage.status === 200 &&
      corsStatusPage.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN,
    "CORS : page de statut publique autorisée pour Visionary"
  );
  const corsStatusApi = await anon.request(
    "GET",
    `/api/public/status/${idA}?t=${encodeURIComponent(tokenA)}`,
    withOrigin(VISIONARY_ORIGIN)
  );
  check(
    corsStatusApi.status === 200 &&
      corsStatusApi.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN &&
      corsStatusApi.data?.status === "ready",
    "CORS : API de statut publique autorisée pour Visionary"
  );
  const corsStatusList = await anon.request(
    "GET",
    "/api/public/status",
    withOrigin(VISIONARY_ORIGIN, { "X-API-Key": PUBLIC_STATUS_TEST_KEY })
  );
  check(
    corsStatusList.status === 200 &&
      corsStatusList.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN &&
      Array.isArray(corsStatusList.data?.media) &&
      corsStatusList.data.media.length >= 2,
    "CORS : liste publique de statut autorisée pour Visionary avec la clé API"
  );
  const preflightStatusList = await anon.request(
    "OPTIONS",
    "/api/public/status",
    withOrigin(VISIONARY_ORIGIN, {
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "X-API-Key",
    })
  );
  check(
    preflightStatusList.status === 204 &&
      preflightStatusList.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN &&
      /x-api-key/i.test(String(preflightStatusList.headers.get("access-control-allow-headers") || "")),
    "CORS : préflight OPTIONS de la liste publique accepte X-API-Key sans session (204)"
  );
  const corsPlaylist = await anon.request("GET", playlistUrlA, withOrigin(VISIONARY_ORIGIN));
  check(
    corsPlaylist.status === 200 &&
      corsPlaylist.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN,
    "CORS : playlist publique autorisée pour Visionary"
  );
  const corsKey = await anon.request("GET", keyUrlA, withOrigin(VISIONARY_ORIGIN));
  check(
    corsKey.status === 200 && corsKey.headers.get("access-control-allow-origin") === VISIONARY_ORIGIN,
    "CORS : clé AES publique autorisée pour Visionary"
  );
  const corsLocal = await anon.request("GET", playlistUrlA, withOrigin(CORS_LOCAL_ORIGIN));
  check(
    corsLocal.status === 200 && corsLocal.headers.get("access-control-allow-origin") === CORS_LOCAL_ORIGIN,
    "CORS : origine locale autorisée par défaut"
  );
  const corsUnknown = await anon.request("GET", playlistUrlA, withOrigin(UNKNOWN_ORIGIN));
  check(
    corsUnknown.status === 200 && !corsUnknown.headers.get("access-control-allow-origin"),
    "CORS : origine inconnue refusée (aucun en-tête Access-Control-Allow-Origin)"
  );
  for (const [label, target] of [
    ["page du player", playerPageUrlA],
    ["playlist publique", playlistUrlA],
    ["clé AES publique", keyUrlA],
  ]) {
    const preflight = await anon.request(
      "OPTIONS",
      target,
      withOrigin(VISIONARY_ORIGIN, {
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "range",
      })
    );
    const allowOrigin = preflight.headers.get("access-control-allow-origin") || "";
    check(
      preflight.status === 204 &&
        allowOrigin === VISIONARY_ORIGIN &&
        !allowOrigin.includes("*") &&
        /(^|,\s*)GET(\s*,|$)/.test(preflight.headers.get("access-control-allow-methods") || "") &&
        /range/i.test(preflight.headers.get("access-control-allow-headers") || ""),
      `CORS : préflight OPTIONS ${label} accepté sans session (204)`
    );
  }
  const preflightUnknown = await anon.request(
    "OPTIONS",
    playlistUrlA,
    withOrigin(UNKNOWN_ORIGIN, { "Access-Control-Request-Method": "GET" })
  );
  check(
    preflightUnknown.status === 403 && !preflightUnknown.headers.get("access-control-allow-origin"),
    "CORS : préflight OPTIONS d'une origine inconnue refusé (403, sans en-tête CORS)"
  );
  const corsOtherIp = await anonOtherIp.request("GET", playlistUrlA, withOrigin(VISIONARY_ORIGIN));
  check(
    corsOtherIp.status === 403 && /IP/i.test(String(corsOtherIp.data)),
    "CORS : jeton de lecture toujours lié à l'IP (403 depuis une autre IP malgré l'origine autorisée)"
  );
  const corsOtherIpKey = await anonOtherIp.request("GET", keyUrlA, withOrigin(VISIONARY_ORIGIN));
  check(
    corsOtherIpKey.status === 403,
    "CORS : clé AES toujours liée à l'IP (403 depuis une autre IP)"
  );
  const corsPrivateMedia = await anon.request("GET", "/api/media", withOrigin(VISIONARY_ORIGIN));
  check(
    corsPrivateMedia.status === 401 && !corsPrivateMedia.headers.get("access-control-allow-origin"),
    "CORS : /api/media reste privé (401) et sans en-tête CORS"
  );
  const corsPrivateHls = await anon.request("GET", `/hls/${idA}/master.m3u8`, withOrigin(VISIONARY_ORIGIN));
  check(
    corsPrivateHls.status === 401 && !corsPrivateHls.headers.get("access-control-allow-origin"),
    "CORS : /hls/<id> reste privé (401) et sans en-tête CORS"
  );
  const corsPrivateKey = await anon.request(
    "GET",
    `/key/${idA}?k=${encodeURIComponent(playA1.token)}`,
    withOrigin(VISIONARY_ORIGIN)
  );
  check(
    corsPrivateKey.status === 401 && !corsPrivateKey.headers.get("access-control-allow-origin"),
    "CORS : /key/<id> reste privé (401) et sans en-tête CORS"
  );
  const corsPrivatePreflight = await anon.request(
    "OPTIONS",
    "/api/media",
    withOrigin(VISIONARY_ORIGIN, { "Access-Control-Request-Method": "GET" })
  );
  check(
    corsPrivatePreflight.status === 401 && !corsPrivatePreflight.headers.get("access-control-allow-origin"),
    "CORS : préflight OPTIONS sur /api/media reste refusé (401)"
  );
  const wildcardProbe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import { pathToFileURL } from 'node:url'; const { config } = await import(pathToFileURL(process.cwd() + '/lib/config.js').href); console.log(JSON.stringify(config.corsOrigins));",
    ],
    { cwd: ROOT, env: { ...process.env, CORS_ORIGINS: "*" }, encoding: "utf8" }
  );
  const wildcardOrigins = wildcardProbe.status === 0 ? JSON.parse(wildcardProbe.stdout.trim() || "null") : null;
  check(
    Array.isArray(wildcardOrigins) && wildcardOrigins.length === 0,
    "CORS : joker « * » ignoré dans CORS_ORIGINS (aucune origine autorisée)"
  );

  // Le jeton stable du lien de partage n'est jamais accepté pour la lecture.
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(tokenA)}`)).status,
    403,
    "Playlist publique : jeton stable du lien refusé (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/key?t=${encodeURIComponent(tokenA)}`)).status,
    403,
    "Clé publique : jeton stable du lien refusé (403)"
  );

  // Même jeton depuis une autre IP : refusé sur playlist, clé et segment.
  eq(
    (await anonOtherIp.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}`)).status,
    403,
    "Playlist A depuis une autre IP refusée (403)"
  );
  const otherIpPlaylist = await anonOtherIp.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}`
  );
  check(/IP/i.test(String(otherIpPlaylist.data)), "Refus depuis une autre IP : message clair sur l'adresse IP");
  eq(
    (await anonOtherIp.request("GET", `/api/public/player/${idA}/key?t=${encodeURIComponent(playA1.token)}`)).status,
    403,
    "Clé A depuis une autre IP refusée (403)"
  );
  eq(
    (await anonOtherIp.request("GET", removedSegmentA)).status,
    404,
    "Aucun segment servi par tk-cdn, même depuis une autre IP (404)"
  );

  // Une visite depuis une autre IP crée son propre jeton, lié à cette IP.
  const visitOtherIp = await openPublicPlayer(anonOtherIp, idA, tokenA);
  check(
    visitOtherIp.res.status === 200 && Boolean(visitOtherIp.play?.token) && visitOtherIp.play.token !== playA1?.token,
    "Visite depuis une autre IP : nouveau jeton propre"
  );
  eq(
    (await anonOtherIp.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitOtherIp.play.token)}`)).status,
    200,
    "Jeton créé pour l'autre IP fonctionne depuis cette IP"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitOtherIp.play.token)}`)).status,
    403,
    "Jeton de l'autre IP refusé depuis l'IP A (403)"
  );

  // Média B : fonctionne avec son propre lien et son propre jeton éphémère.
  const visitB1 = await openPublicPlayer(anon, idB, tokenB);
  check(
    visitB1.res.status === 200 && Boolean(visitB1.play?.token) && visitB1.play.token !== tokenB,
    "Player public B : jeton de lecture éphémère créé"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idB}/master.m3u8?t=${encodeURIComponent(visitB1.play.token)}`)).status,
    200,
    "Playlist publique B servie sans session avec son jeton éphémère"
  );
  // Cloisonnement des jetons entre médias.
  eq(
    (await anon.request("GET", `/api/public/player/${idB}/master.m3u8?t=${encodeURIComponent(playA1.token)}`)).status,
    403,
    "Jeton éphémère de A refusé sur la playlist B (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitB1.play.token)}`)).status,
    403,
    "Jeton éphémère de B refusé sur la playlist A (403)"
  );

  // Refus sans jeton, jeton faux, jeton d'un autre média, jeton stable.
  eq((await anon.request("GET", `/api/public/player/${idA}/master.m3u8`)).status, 401, "Playlist publique sans jeton refusée (401)");
  eq((await anon.request("GET", `/api/public/player/${idA}/key`)).status, 401, "Clé publique sans jeton refusée (401)");
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}x`)).status,
    403,
    "Playlist publique avec jeton faux refusée (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/key?t=${encodeURIComponent(playA1.token)}x`)).status,
    403,
    "Clé publique avec jeton faux refusée (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/key?t=${encodeURIComponent(tokenB)}`)).status,
    403,
    "Clé A avec le jeton stable de B refusée (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(tokenA)}x`)).status,
    403,
    "Playlist publique avec jeton stable falsifié refusée (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/seg_00000.ts`)).status,
    404,
    "Route de segment public supprimée même sans jeton (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/seg_00000.ts?t=${encodeURIComponent(visitB1.play.token)}`)).status,
    404,
    "Route de segment public supprimée même avec un jeton valide (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(tokenB)}`)).status,
    403,
    "Playlist A avec le jeton stable de B refusée (403)"
  );
  eq(
    (await openPublicPlayer(anon, idB, tokenA)).res.status,
    403,
    "Page player B avec le jeton stable de A refusée (403)"
  );
  const badSharePage = await anon.request("GET", `/player.html?job=${idA}&t=${encodeURIComponent(tokenA)}x`);
  check(
    badSharePage.status === 403 && /invalide/i.test(String(badSharePage.data)),
    "Page player avec jeton stable faux refusée (403, message clair)"
  );
  eq((await anon.request("GET", `/player.html?job=${idA}`)).status, 401, "Page player privée sans session ni jeton refusée (401)");
  eq(
    (await anon.request("GET", `/player.html?job=00000000-0000-4000-8000-000000000000&t=${encodeURIComponent(tokenA)}`)).status,
    403,
    "Page player média inexistant ou jeton d'un autre média refusée (403)"
  );
  eq((await anon.request("GET", `/api/media?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/media reste privé (401)");
  eq((await anon.request("GET", `/api/contents?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/contents reste privé (401)");
  eq((await anon.request("GET", `/api/jobs/${idA}?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/jobs reste privé (401)");
  eq((await anon.request("GET", `/api/status?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/status reste privé (401)");
  eq((await anon.request("GET", `/api/library?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/library reste privé (401)");
  eq((await anon.request("GET", `/hls/${idA}/master.m3u8`)).status, 401, "Playlist privée /hls sans session refusée (401)");
  eq((await anon.request("GET", `/key/${idA}?k=${encodeURIComponent(playA1.token)}`)).status, 401, "Clé privée /key sans session refusée (401)");
  eq((await anon.request("GET", `/api/config?t=${encodeURIComponent(playA1.token)}`)).status, 401, "Jeton public : /api/config reste privé (401)");

  console.log("2c. Réinitialisation du lien de partage par le propriétaire");
  eq((await anon.request("POST", `/api/media/${idA}/public-link/reset`)).status, 401, "Réinitialisation du lien public sans session refusée (401)");
  eq((await bob1.request("POST", `/api/media/${idA}/public-link/reset`)).status, 404, "Cloisonnement : bob ne peut pas réinitialiser le lien public de l'admin (404)");
  const resetRes = await admin1.request("POST", `/api/media/${idA}/public-link/reset`);
  check(
    resetRes.status === 200 && resetRes.data.ok && /^\/player\.html\?job=/.test(resetRes.data.publicPlayerUrl || ""),
    "Réinitialisation du lien public admin réussie"
  );
  const newTokenA = new URL(resetRes.data.publicPlayerUrl || "http://x/", "http://x").searchParams.get("t") || "";
  check(
    /^[A-Za-z0-9_-]{24,64}$/.test(newTokenA) && newTokenA !== tokenA,
    "Réinitialisation : nouveau jeton stable différent de l'ancien"
  );
  eq(
    (await anon.request("GET", `/player.html?job=${idA}&t=${encodeURIComponent(tokenA)}`)).status,
    403,
    "Ancien lien de partage stable refusé après réinitialisation (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(playA1.token)}`)).status,
    403,
    "Ancien jeton de lecture révoqué après réinitialisation (403)"
  );
  const mediaAfterReset = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);
  check(
    mediaAfterReset?.publicPlayerUrl === `/player.html?job=${idA}&t=${newTokenA}`,
    "Fiche média : nouveau lien public affiché"
  );
  const contentsAfterReset = await admin1.request("GET", "/api/contents");
  eq(
    contentsAfterReset.data.contents.find((content) => content.id === idA)?.publicPlayerUrl,
    `/player.html?job=${idA}&t=${newTokenA}`,
    "Onglet Contenus : nouveau lien public"
  );
  tokenA = newTokenA;
  const visitAfterReset = await openPublicPlayer(anon, idA, tokenA);
  check(
    visitAfterReset.res.status === 200 && Boolean(visitAfterReset.play?.token),
    "Nouveau lien de partage : le player s'ouvre de nouveau"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitAfterReset.play.token)}`)).status,
    200,
    "Nouveau jeton de lecture fonctionnel après réinitialisation"
  );

  console.log("3. Dossiers, sous-dossiers, renommage, déplacement, corbeille");
  let res = await admin1.request("POST", "/api/media/folders", { json: { name: "Placés", parentId: filmFolder.id } });
  eq(res.status, 201, "Création du sous-dossier Film > Placés");
  const placesFolder = res.data.folder;
  res = await admin1.request("POST", "/api/media/folders", { json: { name: "Vacances", parentId: placesFolder.id } });
  eq(res.status, 201, "Création du sous-dossier Film > Placés > Vacances");
  const vacancesFolder = res.data.folder;
  res = await admin1.request("POST", "/api/media/folders", { json: { name: "À revoir", parentId: serieFolder.id } });
  eq(res.status, 201, "Création du sous-dossier Série > À revoir");
  const aRevoirFolder = res.data.folder;
  res = await admin1.request("POST", "/api/media/folders", { json: { name: "Essai suppression" } });
  eq(res.status, 201, "Création d'un dossier temporaire");
  const tempFolder = res.data.folder;
  res = await admin1.request("PATCH", `/api/media/folders/${tempFolder.id}`, { json: { name: "Essai renommé" } });
  check(res.status === 200 && res.data.folder.name === "Essai renommé", "Renommage d'un dossier");
  res = await admin1.request("PATCH", `/api/media/${idB}`, { json: { folderId: tempFolder.id, description: "Brouillon à revoir plus tard." } });
  eq(res.status, 200, "Déplacement de B dans le dossier temporaire et description");
  res = await admin1.request("DELETE", `/api/media/folders/${tempFolder.id}?contents=trash`);
  check(res.status === 200 && res.data.trashedItems === 1, "Suppression du dossier temporaire : contenu déplacé à la corbeille");
  let bobMedia = await bob1.request("GET", "/api/media");
  eq(bobMedia.status, 200, "GET /api/media pour bob");
  eq((bobMedia.data.items || []).filter((item) => item.id === idA || item.id === idB).length, 0, "Cloisonnement : bob ne voit aucun média de l'admin");
  eq((await bob1.request("GET", `/api/media/${idA}/cover`)).status, 404, "Cloisonnement : bob ne peut pas lire la couverture d'un média admin");
  eq((await bob1.request("PATCH", `/api/media/${idA}`, { json: { description: "pirate" } })).status, 404, "Cloisonnement : bob ne peut pas modifier un média admin");
  eq((await bob1.request("DELETE", `/api/media/folders/${filmFolder.id}`)).status, 404, "Cloisonnement : bob ne peut pas supprimer un dossier admin");
  res = await admin1.request("POST", `/api/media/${idB}/restore`);
  eq(res.status, 200, "Restauration de B depuis la corbeille");
  res = await admin1.request("PATCH", `/api/media/${idA}`, {
    json: {
      title: "Les Aventuriers du Test",
      description: "Description complète du média A.\nDeuxième ligne.",
      folderId: placesFolder.id,
    },
  });
  eq(res.status, 200, "Titre, description et déplacement de A dans Film > Placés");
  res = await admin1.request("PATCH", `/api/media/${idB}`, {
    json: { description: "Brouillon à revoir plus tard.", folderId: aRevoirFolder.id },
  });
  eq(res.status, 200, "Déplacement de B dans Série > À revoir");
  res = await admin1.request("POST", "/api/media/folders", { json: { name: "Privé Bob" } });
  eq(res.status, 201, "Création d'un dossier par admin (pour tester le cloisonnement)");
  const adminExtraFolder = res.data.folder;
  res = await bob1.request("POST", "/api/media/folders", { json: { name: "Privé Bob" } });
  eq(res.status, 201, "Création d'un dossier par bob");
  const bobFolder = res.data.folder;
  res = await bob1.request("PATCH", `/api/media/folders/${bobFolder.id}`, { json: { name: "Privé Bob renommé" } });
  check(res.status === 200 && res.data.folder.name === "Privé Bob renommé", "Renommage du dossier de bob");
  res = await admin1.request("PATCH", `/api/media/folders/${filmFolder.id}`, { json: { name: "Film" } });
  eq(res.status, 200, "Renommage Film (nom inchangé) conservé");
  // Le dossier supplémentaire admin est supprimé pour garder un état final propre.
  res = await admin1.request("DELETE", `/api/media/folders/${adminExtraFolder.id}`);
  check(res.status === 200 && res.data.removedFolders === 1, "Suppression d'un dossier vide");
  eq(
    (await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: bobFolder.id } })).status,
    404,
    "Explorateur : déplacement refusé vers le dossier d'un autre utilisateur (404)"
  );
  eq(
    (await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: "00000000-0000-4000-8000-000000000000" } })).status,
    404,
    "Explorateur : déplacement refusé vers un dossier inexistant (404)"
  );
  res = await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: null } });
  const movedRoot = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);
  eq(res.status, 200, "Explorateur : déplacement d'un média vers « Sans dossier »");
  check(
    movedRoot?.folderId === null && Array.isArray(movedRoot?.folderPath) && movedRoot.folderPath.length === 0,
    "Explorateur : média sans dossier listé à la racine (folderId et folderPath vides)"
  );
  res = await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: placesFolder.id } });
  const movedBack = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);
  check(
    res.status === 200 && movedBack?.folderId === placesFolder.id && movedBack?.folderPath?.map((folder) => folder.name).join(" › ") === "Film › Placés",
    "Explorateur : retour du média dans Film › Placés avec son chemin complet"
  );

  console.log("3b. Partage public d'un dossier : lien, lecture, retrait et révocation");
  const recordFolderShareToken = (url) => {
    const token = String(url || "").replace(/^\/partage\//, "");
    if (/^[A-Za-z0-9_-]{24,64}$/.test(token)) folderShareSecrets.push(token);
    return token;
  };
  res = await admin1.request("GET", "/api/media");
  const filmBeforeShare = res.data.folders.find((folder) => folder.id === filmFolder.id);
  check(
    filmBeforeShare?.shared === false && filmBeforeShare?.publicFolderUrl === null,
    "Dossier Film : non partagé au départ"
  );
  eq(
    (await anon.request("POST", `/api/media/folders/${filmFolder.id}/public-share`)).status,
    401,
    "Activation du partage d'un dossier sans session refusée (401)"
  );
  eq(
    (await bob1.request("POST", `/api/media/folders/${filmFolder.id}/public-share`)).status,
    404,
    "Cloisonnement : bob ne peut pas partager un dossier de l'admin (404)"
  );
  eq(
    (await bob1.request("POST", `/api/media/folders/${filmFolder.id}/public-share/reset`)).status,
    404,
    "Cloisonnement : bob ne peut pas réinitialiser le partage d'un dossier admin (404)"
  );
  eq(
    (await bob1.request("DELETE", `/api/media/folders/${filmFolder.id}/public-share`)).status,
    404,
    "Cloisonnement : bob ne peut pas désactiver le partage d'un dossier admin (404)"
  );

  // Un dossier partagé puis supprimé : son ancien lien est refusé.
  res = await admin1.request("POST", "/api/media/folders", { json: { name: "Dossier partagé éphémère" } });
  const tempShareFolder = res.data.folder;
  res = await admin1.request("POST", `/api/media/folders/${tempShareFolder.id}/public-share`);
  const tempShareToken = recordFolderShareToken(res.data?.publicFolderUrl);
  check(
    res.status === 200 && res.data.ok && res.data.shared === true && /^\/partage\/[A-Za-z0-9_-]{24,64}$/.test(res.data.publicFolderUrl || ""),
    "Activation du partage public d'un dossier temporaire"
  );
  res = await anon.request("GET", `/partage/${encodeURIComponent(tempShareToken)}`);
  check(
    res.status === 200 && String(res.data).includes("Dossier partagé éphémère") && /aucune vidéo/i.test(String(res.data)),
    "Page publique d'un dossier vide accessible sans session (200, état vide)"
  );
  res = await admin1.request("DELETE", `/api/media/folders/${tempShareFolder.id}`);
  eq(res.status, 200, "Suppression du dossier partagé temporaire");
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(tempShareToken)}`)).status,
    404,
    "Dossier supprimé : son ancien lien public est refusé (404)"
  );

  // Activation sur le dossier Film qui contient A dans le sous-dossier Placés.
  res = await admin1.request("POST", `/api/media/folders/${filmFolder.id}/public-share`);
  filmShareToken = recordFolderShareToken(res.data?.publicFolderUrl);
  check(
    res.status === 200 && res.data.ok && res.data.shared === true && /^\/partage\/[A-Za-z0-9_-]{24,64}$/.test(res.data.publicFolderUrl || ""),
    "Activation du partage public du dossier Film"
  );
  check(
    filmShareToken !== tokenA && filmShareToken !== tokenB,
    "Jeton du dossier distinct des jetons stables des médias"
  );
  res = await admin1.request("POST", `/api/media/folders/${filmFolder.id}/public-share`);
  eq(
    res.data?.publicFolderUrl,
    `/partage/${filmShareToken}`,
    "Réactiver un dossier déjà partagé conserve le même lien"
  );
  res = await admin1.request("GET", "/api/media");
  const filmSharedState = res.data.folders.find((folder) => folder.id === filmFolder.id);
  check(
    filmSharedState?.shared === true && filmSharedState?.publicFolderUrl === `/partage/${filmShareToken}`,
    "Onglet Médias : dossier Film signalé partagé avec son lien"
  );

  const filmSharePagePath = `/partage/${encodeURIComponent(filmShareToken)}`;

  // Un média non prêt (conversion en échec) rangé dans le dossier partagé ne
  // doit jamais apparaître sur la page publique.
  const notReadyPath = path.join(FULL_DIR, "not-video.bin");
  fs.writeFileSync(notReadyPath, "ceci n'est pas une video");
  const notReadyUpload = await uploadOnly(admin1, server1.base, notReadyPath, "Conversion non prête.mp4", 2);
  const notReadyId = notReadyUpload.id;
  await waitFor(
    async () => {
      const jobRes = await admin1.request("GET", `/api/jobs/${notReadyId}`);
      return jobRes.status === 200 && jobRes.data?.status === "error" ? jobRes.data : null;
    },
    20_000,
    "échec de la conversion de test non prête"
  );
  res = await admin1.request("PATCH", `/api/media/${notReadyId}`, { json: { folderId: placesFolder.id } });
  eq(res.status, 200, "Média non prêt rangé temporairement dans Film > Placés");
  let folderPageNotReady = await anon.request("GET", filmSharePagePath);
  check(
    folderPageNotReady.status === 200 &&
      !String(folderPageNotReady.data).includes("Conversion non prête") &&
      !String(folderPageNotReady.data).includes(notReadyId),
    "Média non prêt (conversion en échec) absent du partage public"
  );
  res = await admin1.request("DELETE", `/api/contents/${notReadyId}`);
  eq(res.status, 200, "Suppression du média non prêt de test");

  let folderPage = await anon.request("GET", filmSharePagePath);
  let folderPageHtml = String(folderPage.data || "");
  check(
    folderPage.status === 200 && folderPageHtml.includes("Les Aventuriers du Test") && folderPageHtml.includes("Dossier partagé"),
    "Page publique du dossier accessible sans session et liste la vidéo prête"
  );
  check(
    String(folderPage.headers.get("cache-control") || "").includes("no-store") &&
      String(folderPage.headers.get("referrer-policy") || "").includes("no-referrer"),
    "Page publique du dossier : sans cache et sans fuite du jeton par Referer"
  );
  check(
    folderPageHtml.includes("Placés") && folderPageHtml.includes(`/partage/${filmShareToken}/video/${idA}`),
    "Page publique du dossier : sous-dossier Placés et lien de lecture de A affichés"
  );
  check(
    !folderPageHtml.includes(tokenA) && !folderPageHtml.includes(tokenB),
    "Page publique du dossier : aucun jeton stable de média exposé"
  );
  check(
    !folderPageHtml.includes("Description complète") &&
      !folderPageHtml.includes("Brouillon série") &&
      !folderPageHtml.includes(idB) &&
      !folderPageHtml.includes("Vacances"),
    "Page publique du dossier : pas de description privée, de média hors dossier ni de sous-dossier vide"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent("x".repeat(32))}`)).status,
    404,
    "Jeton de dossier inconnu refusé (404)"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(filmShareToken + " ")}`)).status,
    404,
    "Jeton de dossier suivi d'un espace refusé (404, pas de trim)"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(filmShareToken + " ")}/video/${idA}`)).status,
    404,
    "Lecture de vidéo avec jeton de dossier suivi d'un espace refusée (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/folder/${encodeURIComponent(filmShareToken + " ")}/cover/${idA}`)).status,
    404,
    "Couverture avec jeton de dossier suivi d'un espace refusée (404)"
  );
  eq(
    (await openPublicPlayer(anon, idA, tokenA + " ")).res.status,
    403,
    "Lien public de média suivi d'un espace refusé (403)"
  );
  check(
    createPublicPlayToken(idA, ADMIN_USER, IP_A, Date.now(), {
      folderId: filmFolder.id,
      folderToken: filmShareToken + " ",
    }) === null,
    "Aucun jeton de lecture sans portée n'est créé si la portée du dossier est invalide"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(filmShareToken)}`)).status,
    403,
    "Jeton du dossier refusé comme jeton de lecture de playlist (403)"
  );
  eq(
    (await anon.request("GET", `/partage/${filmShareToken}/video/${idB}`)).status,
    404,
    "Vidéo hors du dossier partagé refusée (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/folder/${filmShareToken}/cover/${idA}`)).status,
    404,
    "Couverture publique absente avant upload (404)"
  );

  const folderVisit1 = await openPublicFolderVideo(anon, filmShareToken, idA);
  check(
    folderVisit1.res.status === 200 && folderVisit1.html.includes("/js/player.js"),
    "Lecture d'une vidéo du dossier : player public accessible sans session"
  );
  check(
    folderVisit1.play?.job === idA &&
      /^[A-Za-z0-9_-]{24,64}$/.test(folderVisit1.play?.token || "") &&
      folderVisit1.play.token !== tokenA &&
      folderVisit1.play.token !== filmShareToken &&
      folderVisit1.play.ttlSeconds === 14400,
    "Visite depuis le dossier : jeton éphémère lié au média A, distinct du jeton stable et du jeton dossier"
  );
  check(
    folderVisit1.play?.backUrl === `/partage/${filmShareToken}`,
    "Player public du dossier : retour vers la page du dossier"
  );
  check(
    !folderVisit1.html.includes(tokenA) && !folderVisit1.html.includes(tokenB),
    "Player du dossier : aucun jeton stable d'autre média dans la page"
  );
  const folderPlaylist1 = await anon.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`
  );
  const folderPlaylistText = String(folderPlaylist1.data || "");
  check(
    folderPlaylist1.status === 200 &&
      folderPlaylistText.includes(`/api/public/player/${idA}/key?t=${encodeURIComponent(folderVisit1.play.token)}`) &&
      folderPlaylistText.includes("mockcdn.tiktok.test") &&
      !folderPlaylistText.includes(`/api/public/player/${idA}/seg_`),
    "Playlist du dossier : clé avec jeton éphémère et segments directs sur le CDN TikTok"
  );
  check(
    !folderPlaylistText.includes(tokenA) &&
      !folderPlaylistText.includes(tokenB) &&
      !folderPlaylistText.includes(filmShareToken),
    "Playlist du dossier : aucun jeton stable ni jeton du dossier"
  );
  const folderKey1 = await anon.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(folderVisit1.play.token)}`
  );
  check(
    folderKey1.status === 200 && Buffer.isBuffer(folderKey1.data) && folderKey1.data.length === 16,
    "Clé AES publique servie avec le jeton éphémère du dossier"
  );
  const folderDirectSegment = await readDirectSegment(folderPlaylistText);
  check(
    folderDirectSegment.status === 200 &&
      Buffer.isBuffer(folderDirectSegment.payload) &&
      folderDirectSegment.payload.length > 100,
    "Segment du dossier lu directement sur le CDN TikTok (aucun flux via tk-cdn)"
  );
  eq(
    (await anonOtherIp.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier refusé depuis une autre IP (403)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idB}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier A refusé pour le média B (403)"
  );

  // Renommer le dossier conserve le lien et met à jour le nom affiché.
  res = await admin1.request("PATCH", `/api/media/folders/${filmFolder.id}`, { json: { name: "Film de classe" } });
  eq(res.status, 200, "Renommage temporaire du dossier partagé");
  folderPage = await anon.request("GET", filmSharePagePath);
  check(
    folderPage.status === 200 &&
      String(folderPage.data).includes("Film de classe") &&
      String(folderPage.data).includes("Les Aventuriers du Test"),
    "Renommer le dossier conserve le même lien public et actualise le nom"
  );
  res = await admin1.request("PATCH", `/api/media/folders/${filmFolder.id}`, { json: { name: "Film" } });
  eq(res.status, 200, "Nom du dossier Film restauré");

  // Retirer le média du dossier ou le mettre à la corbeille le retire du partage.
  res = await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: null } });
  eq(res.status, 200, "Média A retiré temporairement du dossier partagé");
  folderPage = await anon.request("GET", filmSharePagePath);
  check(
    folderPage.status === 200 &&
      !String(folderPage.data).includes("Les Aventuriers du Test") &&
      !String(folderPage.data).includes(`/partage/${filmShareToken}/video/${idA}`),
    "Média retiré du dossier : disparaît du partage public"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier refusé après retrait du média (403)"
  );
  res = await admin1.request("PATCH", `/api/media/${idA}`, { json: { folderId: placesFolder.id } });
  eq(res.status, 200, "Média A remis dans Film > Placés");
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier reste révoqué après remise du média dans le dossier (403)"
  );
  res = await admin1.request("POST", `/api/media/${idA}/trash`);
  eq(res.status, 200, "Média A mis temporairement à la corbeille");
  folderPage = await anon.request("GET", filmSharePagePath);
  check(
    folderPage.status === 200 && !String(folderPage.data).includes("Les Aventuriers du Test"),
    "Média à la corbeille : disparaît du partage public"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisit1.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier refusé pour un média à la corbeille (403)"
  );
  res = await admin1.request("POST", `/api/media/${idA}/restore`);
  eq(res.status, 200, "Média A restauré depuis la corbeille");
  folderPage = await anon.request("GET", filmSharePagePath);
  check(
    folderPage.status === 200 && String(folderPage.data).includes("Les Aventuriers du Test"),
    "Média restauré : revient dans le partage du dossier"
  );

  // Réinitialisation : l'ancien lien et les lectures ouvertes depuis ce partage sont refusés.
  const folderVisitBeforeReset = await openPublicFolderVideo(anon, filmShareToken, idA);
  check(
    folderVisitBeforeReset.res.status === 200 && Boolean(folderVisitBeforeReset.play?.token),
    "Nouvelle visite du dossier avant réinitialisation"
  );
  const oldFilmShareToken = filmShareToken;
  res = await admin1.request("POST", `/api/media/folders/${filmFolder.id}/public-share/reset`);
  filmShareToken = recordFolderShareToken(res.data?.publicFolderUrl);
  check(
    res.status === 200 && res.data.ok && res.data.shared === true && filmShareToken !== oldFilmShareToken,
    "Réinitialisation du lien public du dossier : nouveau jeton"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(oldFilmShareToken)}`)).status,
    404,
    "Ancien lien du dossier refusé après réinitialisation (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisitBeforeReset.play.token)}`)).status,
    403,
    "Lecture ouverte depuis l'ancien partage refusée après réinitialisation (403)"
  );
  folderPage = await anon.request("GET", `/partage/${encodeURIComponent(filmShareToken)}`);
  check(
    folderPage.status === 200 && String(folderPage.data).includes("Les Aventuriers du Test"),
    "Nouveau lien du dossier fonctionnel après réinitialisation"
  );
  const folderVisitAfterReset = await openPublicFolderVideo(anon, filmShareToken, idA);
  check(
    folderVisitAfterReset.res.status === 200 &&
      Boolean(folderVisitAfterReset.play?.token) &&
      folderVisitAfterReset.play.token !== folderVisitBeforeReset.play?.token,
    "Nouvelle visite après réinitialisation : nouveau jeton éphémère"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisitAfterReset.play.token)}`)).status,
    200,
    "Nouveau jeton de lecture du dossier fonctionnel après réinitialisation"
  );

  // Désactivation : plus de lien public ; réactivation : nouveau jeton.
  const folderVisitBeforeDisable = await openPublicFolderVideo(anon, filmShareToken, idA);
  const disabledFilmShareToken = filmShareToken;
  res = await admin1.request("DELETE", `/api/media/folders/${filmFolder.id}/public-share`);
  check(
    res.status === 200 && res.data.ok && res.data.shared === false && res.data.publicFolderUrl === null,
    "Désactivation du partage public du dossier"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(disabledFilmShareToken)}`)).status,
    404,
    "Lien du dossier désactivé refusé (404)"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(disabledFilmShareToken)}/video/${idA}`)).status,
    404,
    "Lecture du dossier désactivé refusée (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderVisitBeforeDisable.play.token)}`)).status,
    403,
    "Jeton de lecture du dossier refusé après désactivation (403)"
  );
  res = await admin1.request("GET", "/api/media");
  const filmDisabledState = res.data.folders.find((folder) => folder.id === filmFolder.id);
  check(
    filmDisabledState?.shared === false && filmDisabledState?.publicFolderUrl === null,
    "Onglet Médias : dossier plus signalé partagé après désactivation"
  );
  res = await admin1.request("POST", `/api/media/folders/${filmFolder.id}/public-share`);
  filmShareToken = recordFolderShareToken(res.data?.publicFolderUrl);
  check(
    res.status === 200 && res.data.ok && filmShareToken !== disabledFilmShareToken,
    "Réactivation du partage du dossier : nouveau lien"
  );
  eq(
    (await anon.request("GET", `/partage/${encodeURIComponent(disabledFilmShareToken)}`)).status,
    404,
    "Ancien lien désactivé toujours refusé après réactivation (404)"
  );
  folderPage = await anon.request("GET", `/partage/${encodeURIComponent(filmShareToken)}`);
  check(
    folderPage.status === 200 && String(folderPage.data).includes("Les Aventuriers du Test"),
    "Partage réactivé : page publique fonctionnelle"
  );
  const folderVisitBeforeBackup = await openPublicFolderVideo(anon, filmShareToken, idA);
  folderPlayBeforeBackup = folderVisitBeforeBackup.play?.token || "";
  check(
    folderVisitBeforeBackup.res.status === 200 && Boolean(folderPlayBeforeBackup),
    "Jeton de lecture du dossier créé avant sauvegarde Dropbox"
  );
  const logsShare = server1.logs.join("");
  check(
    !folderShareSecrets.some((token) => logsShare.includes(token)),
    "Aucun jeton de partage de dossier en clair dans les journaux du serveur"
  );

  console.log("4. Couverture : upload, changement, extraction TikTok et erreurs");
  res = await uploadCover(admin1, idA, cover1, "cover1.png");
  check(res.status === 200 && res.data.ok, "Upload de la couverture A accepté");
  let coverRes = await admin1.request("GET", `/api/media/${idA}/cover`);
  check(coverRes.status === 200 && coverRes.headers.get("content-type")?.startsWith("image/png") && coverRes.data.length > 100, "GET couverture A : PNG servi depuis TikTok");
  let state = await mockState();
  const coverImagesA1 = state.images.filter((image) => image.name.startsWith(`${idA}-cover-`));
  eq(coverImagesA1.length, 1, "Couverture A envoyée dans la bibliothèque Images TikTok");
  check(!fs.existsSync(path.join(DIR1, "outputs", idA, "cover.jpg")), "Aucun fichier cover.jpg local pour A (TikTok est la source)");
  res = await admin1.request("PATCH", `/api/media/${idA}`, { json: { title: "Les Aventuriers du Test" } });
  const mediaBeforeFail = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);

  res = await uploadCover(admin1, idA, cover2, "cover2.png");
  check(res.status === 200 && res.data.ok, "Changement de couverture A accepté");
  state = await mockState();
  const coverImagesA2 = state.images.filter((image) => image.name.startsWith(`${idA}-cover-`));
  eq(coverImagesA2.length, 1, "Ancienne couverture supprimée de TikTok après changement");
  check(coverImagesA2[0].name !== coverImagesA1[0].name, "Nouvelle image de couverture distincte sur TikTok");
  coverRes = await admin1.request("GET", `/api/media/${idA}/cover`);
  const coverABytesAfterChange = coverRes.data;
  check(coverRes.status === 200 && coverABytesAfterChange.length > 100, "Nouvelle couverture A servie depuis TikTok");

  res = await admin1.request("POST", `/api/media/${idA}/cover/from-video`, { json: { segmentIndex: 0 } });
  if (!(res.status === 200 && res.data.ok)) {
    console.log("  from-tiktok:", res.status, JSON.stringify(res.data));
  }
  check(res.status === 200 && res.data.ok, "Couverture extraite d'une image TikTok (premier segment) et enregistrée sur TikTok");
  state = await mockState();
  eq(state.images.filter((image) => image.name.startsWith(`${idA}-cover-`)).length, 1, "Une seule image de couverture A après extraction TikTok");
  coverRes = await admin1.request("GET", `/api/media/${idA}/cover`);
  const coverABytesFinal = coverRes.data;
  check(coverRes.status === 200 && coverABytesFinal.length > 100, "Couverture extraite servie depuis TikTok");
  const mediaAfterCover = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);
  check(mediaAfterCover.coverUrl && mediaAfterCover.coverUrl !== mediaBeforeFail.coverUrl, "Version de couverture mise à jour dans la fiche");
  const publicCoverRes = await anon.request(
    "GET",
    `/api/public/folder/${encodeURIComponent(filmShareToken)}/cover/${idA}`
  );
  check(
    publicCoverRes.status === 200 &&
      String(publicCoverRes.headers.get("content-type") || "").startsWith("image/") &&
      Buffer.isBuffer(publicCoverRes.data) &&
      Buffer.compare(publicCoverRes.data, coverABytesFinal) === 0 &&
      String(publicCoverRes.headers.get("cache-control") || "").includes("no-store"),
    "Couverture d'une vidéo du dossier partagé servie sans session avec le jeton du dossier"
  );
  eq(
    (await anon.request("GET", `/api/public/folder/${encodeURIComponent(filmShareToken)}/cover/${idB}`)).status,
    404,
    "Couverture publique : média hors dossier refusé (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/folder/${encodeURIComponent("x".repeat(32))}/cover/${idA}`)).status,
    404,
    "Couverture publique : jeton de dossier invalide refusé (404)"
  );
  const folderPageWithCover = await anon.request("GET", `/partage/${encodeURIComponent(filmShareToken)}`);
  check(
    folderPageWithCover.status === 200 &&
      String(folderPageWithCover.data).includes(`/api/public/folder/${filmShareToken}/cover/${idA}`),
    "Page publique du dossier : couverture affichée via la route publique protégée"
  );

  await mockConfig({ tiktokUploadFail: true });
  res = await uploadCover(admin1, idA, cover1, "cover1.png");
  check(res.status >= 500 && /couverture/i.test(res.data?.error || "") && !/TikTok|Hugging|Dropbox|PNG|ad-site/i.test(res.data?.error || ""), "Échec upload de la couverture : erreur générique sans nom de service");
  const coverAfterFail = await admin1.request("GET", `/api/media/${idA}/cover`);
  check(coverAfterFail.status === 200 && Buffer.compare(coverAfterFail.data, coverABytesFinal) === 0, "Échec upload TikTok : l'ancienne couverture reste intacte");
  const mediaAfterFail = (await admin1.request("GET", "/api/media")).data.items.find((item) => item.id === idA);
  check(mediaAfterFail.coverUrl === mediaAfterCover.coverUrl && mediaAfterFail.name === "Les Aventuriers du Test", "Échec upload TikTok : fiche média non cassée");
  await mockConfig({ tiktokUploadFail: false });

  res = await uploadCover(admin1, idA, Buffer.from("pas une image"), "bad.png", "image/png");
  check(res.status === 400 && /Format d'image|Image vide|illisible/i.test(res.data?.error || ""), "Fichier non image refusé avec message clair");

  await mockConfig({ cdnFail: true });
  const brokenCover = await admin1.request("GET", `/api/media/${idA}/cover`);
  check(brokenCover.status >= 500 && /TikTok|couverture/i.test(String(brokenCover.data)), "TikTok CDN en échec : GET couverture renvoie une erreur claire");
  const mediaDuringCdnFail = await admin1.request("GET", "/api/media");
  check(mediaDuringCdnFail.status === 200 && mediaDuringCdnFail.data.items.some((item) => item.id === idA), "TikTok CDN en échec : la fiche et la liste restent disponibles");
  await mockConfig({ cdnFail: false });

  res = await uploadCover(admin1, idB, cover1, "cover-b.png");
  check(res.status === 200 && res.data.ok, "Couverture de B envoyée sur TikTok");
  const visitBTrash = await openPublicPlayer(anon, idB, tokenB);
  check(visitBTrash.res.status === 200 && Boolean(visitBTrash.play?.token), "Player public B ouvert avant mise à la corbeille");
  res = await admin1.request("POST", `/api/media/${idB}/trash`);
  eq(res.status, 200, "B placée dans la corbeille");
  eq(
    (await anon.request("GET", `/api/public/player/${idB}/master.m3u8?t=${encodeURIComponent(visitBTrash.play.token)}`)).status,
    404,
    "Média B à la corbeille : playlist publique refusée (404)"
  );
  eq(
    (await anon.request("GET", `/api/public/player/${idB}/key?t=${encodeURIComponent(visitBTrash.play.token)}`)).status,
    404,
    "Média B à la corbeille : clé publique refusée (404)"
  );
  eq(
    (await anon.request("GET", `/player.html?job=${idB}&t=${encodeURIComponent(tokenB)}`)).status,
    404,
    "Média B à la corbeille : lien public refusé (404)"
  );
  const visitAStill = await openPublicPlayer(anon, idA, tokenA);
  eq(
    (await anon.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitAStill.play.token)}`)).status,
    200,
    "Média A hors corbeille : lecture publique toujours disponible"
  );
  const coverB = await admin1.request("GET", `/api/media/${idB}/cover`);
  check(coverB.status === 200 && coverB.data.length > 100, "Couverture de B toujours accessible dans la corbeille");
  const coverBBytes = coverB.data;

  console.log("5. Sauvegarde Dropbox (archive par contenu + état complet)");
  res = await admin1.request("POST", `/api/contents/${idA}/backup`);
  check(res.status === 200 && res.data.backup?.status === "sent", "Envoi de l'archive A sur Dropbox");
  res = await admin1.request("POST", `/api/contents/${idB}/backup`);
  check(res.status === 200 && res.data.backup?.status === "sent", "Envoi de l'archive B sur Dropbox");
  res = await admin1.request("POST", "/api/backup/save");
  check(res.status === 200 && res.data.state?.status === "sent", "Sauvegarde manuelle de l'état complet sur Dropbox");
  state = await mockState();
  const remotePaths = state.files.map((file) => file.path);
  check(remotePaths.includes(`/tk-cdn/${idA}.zip`), "Archive ZIP A présente sur Dropbox");
  check(remotePaths.includes(`/tk-cdn/${idB}.zip`), "Archive ZIP B présente sur Dropbox");
  check(remotePaths.includes("/tk-cdn/tkcdn-state.zip"), "Sauvegarde d'état tkcdn-state.zip présente sur Dropbox");

  const stateZip = await mockDownload("/tk-cdn/tkcdn-state.zip");
  const zipEntries = readZip(stateZip, { maxEntries: 200, maxBytes: 50 * 1024 * 1024 });
  const zipMap = new Map(zipEntries.map((entry) => [entry.name, entry.data]));
  check(zipMap.has("manifest.json") && zipMap.has("users.json") && zipMap.has("media.json"), "ZIP d'état contient manifest.json, users.json et media.json");
  check(zipMap.has(`jobs/${idA}.json`) && zipMap.has(`jobs/${idB}.json`), "ZIP d'état contient les données de job des deux contenus");
  const isImageBytes = (bytes) =>
    bytes &&
    ((bytes[0] === 0x89 && bytes[1] === 0x50) || (bytes[0] === 0xff && bytes[1] === 0xd8));
  check(
    zipMap.has(`covers/${idA}.bin`) &&
      zipMap.has(`covers/${idB}.bin`) &&
      isImageBytes(zipMap.get(`covers/${idA}.bin`)) &&
      isImageBytes(zipMap.get(`covers/${idB}.bin`)),
    "ZIP d'état contient les couvertures A et B (vraies images)"
  );
  const stateUsers = JSON.parse(zipMap.get("users.json").toString("utf8"));
  check(stateUsers.users.some((u) => u.username === ADMIN_USER && u.role === "admin" && /^scrypt\$/.test(u.passwordHash)), "users.json sauvegardé avec admin, rôle et hash scrypt");
  check(stateUsers.users.some((u) => u.username === BOB_USER && u.role === "user" && /^scrypt\$/.test(u.passwordHash)), "users.json sauvegardé avec bob, rôle et hash scrypt");
  const stateMedia = JSON.parse(zipMap.get("media.json").toString("utf8"));
  const coverARaw = stateMedia.users[ADMIN_USER].items[idA].cover;
  const coverBRaw = stateMedia.users[ADMIN_USER].items[idB].cover;
  check(typeof coverARaw?.webUri === "string" && coverARaw.webUri.length > 0, "Média A sauvegardé avec référence TikTok (web_uri)");
  check(typeof coverBRaw?.webUri === "string" && coverBRaw.webUri.length > 0, "Média B sauvegardée avec référence TikTok (web_uri)");
  eq(
    stateMedia.users[ADMIN_USER].items[idA]?.publicToken,
    tokenA,
    "Jeton public A inclus dans la sauvegarde d'état Dropbox"
  );
  eq(
    stateMedia.users[ADMIN_USER].items[idB]?.publicToken,
    tokenB,
    "Jeton public B inclus dans la sauvegarde d'état Dropbox"
  );
  check(
    !zipMap.get("media.json").toString("utf8").includes(visitAfterReset.play.token),
    "Jetons de lecture éphémères absents de la sauvegarde Dropbox"
  );
  const stateJobs = JSON.parse(zipMap.get(`jobs/${idA}.json`).toString("utf8"));
  check(stateJobs.dropbox?.status === "sent", "Données de job A sauvegardées avec état « déjà envoyé »");
  check(Boolean(stateUsers.users.find((u) => u.username === BOB_USER)?.passwordHash), "Hash de bob présent dans la sauvegarde");

  await mockConfig({ dropboxFail: true });
  res = await admin1.request("POST", "/api/backup/save");
  check(res.status >= 500 && /sauvegarde/i.test(res.data?.error || "") && !/Dropbox|TikTok/i.test(res.data?.error || ""), "Échec de la sauvegarde en ligne : erreur générique sans nom de service");
  await mockConfig({ dropboxFail: false });
  res = await admin1.request("POST", "/api/backup/save");
  eq(res.status, 200, "Sauvegarde d'état relancée après panne Dropbox simulée");

  // Empreinte de l'état serveur 1 avant la panne simulée.
  const usersRun1 = JSON.parse(fs.readFileSync(path.join(DIR1, "users.json"), "utf8"));
  const mediaRaw1 = JSON.parse(fs.readFileSync(path.join(DIR1, "data", "media.json"), "utf8"));
  const mediaSnap1 = mediaSnapshot((await admin1.request("GET", "/api/media")).data);
  const contentsSnap1 = contentsSnapshot((await admin1.request("GET", "/api/contents")).data);
  const bobSnap1 = mediaSnapshot((await bob1.request("GET", "/api/media")).data);
  const coverAValidated = coverABytesFinal;
  const restoreBeforeStop = await admin1.request("GET", "/api/contents");
  check(restoreBeforeStop.data.contents.filter((c) => c.id === idA || c.id === idB).every((c) => c.backup?.status === "sent" && c.backup?.outdated === false), "Contenus A et B marqués « envoyé » et à jour avant restauration");

  console.log("6. Serveur vierge 2 : restauration complète depuis Dropbox");
  await stopServer(server1);
  server1 = null;
  server2 = await startServer(DIR2, 3312);
  createUserInDir(DIR2, BOB_USER, BOB_PASS);
  const admin2 = makeClient(server2.base);
  const bob2 = makeClient(server2.base);
  login = await admin2.login(ADMIN_USER, ADMIN_PASS);
  eq(login.status, 200, "Connexion admin sur le serveur vierge 2");
  login = await bob2.login(BOB_USER, BOB_PASS);
  eq(login.status, 200, "Connexion de bob sur le serveur vierge 2 avant restauration");
  const bobFresh = await bob2.request("GET", "/api/media");
  eq((bobFresh.data.items || []).length, 0, "Serveur vierge : aucun média avant restauration");
  // Laisse passer le rattrapage automatique du planificateur (10 s) : sur un
  // serveur vierge il ne doit pas écraser la sauvegarde d'état distante.
  const stateBeforeIdle = await mockDownload("/tk-cdn/tkcdn-state.zip");
  await sleep(11_500);
  const stateAfterIdle = await mockDownload("/tk-cdn/tkcdn-state.zip");
  check(
    Buffer.compare(stateBeforeIdle, stateAfterIdle) === 0,
    "Serveur vierge : le planificateur au démarrage ne remplace pas la sauvegarde d'état distante"
  );

  // Un utilisateur ne peut pas s'approprier l'archive d'un autre compte.
  const archiveA = await mockDownload(`/tk-cdn/${idA}.zip`);
  const archiveAMap = new Map(
    readZip(archiveA, { maxEntries: 200, maxBytes: 50 * 1024 * 1024 }).map((entry) => [entry.name, entry.data])
  );
  eq(
    archiveAMap.get(`${idA}/public-token`)?.toString("utf8"),
    tokenA,
    "Archive A : le jeton public stable voyage avec le contenu"
  );
  const archiveB = await mockDownload(`/tk-cdn/${idB}.zip`);
  const archiveBMap = new Map(
    readZip(archiveB, { maxEntries: 200, maxBytes: 50 * 1024 * 1024 }).map((entry) => [entry.name, entry.data])
  );
  eq(
    archiveBMap.get(`${idB}/public-token`)?.toString("utf8"),
    tokenB,
    "Archive B : le jeton public stable voyage avec le contenu"
  );
  const importForm = new FormData();
  importForm.append("archive", new Blob([archiveA], { type: "application/zip" }), "archive-a.zip");
  res = await bob2.request("POST", "/api/contents/import", { form: importForm });
  eq(res.status, 403, "Import de l'archive de l'admin par bob refusé (403)");
  check(/autre compte/i.test(res.data?.error || ""), "Import inter-comptes : message clair");
  check(
    !fs.existsSync(path.join(DIR2, "outputs", idA)) && !fs.existsSync(path.join(DIR2, "outputs", idB)),
    "Aucun contenu importé sur le disque par l'import refusé"
  );
  res = await bob2.request("POST", "/api/contents/backup/restore");
  eq(res.status, 403, "Restauration Dropbox refusée pour un non-admin (403)");
  res = await bob2.request("POST", "/api/backup/save");
  eq(res.status, 403, "Sauvegarde d'état refusée pour un non-admin (403)");

  res = await admin2.request("POST", "/api/contents/backup/restore");
  check(res.status === 200 && res.data.ok, "Restauration admin depuis Dropbox réussie");
  const restored = res.data;
  eq((restored.recovered || []).length, 2, "Deux contenus récupérés depuis Dropbox");
  eq((restored.failed || []).length, 0, "Aucun échec de récupération");
  check(restored.stateRestored && restored.stateRestored.users === 2, "État restauré : 2 comptes");
  check(restored.stateRestored?.folders === 8, `État restauré : 8 dossiers (5 admin + 3 bob, reçu ${restored.stateRestored?.folders})`);
  check(restored.stateRestored?.items === 2, "État restauré : 2 médias");
  check(restored.stateRestored?.trashed === 1, "État restauré : 1 média à la corbeille");
  check(restored.stateRestored?.covers === 2, "État restauré : 2 couvertures retrouvées sur TikTok");
  eq(restored.stateRestored?.coversMissing?.length || 0, 0, "Aucune couverture signalée manquante");
  check(!(restored.warnings || []).some((w) => /couverture/i.test(w) && /introuvable/i.test(w)), "Aucun avertissement de couverture manquante lors d'une restauration normale");

  const usersRun2 = JSON.parse(fs.readFileSync(path.join(DIR2, "users.json"), "utf8"));
  check(canon(usersRun1) === canon(usersRun2), "Comptes restaurés à l'identique (identifiants, hashs, rôles, dates)");
  const mediaRaw2 = JSON.parse(fs.readFileSync(path.join(DIR2, "data", "media.json"), "utf8"));
  check(canon(mediaRaw1) === canon(mediaRaw2), "media.json restauré à l'identique (dossiers, affectations, titres, descriptions, corbeille, couvertures)");

  const admin2After = makeClient(server2.base);
  eq((await admin2After.login(BOB_USER, BOB_PASS)).status, 200, "bob se connecte avec son ancien mot de passe après restauration");
  const admin2Media = (await admin2.request("GET", "/api/media")).data;
  const mediaSnap2 = mediaSnapshot(admin2Media);
  check(canon(mediaSnap1) === canon(mediaSnap2), "API Médias identique avant/après restauration (dossiers, chemins, métadonnées, corbeille, couvertures)");
  if (canon(mediaSnap1) !== canon(mediaSnap2)) {
    console.log("  snap1:", JSON.stringify(mediaSnap1));
    console.log("  snap2:", JSON.stringify(mediaSnap2));
  }
  const contents2 = (await admin2.request("GET", "/api/contents")).data;
  const contentsSnap2 = contentsSnapshot(contents2);
  check(canon(contentsSnap1) === canon(contentsSnap2), "Contenus et états « déjà envoyé » identiques avant/après restauration");
  if (canon(contentsSnap1) !== canon(contentsSnap2)) {
    console.log("  contents1:", JSON.stringify(contentsSnap1));
    console.log("  contents2:", JSON.stringify(contentsSnap2));
  }
  const itemA2 = admin2Media.items.find((item) => item.id === idA);
  const itemB2 = admin2Media.items.find((item) => item.id === idB);
  check(itemA2?.name === "Les Aventuriers du Test" && itemA2?.description?.startsWith("Description complète") && itemA2?.folderPath?.map((f) => f.name).join("›") === "Film›Placés", "Média A restauré au bon endroit avec titre et description");
  check(
    Boolean(itemB2?.trashedAt) && itemB2?.folderPath?.some((folder) => folder.name === "À revoir"),
    "Média B restaurée dans la corbeille avec son dossier d'origine"
  );
  eq(itemA2?.publicPlayerUrl, `/player.html?job=${idA}&t=${tokenA}`, "Lien public A identique après restauration Dropbox");
  eq(itemB2?.publicPlayerUrl, `/player.html?job=${idB}&t=${tokenB}`, "Lien public B identique après restauration Dropbox");
  eq(
    fs.readFileSync(path.join(DIR2, "outputs", idA, "public-token"), "utf8").trim(),
    tokenA,
    "Restauration : copie du jeton public A rangée avec le contenu"
  );
  eq(
    fs.readFileSync(path.join(DIR2, "outputs", idB, "public-token"), "utf8").trim(),
    tokenB,
    "Restauration : copie du jeton public B rangée avec le contenu"
  );
  const anon2 = makeClient(server2.base, IP_A);
  eq(
    (await anon2.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visitAfterReset.play.token)}`)).status,
    403,
    "Après restauration : ancien jeton de lecture (serveur précédent) refusé (403)"
  );
  const restoredVisitA = await openPublicPlayer(anon2, idA, tokenA);
  check(
    restoredVisitA.res.status === 200 && Boolean(restoredVisitA.play?.token),
    "Après restauration : le player public s'ouvre avec le même lien stable"
  );
  check(
    restoredVisitA.play?.token !== tokenA && restoredVisitA.play?.ttlSeconds === 14400,
    "Après restauration : nouveau jeton de lecture éphémère (4 h), différent du jeton stable"
  );
  const restoredPublicPlaylist = await anon2.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(restoredVisitA.play.token)}`
  );
  check(
    restoredPublicPlaylist.status === 200 &&
      String(restoredPublicPlaylist.data).includes(
        `/api/public/player/${idA}/key?t=${encodeURIComponent(restoredVisitA.play.token)}`
      ) &&
      String(restoredPublicPlaylist.data).includes("mockcdn.tiktok.test") &&
      !String(restoredPublicPlaylist.data).includes(`/api/public/player/${idA}/seg_`),
    "Après restauration : playlist publique A pointe vers le CDN TikTok (clé avec jeton éphémère)"
  );
  const anon2Other = makeClient(server2.base, IP_B);
  eq(
    (await anon2Other.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(restoredVisitA.play.token)}`)).status,
    403,
    "Après restauration : jeton de lecture refusé depuis une autre IP (403)"
  );
  const restoredPublicKey = await anon2.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(restoredVisitA.play.token)}`
  );
  check(
    restoredPublicKey.status === 200 && Buffer.isBuffer(restoredPublicKey.data) && restoredPublicKey.data.length === 16,
    "Après restauration : clé publique A fonctionne sans session"
  );
  const restoredDirectSegment = await readDirectSegment(String(restoredPublicPlaylist.data));
  check(
    restoredDirectSegment.status === 200 &&
      Buffer.isBuffer(restoredDirectSegment.payload) &&
      restoredDirectSegment.payload.length > 100,
    "Après restauration : segment public A lu directement sur le CDN TikTok"
  );

  // Le partage public du dossier survit à la sauvegarde/restauration Dropbox.
  const admin2Folders = (await admin2.request("GET", "/api/media")).data.folders;
  const filmRestoredFolder = admin2Folders.find((folder) => folder.id === filmFolder.id);
  check(
    filmRestoredFolder?.shared === true && filmRestoredFolder?.publicFolderUrl === `/partage/${filmShareToken}`,
    "Après restauration : dossier Film toujours signalé partagé avec le même lien"
  );
  const restoredFolderPage = await anon2.request("GET", `/partage/${encodeURIComponent(filmShareToken)}`);
  check(
    restoredFolderPage.status === 200 &&
      String(restoredFolderPage.data).includes("Les Aventuriers du Test") &&
      String(restoredFolderPage.data).includes("Placés") &&
      !String(restoredFolderPage.data).includes(tokenA) &&
      !String(restoredFolderPage.data).includes(tokenB),
    "Après restauration : page publique du dossier accessible sans session et sans jetons stables"
  );
  eq(
    (await anon2.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(folderPlayBeforeBackup)}`)).status,
    403,
    "Après restauration : ancien jeton de lecture du dossier refusé (403)"
  );
  const restoredFolderVisit = await openPublicFolderVideo(anon2, filmShareToken, idA);
  check(
    restoredFolderVisit.res.status === 200 &&
      restoredFolderVisit.play?.job === idA &&
      Boolean(restoredFolderVisit.play?.token) &&
      restoredFolderVisit.play.token !== tokenA &&
      restoredFolderVisit.play.token !== folderPlayBeforeBackup &&
      restoredFolderVisit.play.ttlSeconds === 14400 &&
      restoredFolderVisit.play.backUrl === `/partage/${filmShareToken}`,
    "Après restauration : nouvelle visite du dossier crée un jeton éphémère lié au média A et à l'IP"
  );
  const restoredFolderPlaylist = await anon2.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(restoredFolderVisit.play.token)}`
  );
  const restoredFolderPlaylistText = String(restoredFolderPlaylist.data || "");
  check(
    restoredFolderPlaylist.status === 200 &&
      restoredFolderPlaylistText.includes("mockcdn.tiktok.test") &&
      restoredFolderPlaylistText.includes(`/api/public/player/${idA}/key?t=${encodeURIComponent(restoredFolderVisit.play.token)}`) &&
      !restoredFolderPlaylistText.includes(tokenA) &&
      !restoredFolderPlaylistText.includes(tokenB) &&
      !restoredFolderPlaylistText.includes(filmShareToken),
    "Après restauration : playlist du dossier pointe vers le CDN TikTok, sans jeton stable ni jeton dossier"
  );
  const restoredFolderKey = await anon2.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(restoredFolderVisit.play.token)}`
  );
  check(
    restoredFolderKey.status === 200 && Buffer.isBuffer(restoredFolderKey.data) && restoredFolderKey.data.length === 16,
    "Après restauration : clé AES publique servie avec le jeton éphémère du dossier"
  );
  const restoredFolderSegment = await readDirectSegment(restoredFolderPlaylistText);
  check(
    restoredFolderSegment.status === 200 &&
      Buffer.isBuffer(restoredFolderSegment.payload) &&
      restoredFolderSegment.payload.length > 100,
    "Après restauration : segment du dossier lu directement sur le CDN TikTok"
  );
  eq(
    (await anon2Other.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(restoredFolderVisit.play.token)}`)).status,
    403,
    "Après restauration : jeton de lecture du dossier refusé depuis une autre IP (403)"
  );
  eq(
    (await anon2.request("GET", `/api/public/folder/${encodeURIComponent(filmShareToken)}/cover/${idA}`)).status,
    200,
    "Après restauration : couverture publique du dossier servie sans session"
  );
  // Archive falsifiée : un utilisateur ne doit pas pouvoir rattacher son
  // contenu à l'image TikTok d'un contenu d'un autre compte, puis la supprimer.
  const admin2Library = await admin2.request("GET", "/api/library");
  const victimImage = (admin2Library.data?.images || []).find(
    (image) => String(image.name || "").startsWith(`${idA}-seg_`)
  );
  check(Boolean(victimImage?.fileId && victimImage?.webUri), "Bibliothèque : image du contenu A disponible pour le test d'archive falsifiée");
  const evilId = crypto.randomUUID();
  const evilToken = crypto.randomBytes(16).toString("base64url");
  const evilJob = {
    id: evilId,
    name: "Archive falsifiée",
    owner: BOB_USER,
    token: evilToken,
    segments: [
      {
        segment: "seg_00000.ts",
        name: victimImage.name,
        webUri: victimImage.webUri,
        fileId: victimImage.fileId,
      },
    ],
  };
  const evilZip = createZip([
    {
      name: "manifest.json",
      data: JSON.stringify({ format: "tkcdn-backup", version: 1, contents: [{ id: evilId }] }),
    },
    { name: `${evilId}/job.json`, data: JSON.stringify(evilJob) },
    {
      name: `${evilId}/master.m3u8`,
      data: `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/key/${evilId}?k=${evilToken}"\n#EXTINF:2.000000,\nseg_00000.ts\n#EXT-X-ENDLIST\n`,
    },
    { name: `${evilId}/enc.key`, data: Buffer.alloc(16, 0x42) },
  ]);
  const evilForm = new FormData();
  evilForm.append("archive", new Blob([evilZip], { type: "application/zip" }), "archive-falsifiee.zip");
  const evilImport = await bob2.request("POST", "/api/contents/import", { form: evilForm });
  check(
    evilImport.status === 409 || evilImport.status === 400 || evilImport.status === 200,
    "Archive falsifiée importée par bob : traitée sans erreur interne"
  );
  if (evilImport.status === 200) {
    const evilDelete = await bob2.request("DELETE", `/api/contents/${evilId}`);
    check(
      evilDelete.status === 200 && Number(evilDelete.data?.deletedImages || 0) === 0,
      "Suppression de l'archive falsifiée : aucune image d'un autre contenu n'est supprimée"
    );
  } else {
    check(
      evilImport.status === 409 && /Aucune image de ce contenu/i.test(evilImport.data?.error || ""),
      "Import d'archive falsifiée refusé : image d'un autre contenu jamais rattachée"
    );
  }
  const libraryAfterEvil = await admin2.request("GET", "/api/library");
  check(
    (libraryAfterEvil.data?.images || []).some(
      (image) => String(image.fileId) === String(victimImage.fileId) && image.name === victimImage.name
    ),
    "L'image TikTok du contenu A est toujours présente après la tentative d'archive falsifiée"
  );

  const logsShare2 = server2.logs.join("");
  check(
    !folderShareSecrets.some((token) => logsShare2.includes(token)),
    "Aucun jeton de partage de dossier en clair dans les journaux du serveur restauré"
  );

  eq(
    (await anon2.request("GET", `/player.html?job=${idB}&t=${encodeURIComponent(tokenB)}`)).status,
    404,
    "Après restauration : média B à la corbeille, lien public refusé (404)"
  );

  const bob2Media = (await bob2.request("GET", "/api/media")).data;
  const bobSnap2 = mediaSnapshot(bob2Media);
  check(canon(bobSnap1) === canon(bobSnap2), "Espace de bob restauré à l'identique (dossiers)");
  check(
    (bob2Media.items || []).length === 0 && (bob2Media.folders || []).length === 3,
    "Cloisonnement après restauration : bob ne voit que son espace (3 dossiers, aucun média)"
  );
  eq((await bob2.request("GET", `/api/media/${idA}/cover`)).status, 404, "Cloisonnement après restauration : couverture admin inaccessible à bob");

  const restoredCoverA = await admin2.request("GET", `/api/media/${idA}/cover`);
  const restoredCoverB = await admin2.request("GET", `/api/media/${idB}/cover`);
  check(restoredCoverA.status === 200 && Buffer.compare(restoredCoverA.data, coverAValidated) === 0, "Couverture A restaurée servie depuis TikTok (octets identiques)");
  check(restoredCoverB.status === 200 && Buffer.compare(restoredCoverB.data, coverBBytes) === 0, "Couverture B restaurée servie depuis TikTok (octets identiques)");
  check(!fs.existsSync(path.join(DIR2, "outputs", idA, "cover.jpg")), "Serveur 2 : toujours aucune couverture sur le disque local");

  const playlist = await admin2.request("GET", `/hls/${idA}/master.m3u8`);
  check(playlist.status === 200 && String(playlist.data).includes("mockcdn.tiktok.test"), "Lecteur : playlist HLS A reconstruite avec les images TikTok après restauration");
  const direct = await admin2.request("GET", `/api/contents/${idA}/direct-link`);
  check(direct.status === 200 && typeof direct.data?.url === "string", "Lien m3u8 direct admin disponible après restauration");
  const directPlaylist = await admin2.request("GET", direct.data.url);
  check(directPlaylist.status === 200 && String(directPlaylist.data).includes(`/hls-direct/${idA}/`), "Playlist du lien direct admin fonctionnelle après restauration");

  console.log("7. Couverture dont l'image TikTok a disparu : signalée sans casser le reste");
  const coverAWebUri = coverARaw.webUri;
  await mockCall("/__mock/delete-image", { method: "POST", json: { webUri: coverAWebUri } });
  server3 = await startServer(DIR3, 3313);
  const admin3 = makeClient(server3.base);
  eq((await admin3.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur vierge 3");
  await mockConfig({ tiktokUploadFail: true });
  res = await admin3.request("POST", "/api/contents/backup/restore");
  check(res.status === 200 && res.data.ok, "Restauration réussie malgré la couverture A disparue et l'échec de réenvoi");
  eq((res.data.recovered || []).length, 2, "Les deux contenus sont restaurés malgré la couverture disparue");
  eq((res.data.failed || []).length, 0, "Aucun contenu en échec à cause de la couverture");
  const missing = res.data.stateRestored?.coversMissing || [];
  check(missing.length === 1 && missing[0].contentId === idA, "La couverture A est signalée manquante");
  check((res.data.warnings || []).some((w) => /Couverture de/i.test(w) && /introuvable/i.test(w) && /reste du média est restauré/i.test(w)), "Avertissement clair : couverture introuvable, reste restauré");
  const media3 = (await admin3.request("GET", "/api/media")).data;
  const itemA3 = media3.items.find((item) => item.id === idA);
  const itemB3 = media3.items.find((item) => item.id === idB);
  check(itemA3?.coverMissing === true && itemA3?.folderPath?.map((f) => f.name).join("›") === "Film›Placés", "Fiche A restaurée au bon endroit avec couverture marquée indisponible");
  check(itemB3?.coverMissing === false && Boolean(itemB3?.trashedAt), "Fiche B (corbeille) et sa couverture restent intactes");
  const broken3 = await admin3.request("GET", `/api/media/${idA}/cover`);
  check(broken3.status >= 400 && /Couverture introuvable|indisponible/i.test(String(broken3.data)), "GET couverture A disparue : erreur claire");
  const playlist3 = await admin3.request("GET", `/hls/${idA}/master.m3u8`);
  check(playlist3.status === 200, "Lecture de A toujours fonctionnelle sans sa couverture");
  await mockConfig({ tiktokUploadFail: false });
  res = await admin3.request("POST", "/api/contents/backup/restore");
  if (!(res.status === 200 && res.data.ok)) {
    console.log("  restore2:", res.status, JSON.stringify(res.data));
  } else if ((res.data.stateRestored?.coversMissing || []).length > 0) {
    console.log("  restore2 debug:", JSON.stringify({ stateRestored: res.data.stateRestored, warnings: res.data.warnings }));
  }
  check(res.status === 200 && res.data.ok, "Nouvelle restauration avec réenvoi autorisé");
  check((res.data.stateRestored?.coversMissing || []).length === 0, "Plus aucune couverture manquante après réenvoi depuis la sauvegarde Dropbox");
  check((res.data.warnings || []).some((w) => /réenvoyée depuis la sauvegarde en ligne/i.test(w)), "Avertissement : couverture réenvoyée depuis la sauvegarde en ligne");
  const coverAfterReupload = await admin3.request("GET", `/api/media/${idA}/cover`);
  check(coverAfterReupload.status === 200 && coverAfterReupload.data.length > 100, "Couverture A de nouveau disponible après réenvoi");
  const mediaAfterReupload = (await admin3.request("GET", "/api/media")).data;
  check(mediaAfterReupload.items.find((item) => item.id === idA)?.coverMissing === false, "Fiche A : couverture de nouveau marquée disponible");

  console.log("7b. Expiration du jeton de lecture éphémère et nouvelle visite");
  server4 = await startServer(DIR4, 3314, {
    PUBLIC_PLAY_TTL_SECONDS: "2",
    CORS_ORIGINS: "https://visionary-test.example",
  });
  const admin4 = makeClient(server4.base);
  eq((await admin4.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 4 (TTL court)");
  res = await admin4.request("POST", "/api/contents/backup/restore");
  check(res.status === 200 && res.data.ok, "Restauration du serveur 4 depuis Dropbox");
  const anon4 = makeClient(server4.base, IP_A);
  const visit4 = await openPublicPlayer(anon4, idA, tokenA);
  check(
    visit4.res.status === 200 && visit4.play?.ttlSeconds === 2,
    "Serveur TTL court : jeton de lecture créé pour 2 secondes"
  );
  const play4 = visit4.play || {};
  const shortPlaylist = await anon4.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(play4.token)}`
  );
  check(shortPlaylist.status === 200, "Jeton court : playlist accessible avant expiration");
  const customCorsPlaylist = await anon4.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(play4.token)}`,
    { headers: { Origin: "https://visionary-test.example" } }
  );
  check(
    customCorsPlaylist.status === 200 &&
      customCorsPlaylist.headers.get("access-control-allow-origin") === "https://visionary-test.example",
    "CORS_ORIGINS personnalisé : l'origine configurée est autorisée"
  );
  const overriddenCorsPlaylist = await anon4.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(play4.token)}`,
    { headers: { Origin: "https://alpha-visionary.xo.je" } }
  );
  check(
    overriddenCorsPlaylist.status === 200 &&
      !overriddenCorsPlaylist.headers.get("access-control-allow-origin"),
    "CORS_ORIGINS personnalisé : la liste remplace les origines par défaut"
  );
  const shortDirectSegment = await readDirectSegment(String(shortPlaylist.data));
  check(
    shortDirectSegment.status === 200 &&
      Buffer.isBuffer(shortDirectSegment.payload) &&
      shortDirectSegment.payload.length > 100,
    "Jeton court : playlist avec segments directs CDN TikTok"
  );
  await sleep(2600);
  const expiredPlaylist = await anon4.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(play4.token)}`
  );
  check(
    expiredPlaylist.status === 410 && /expir/i.test(String(expiredPlaylist.data)),
    "Jeton expiré : playlist refusée (410, message clair)"
  );
  const expiredKey = await anon4.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(play4.token)}`
  );
  check(
    [403, 410].includes(expiredKey.status) && /expir|invalide/i.test(String(expiredKey.data)),
    "Jeton expiré : clé refusée (403/410, message clair)"
  );
  const expiredSegmentRoute = await anon4.request(
    "GET",
    `/api/public/player/${idA}/seg_00000.ts?t=${encodeURIComponent(play4.token)}`
  );
  check(
    expiredSegmentRoute.status === 404,
    "Jeton expiré : aucune route de segment tk-cdn (404)"
  );
  const visit4b = await openPublicPlayer(anon4, idA, tokenA);
  check(
    visit4b.res.status === 200 && Boolean(visit4b.play?.token) && visit4b.play.token !== play4.token,
    "Nouvelle visite après expiration : nouveau jeton éphémère"
  );
  eq(
    (await anon4.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visit4b.play.token)}`)).status,
    200,
    "Nouvelle visite : lecture de nouveau fonctionnelle"
  );
  const oldTokenAgain = await anon4.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(play4.token)}`
  );
  check(
    [403, 410].includes(oldTokenAgain.status),
    "Ancien jeton de lecture toujours refusé après la nouvelle visite"
  );

  console.log("7c. Suppression d'un média : son lien public ne sert plus");
  const anon3 = makeClient(server3.base, IP_A);
  const visit3 = await openPublicPlayer(anon3, idA, tokenA);
  check(visit3.res.status === 200 && Boolean(visit3.play?.token), "Serveur 3 : player public A s'ouvre");
  eq(
    (await anon3.request("GET", `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visit3.play.token)}`)).status,
    200,
    "Serveur 3 : playlist publique A fonctionne avant suppression"
  );
  res = await admin3.request("DELETE", `/api/contents/${idA}`);
  check(res.status === 200 && res.data.ok, "Suppression de A réussie");
  const deletedPlaylistA = await anon3.request(
    "GET",
    `/api/public/player/${idA}/master.m3u8?t=${encodeURIComponent(visit3.play.token)}`
  );
  check(
    [403, 404].includes(deletedPlaylistA.status),
    "Média supprimé : playlist publique refusée"
  );
  const deletedKeyA = await anon3.request(
    "GET",
    `/api/public/player/${idA}/key?t=${encodeURIComponent(visit3.play.token)}`
  );
  check([403, 404].includes(deletedKeyA.status), "Média supprimé : clé publique refusée");
  check(
    [403, 404].includes(
      (await anon3.request("GET", `/player.html?job=${idA}&t=${encodeURIComponent(tokenA)}`)).status
    ),
    "Média supprimé : lien public refusé (403/404)"
  );
  const listAfterDeleteA = await anon3.request("GET", "/api/public/status", {
    headers: { "X-API-Key": PUBLIC_STATUS_TEST_KEY },
  });
  const listAfterDeleteIds = JSON.stringify(listAfterDeleteA.data?.media || []);
  check(
    listAfterDeleteA.status === 200 &&
      listAfterDeleteA.data?.ok === true &&
      !listAfterDeleteIds.includes(idA) &&
      !listAfterDeleteIds.includes(idB),
    "Liste publique : le média supprimé et le média en corbeille disparaissent de la liste"
  );

  {
  console.log("7d. Workers FFmpeg : file distribuée, worker externe, bail et interface admin");
  const ENV_WORKER_TOKEN = "env-worker-token-test-0123456789";
  server5 = await startServer(DIR5, 3315, {
    WORKER_LOCAL: "0",
    WORKER_DISTRIBUTED: "on",
    WORKER_LEASE_SECONDS: "2",
    WORKER_MAX_ATTEMPTS: "2",
    WORKER_TOKEN: ENV_WORKER_TOKEN,
    WORKER_RANGE_CONNECTIONS: "6",
    TELEGRAM_BOT_TOKEN: TG_TOKEN,
    TELEGRAM_CHAT_ID: "-100555000:9",
    TELEGRAM_API_BASE: TELEGRAM_BASE,
    TELEGRAM_MIN_INTERVAL_MS: "5",
    TELEGRAM_MAX_MESSAGES_PER_MINUTE: "100",
  });
  createUserInDir(DIR5, BOB_USER, BOB_PASS);
  const admin5 = makeClient(server5.base);
  const bob5 = makeClient(server5.base);
  eq((await admin5.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 5 (workers)");
  eq((await bob5.login(BOB_USER, BOB_PASS)).status, 200, "Connexion de bob sur le serveur 5 (workers)");
  const anon5 = makeClient(server5.base);
  eq((await anon5.request("GET", "/api/workers")).status, 401, "GET /api/workers sans session refusé (401)");
  let res = await bob5.request("GET", "/api/workers");
  eq(res.status, 403, "GET /api/workers refusé à un compte non-admin (403)");
  res = await bob5.request("POST", "/api/workers", { json: { name: "Interdit", concurrency: 1 } });
  eq(res.status, 403, "POST /api/workers refusé à un compte non-admin (403)");

  res = await admin5.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.mode === "distributed" && res.data?.distributedSetting === "on",
    "Interface admin : mode file distribuée actif (WORKER_DISTRIBUTED=on)"
  );
  check(
    Array.isArray(res.data?.workers) &&
      res.data.workers.some((worker) => worker.source === "local" && worker.status === "disabled"),
    "Worker local listé comme désactivé (WORKER_LOCAL=0)"
  );
  eq(res.data?.queue?.queued, 0, "File d'attente vide au départ");
  res = await admin4.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.mode === "direct" &&
      res.data.workers.some((worker) => worker.source === "local" && worker.online && worker.status === "idle"),
    "Serveur 4 en mode direct : worker local disponible, aucun worker externe"
  );

  res = await admin5.request("POST", "/api/workers", { json: { name: "", concurrency: 1 } });
  eq(res.status, 400, "Création d'un worker sans nom refusée (400)");
  res = await admin5.request("POST", "/api/workers", { json: { name: "Worker test", concurrency: 2 } });
  const workerToken = res.data?.token || "";
  const workerId = res.data?.worker?.id || "";
  check(
    res.status === 201 && res.data?.ok && res.data.worker?.name === "Worker test" &&
      res.data.worker?.concurrency === 2 && /^[A-Za-z0-9_-]{32,}$/.test(workerToken) && UUID_RE_TEST(workerId),
    "Création d'un worker avec jeton dédié et 2 jobs simultanés"
  );
  res = await admin5.request("POST", "/api/workers", { json: { name: "Worker test", concurrency: 1 } });
  eq(res.status, 409, "Nom de worker déjà utilisé refusé (409)");
  const workersStoreRaw = fs.readFileSync(path.join(DIR5, "data", "workers.json"), "utf8");
  check(
    !workersStoreRaw.includes(workerToken) && workersStoreRaw.includes("tokenHash"),
    "Jeton worker stocké sous forme de hash uniquement"
  );
  res = await admin5.request("GET", "/api/workers");
  check(
    !JSON.stringify(res.data).includes(workerToken) && !JSON.stringify(res.data).includes("tokenHash"),
    "GET /api/workers ne renvoie jamais le jeton ni son hash"
  );
  check(
    res.data.workers.some((worker) => worker.id === workerId && worker.status === "offline"),
    "Worker créé visible hors ligne avant sa connexion"
  );

  const workerApi = async (authToken, pathname, { method = "POST", body, headers = {} } = {}) => {
    const h = { ...headers };
    if (authToken) h.Authorization = `Bearer ${authToken}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const response = await fetch(`${server5.base}${pathname}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data, headers: response.headers };
  };
  let workerRes = await workerApi("", "/api/workers/heartbeat", { body: { name: "Sans jeton", concurrency: 1 } });
  eq(workerRes.status, 401, "Heartbeat worker sans jeton refusé (401)");
  workerRes = await workerApi("jeton-invalide", "/api/workers/heartbeat", { body: { name: "Faux", concurrency: 1 } });
  eq(workerRes.status, 401, "Heartbeat worker avec mauvais jeton refusé (401)");
  workerRes = await workerApi(ENV_WORKER_TOKEN, "/api/workers/heartbeat", {
    body: { name: "Worker env", concurrency: 1, hasTikTok: true },
    headers: { "X-Worker-Name": "Worker env" },
  });
  check(
    workerRes.status === 200 && workerRes.data?.ok && workerRes.data.worker?.name === "Worker env" &&
      workerRes.data.tiktok === null && !JSON.stringify(workerRes.data).includes("test-session"),
    "Jeton partagé WORKER_TOKEN accepté ; le heartbeat sans job ne transmet aucun secret TikTok/Ads"
  );
  await workerApi(ENV_WORKER_TOKEN, "/api/workers/heartbeat", {
    body: { name: "Worker env 2", concurrency: 2, hasTikTok: true },
    headers: { "X-Worker-Name": "Worker env 2" },
  });
  res = await admin5.request("GET", "/api/workers");
  const envWorkers = res.data.workers.filter((worker) => worker.source === "env");
  check(
    envWorkers.length >= 2 &&
      envWorkers.some((worker) => worker.name === "Worker env" && worker.online && worker.status === "idle") &&
      envWorkers.some((worker) => worker.name === "Worker env 2" && worker.concurrency === 2),
    "Deux workers avec le jeton partagé gardent des identités et capacités distinctes"
  );
  check(
    Number.isFinite(res.data?.now) &&
      envWorkers.every(
        (worker) =>
          worker.online &&
          Number.isFinite(worker.lastSeen) &&
          res.data.now - worker.lastSeen >= 0 &&
          res.data.now - worker.lastSeen < 5000
      ),
    "GET /api/workers expose un battement de cœur récent (lastSeen) pour l'interface"
  );

  const up5a = startUploadRequest(admin5, server5.base, samplePath, "Via worker externe.mp4", 2);
  const id5relay = up5a.id;
  await waitFor(
    async () => {
      const response = await admin5.request("GET", `/api/jobs/${id5relay}`);
      return response.status === 200 && response.data?.status === "queued";
    },
    10_000,
    "job d'envoi en flux visible en file"
  );
  res = await admin5.request("GET", `/api/jobs/${id5relay}`);
  check(
    res.status === 200 && res.data?.status === "queued" && res.data?.workerName === null &&
      /attente de traitement/i.test(res.data?.stageLabel || "") && res.data?.active === true,
    "Job en attente de traitement : statut queued et message clair dans Status"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", id5relay, "source")) &&
      fs.existsSync(path.join(DIR5, "outputs", id5relay, "enc.key")),
    "Mode distribué : aucune vidéo source écrite sur le disque du serveur, clé AES prête"
  );
  res = await admin5.request("GET", "/api/workers");
  check(res.data?.queue?.queued >= 1, "Job en attente compté dans la file de l'interface admin");

  workerRes = await workerApi(workerToken, "/api/workers/claim", {
    body: { name: "Worker test", concurrency: 2, hasTikTok: false },
  });
  const claimJob = workerRes.data?.job;
  const leaseId = claimJob?.leaseId || "";
  check(
    workerRes.status === 200 && claimJob?.id === id5relay && /^[A-Za-z0-9_-]{16,}$/.test(leaseId) &&
      /^[0-9a-f]{32}$/i.test(claimJob?.keyHex || "") &&
      claimJob?.keyUri?.startsWith(`/key/${id5relay}?k=`) &&
      claimJob?.sourceMode === "relay" &&
      claimJob?.rangeConnections === 6,
    "Claim : job réservé avec bail, clé AES, référence de clé, relais en flux et parallélisme Range du Dashboard"
  );
  check(
    claimJob?.tiktok?.orgId === "org_test_integration" && claimJob?.tiktok?.cookie?.includes("test-session"),
    "Claim : configuration TikTok du serveur transmise au worker"
  );
  workerRes = await workerApi(workerToken, "/api/workers/claim", {
    body: { name: "Worker test", concurrency: 2, hasTikTok: false },
  });
  check(
    workerRes.status === 200 && workerRes.data?.job === null && workerRes.data?.tiktok === null &&
      !JSON.stringify(workerRes.data).includes("test-session"),
    "Un job déjà réservé n'est jamais réclamé deux fois ; un claim vide ne transmet aucun secret"
  );
  res = await admin5.request("GET", `/api/jobs/${id5relay}`);
  check(res.data?.status === "converting" && res.data?.workerName === "Worker test", "Job réservé attribué au worker dans Status");
  res = await admin5.request("GET", "/api/workers");
  let workerView = res.data?.workers?.find((worker) => worker.id === workerId);
  check(
    workerView?.status === "busy" && workerView?.online &&
      workerView.activeJobs?.some((job) => job.id === id5relay),
    "Interface admin : worker occupé et job en cours affiché"
  );

  workerRes = await workerApi(workerToken, `/api/workers/jobs/${id5relay}/progress`, {
    body: { leaseId: "faux-bail", convertOutTime: 1 },
  });
  eq(workerRes.status, 409, "Progression avec un mauvais bail refusée (409)");
  workerRes = await workerApi(workerToken, `/api/workers/jobs/${id5relay}/progress`, {
    body: { leaseId, convertDuration: 10, convertOutTime: 4, convertSpeed: 1.2, status: "converting", stage: "converting" },
  });
  eq(workerRes.status, 200, "Progression valide du worker acceptée");
  res = await admin5.request("GET", `/api/jobs/${id5relay}`);
  check(
    res.data?.percent > 10 && res.data?.percent < 50 && res.data?.workerName === "Worker test",
    "Progression du worker visible en direct dans Status"
  );
  const sourceBadRes = await fetch(`${server5.base}/api/workers/jobs/${id5relay}/source`, {
    headers: { Authorization: `Bearer ${workerToken}`, "X-Worker-Lease": "faux-bail" },
  });
  eq(sourceBadRes.status, 409, "Téléchargement de la source avec un mauvais bail refusé (409)");
  const sourceOkRes = await fetch(`${server5.base}/api/workers/jobs/${id5relay}/source`, {
    headers: { Authorization: `Bearer ${workerToken}`, "X-Worker-Lease": leaseId },
  });
  const sourceBytes = Buffer.from(await sourceOkRes.arrayBuffer());
  check(
    sourceOkRes.status === 200 && sourceBytes.length === fs.statSync(samplePath).size,
    "Worker autorisé à récupérer le flux source avec son bail"
  );
  const sourceConfirm = await confirmRelaySource(
    server5.base,
    workerToken,
    id5relay,
    leaseId,
    sourceBytes.length
  );
  check(
    sourceConfirm.status === 200 && sourceConfirm.data?.bytes === sourceBytes.length,
    "Worker : confirmation de la source spoolée acceptée (taille exacte), réponse 202 libérée"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", id5relay, "source")),
    "Relais en flux : aucun fichier source créé sur le disque du serveur"
  );
  const up5aDone = await up5a.promise;
  check(
    up5aDone.status === 202 && up5aDone.data?.jobId === id5relay,
    "Envoi relay terminé en 202 une fois le flux transmis au worker"
  );

  // Worker perdu après avoir reçu toute la vidéo : le job reste en attente
  // du même worker (source conservée) au lieu d'échouer ou de basculer sur le
  // serveur. Il repart automatiquement dès que le worker revient.
  await waitFor(
    async () => {
      const response = await admin5.request("GET", `/api/jobs/${id5relay}`);
      if (response.data?.status !== "queued") return false;
      try {
        const disk = JSON.parse(fs.readFileSync(path.join(DIR5, "outputs", id5relay, "job.json"), "utf8"));
        return(
          disk.status === "queued" &&
          disk.waitingForWorker === true &&
          disk.sourceRetained?.workerId === workerId &&
          disk.leaseId === null &&
          disk.workerId === null
        );
      } catch {
        return false;
      }
    },
    10_000,
    "attente du worker après expiration du bail"
  );
  const jobDiskRetry = JSON.parse(fs.readFileSync(path.join(DIR5, "outputs", id5relay, "job.json"), "utf8"));
  const jobWait = await admin5.request("GET", `/api/jobs/${id5relay}`);
  check(
    jobDiskRetry.status === "queued" &&
      jobDiskRetry.waitingForWorker === true &&
      jobDiskRetry.sourceRetained?.workerId === workerId &&
      jobDiskRetry.leaseId === null &&
      jobDiskRetry.workerId === null &&
      !jobDiskRetry.error,
    "Bail expiré avant la fin : job en attente du worker avec source conservée, verrou libéré"
  );
  check(
    jobWait.data?.active === true &&
      jobWait.data?.stageLabel === "En attente de traitement" &&
      /conservée sur le (?:worker|serveur de traitement)/i.test(jobWait.data?.stageHint || "") &&
      !/serveur.*(télécharge|récupère)/i.test(`${jobWait.data?.stageLabel || ""} ${jobWait.data?.stageHint || ""}`) &&
      /sourceRetained|worker/i.test(JSON.stringify(jobWait.data)),
    "Status : attente claire du worker (source conservée), aucun message de téléchargement par le serveur"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", id5relay, "source")),
    "Worker perdu : aucune source téléchargée ni stockée sur le Dashboard"
  );
  const relayWaitToken =
    new URL(jobWait.data?.publicStatusUrl || "/status.html", server5.base).searchParams.get("t") || "";
  const relayWaitPublicRes = await fetch(
    `${server5.base}/api/public/status/${id5relay}?t=${encodeURIComponent(relayWaitToken)}`
  );
  const relayWaitPublic = await relayWaitPublicRes.json().catch(() => ({}));
  check(
    relayWaitPublicRes.status === 200 &&
      relayWaitPublic.status === "queued" &&
      relayWaitPublic.stage === "queued" &&
      relayWaitPublic.stageLabel === "En attente de traitement" &&
      relayWaitPublic.percent === 0 &&
      relayWaitPublic.etaSeconds === null &&
      !/serveur/i.test(JSON.stringify(relayWaitPublic)),
    "Statut public : attente du worker (0 %, sans faux pourcentage ni message de téléchargement par le serveur)"
  );
  workerRes = await workerApi(workerToken, `/api/workers/jobs/${id5relay}/progress`, {
    body: { leaseId, convertOutTime: 5 },
  });
  eq(workerRes.status, 409, "Ancien bail refusé après le retour en attente du job (409)");

  // La source complète est restée sur le disque du worker qui revient : le même
  // worker la reprend et termine sans nouvel envoi du navigateur.
  const id5relaySourceDir = path.join(DIR5_WORKER, "outputs", id5relay);
  fs.mkdirSync(id5relaySourceDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(samplePath, path.join(id5relaySourceDir, "source"));
  worker5 = await startWorkerProcess(DIR5_WORKER, {
    WORKER_SERVER_URL: server5.base,
    WORKER_TOKEN: workerToken,
    WORKER_NAME: "Worker test",
    WORKER_CONCURRENCY: "2",
    WORKER_POLL_MS: "150",
    WORKER_HEARTBEAT_MS: "400",
  });
  await waitFor(
    async () => {
      const response = await admin5.request("GET", "/api/workers");
      const view = response.data?.workers?.find((worker) => worker.id === workerId);
      return view && view.online;
    },
    10_000,
    "connexion du worker externe"
  );
  const relayResumed = await waitJob(admin5, id5relay, 60_000);
  check(
    relayResumed.status === "done" &&
      relayResumed.workerName === "Worker test" &&
      relayResumed.segmentsTotal >= 1 &&
      /reprise depuis la vidéo conservée/.test(worker5.logs.join("")),
    "Worker de retour : le job repart automatiquement depuis la source conservée sur son disque"
  );
  // Le worker réel récupère la vidéo en direct pendant que le navigateur
  // l'envoie (relais en flux) puis la convertit.
  const up5done = await uploadMedia(admin5, server5.base, samplePath, "Via worker externe.mp4", 2);
  const id5 = up5done.id;
  let job5 = up5done.job;
  eq(job5.status, "done", "Conversion terminée par le worker externe");
  eq(job5.workerName, "Worker test", "Job terminé attribué au worker externe");
  check(
    !fs.existsSync(path.join(DIR5, "outputs", id5, "source")),
    "Envoi relayé vers le worker réel : aucune vidéo source sur le disque du serveur"
  );
  check(job5.segmentsTotal >= 1 && Number(job5.duration) > 0, `Segments et durée produits par le worker : ${job5.segmentsTotal}`);
  check(
    fs.existsSync(path.join(DIR5, "outputs", id5, "master.m3u8")) &&
      fs.existsSync(path.join(DIR5, "outputs", id5, "enc.key")),
    "Playlist master.m3u8 et clé AES présentes sur le serveur après le worker"
  );
  await waitFor(
    async () => !fs.existsSync(path.join(DIR5, "outputs", id5, "source")),
    5000,
    "suppression de la source sur le serveur"
  );
  check(!fs.existsSync(path.join(DIR5, "outputs", id5, "source")), "Vidéo source supprimée du serveur après réussite");
  await waitFor(
    async () => !fs.existsSync(path.join(DIR5_WORKER, "outputs", id5)),
    10_000,
    "nettoyage du dossier de travail du worker"
  );
  check(!fs.existsSync(path.join(DIR5_WORKER, "outputs", id5)), "Dossier de travail nettoyé sur le worker");
  let jobDiskDone = null;
  await waitFor(
    async () => {
      try {
        const disk = JSON.parse(fs.readFileSync(path.join(DIR5, "outputs", id5, "job.json"), "utf8"));
        if (
          Array.isArray(disk.segments) &&
          disk.segments.length > 0 &&
          disk.segments.every((segment) => segment.fileId)
        ) {
          jobDiskDone = disk;
          return true;
        }
      } catch {
        // job.json en cours d'écriture
      }
      return false;
    },
    5000,
    "file_id TikTok enregistrés pour les segments du worker"
  );
  check(
    Array.isArray(jobDiskDone?.segments) && jobDiskDone.segments.every((segment) => segment.fileId),
    "Segments du worker associés à leur file_id TikTok sur le serveur"
  );
  const contents5 = await admin5.request("GET", "/api/contents");
  const content5 = contents5.data?.contents?.find((content) => content.id === id5);
  check(
    content5?.status === "done" && content5?.playerUrl && content5?.publicPlayerUrl?.startsWith(`/player.html?job=${id5}&t=`),
    "Contenu et lien public créés pour la vidéo traitée par le worker"
  );
  const playlist5 = await admin5.request("GET", `/hls/${id5}/master.m3u8`);
  check(playlist5.status === 200, "Playlist du contenu worker relue depuis le serveur");
  const direct5 = await readDirectSegment(String(playlist5.data));
  check(
    direct5.status === 200 && Buffer.isBuffer(direct5.payload) && direct5.payload.length > 100,
    "Segment du worker lu directement sur le CDN TikTok simulé"
  );
  const key5 = await admin5.request("GET", `/key/${id5}?k=${encodeURIComponent(jobDiskDone.token)}`);
  check(key5.status === 200 && Buffer.isBuffer(key5.data) && key5.data.length === 16, "Clé AES du contenu worker servie par le serveur");
  await waitFor(
    async () => {
      const state = await mockState();
      return (state?.files || []).some((file) => file.path === `/tk-cdn/${id5}.zip`);
    },
    15_000,
    "archive Dropbox du contenu worker"
  );
  check(true, "Archive Dropbox envoyée automatiquement par le serveur après le worker");
  res = await admin5.request("GET", "/api/workers");
  workerView = res.data?.workers?.find((worker) => worker.id === workerId);
  check(
    workerView?.online && workerView?.status === "idle" && workerView.activeJobs?.length === 0 &&
      res.data?.queue?.queued === 0,
    "Interface admin : worker de nouveau disponible, file vide"
  );

  // Échec explicite d'un worker pendant un envoi en flux : l'utilisateur
  // reçoit une erreur claire et la reprise est refusée (source non conservée).
  await stopProcess(worker5.child);
  workerLogs.push(...worker5.logs);
  worker5 = null;
  const up5b = startUploadRequest(admin5, server5.base, samplePath, "Reprise worker.mp4", 2);
  const id5b = up5b.id;
  await waitFor(
    async () => {
      const response = await admin5.request("GET", `/api/jobs/${id5b}`);
      return response.status === 200 && response.data?.status === "queued";
    },
    10_000,
    "deuxième job d'envoi en flux visible en file"
  );
  workerRes = await workerApi(workerToken, "/api/workers/claim", {
    body: { name: "Worker test", concurrency: 2, hasTikTok: false },
  });
  const lease5b = workerRes.data?.job?.leaseId || "";
  check(workerRes.data?.job?.id === id5b, "Deuxième job réclamé pour tester l'échec et la reprise");
  workerRes = await workerApi(workerToken, `/api/workers/jobs/${id5b}/fail`, {
    body: { leaseId: lease5b, error: "Panne simulée du worker.", retryable: false },
  });
  check(workerRes.status === 200 && workerRes.data?.requeued === false, "Échec non temporaire du worker enregistré sans remise en file");
  const up5bResult = await up5b.promise;
  check(
    up5bResult.status === 502 && /flux|renvoie|interrompu/i.test(up5bResult.data?.error || ""),
    "Échec du worker pendant le relais : envoi interrompu avec un message clair"
  );
  res = await admin5.request("GET", `/api/jobs/${id5b}`);
  check(
    res.data?.status === "error" && /Panne simulée du worker/.test(res.data?.error || "") &&
      /pas conservée|renvoie/i.test(res.data?.error || ""),
    "Job en échec avec message clair du worker et demande de renvoyer la vidéo"
  );
  res = await admin5.request("POST", `/api/contents/${id5b}/resume`);
  check(
    res.status === 409 && /pas conservée|renvoie/i.test(res.data?.error || ""),
    "Reprise d'un envoi en flux refusée avec un message clair (source non conservée)"
  );

  // 7d-ter. Échec tardif après envoi de tous les segments : la fermeture de la
  // source par le worker ne doit pas casser le job, le message doit désigner la
  // finalisation et « Reprendre » doit finaliser sans renvoyer la vidéo.
  console.log("7d-ter. Échec tardif après 100 % des segments : finalisation et reprise sans renvoi");
  {
    const late = startSlowUploadRequest(admin5, server5.base, samplePath, "Finalisation tardive.mp4", 2, {
      chunks: 40,
      delayMs: 120,
    });
    const lateId = late.id;
    await waitRelayQueued(admin5, lateId);
    const lateClaim = await workerApi(workerToken, "/api/workers/claim", {
      body: { name: "Worker test", concurrency: 2, hasTikTok: false },
    });
    const lateLease = lateClaim.data?.job?.id === lateId ? lateClaim.data.job.leaseId || "" : "";
    check(lateClaim.status === 200 && Boolean(lateLease), "Échec tardif : job relayé réclamé par le worker");
    const lateSourceCtrl = new AbortController();
    const lateSourcePromise = fetch(`${server5.base}/api/workers/jobs/${lateId}/source`, {
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "X-Worker-Name": "Worker test",
        "X-Worker-Lease": lateLease,
      },
      signal: lateSourceCtrl.signal,
    }).catch(() => null);
    await sleep(250);
    const lateConverting = await admin5.request("GET", `/api/jobs/${lateId}`);
    check(
      lateConverting.data?.status === "converting" && late.progress.finishedBody === false,
      "Échec tardif : source encore en cours d'envoi pendant la conversion"
    );
    for (const segName of ["seg_00001.ts", "seg_00002.ts"]) {
      const addRes = await workerApi(workerToken, `/api/workers/jobs/${lateId}/segment`, {
        body: {
          leaseId: lateLease,
          segment: segName,
          name: `${lateId}-${segName.replace(/\.ts$/, "")}`,
          webUri: `https://example.test/${segName}.png`,
        },
      });
      check(addRes.status === 200, `Échec tardif : segment ${segName} enregistré`);
    }
    await workerApi(workerToken, `/api/workers/jobs/${lateId}/progress`, {
      body: {
        leaseId: lateLease,
        status: "uploading",
        stage: "uploading",
        segmentsTotal: 2,
        segmentsUploaded: 2,
      },
    });
    const lateDiskBefore = JSON.parse(
      fs.readFileSync(path.join(DIR5, "outputs", lateId, "job.json"), "utf8")
    );
    check(
      hasAllSegments(lateDiskBefore),
      "Échec tardif : tous les segments sont présents avec leur image TikTok"
    );
    lateSourceCtrl.abort();
    await lateSourcePromise;
    await sleep(300);
    const afterClose = await admin5.request("GET", `/api/jobs/${lateId}`);
    check(
      afterClose.data?.status !== "error",
      "Échec tardif : la fermeture de la source après envoi complet ne met pas le job en échec"
    );
    // Le bail de test est très court (2 s) : signaler l'échec de finalisation
    // tout de suite, puis vérifier que l'envoi navigateur se termine en 202.
    const lateFail = await workerApi(workerToken, `/api/workers/jobs/${lateId}/fail`, {
      body: {
        leaseId: lateLease,
        error: "Finalisation interrompue : le serveur n'a pas répondu.",
        retryable: true,
      },
    });
    check(
      lateFail.status === 200 && lateFail.data?.requeued === false,
      "Échec tardif : pas de nouvelle conversion complète, segments conservés"
    );
    const lateUploadResult = await late.promise;
    check(
      lateUploadResult.status === 202 && lateUploadResult.data?.jobId === lateId,
      "Échec tardif : l'envoi navigateur se termine proprement en 202"
    );
    const lateError = await admin5.request("GET", `/api/jobs/${lateId}`);
    const lateErrorText = lateError.data?.error || "";
    check(
      lateError.data?.status === "error" &&
        /Reprendre/.test(lateErrorText) &&
        /sans renvoyer la vidéo/.test(lateErrorText) &&
        !/renvoie-la pour recommencer/i.test(lateErrorText) &&
        /finalisation/i.test(lateError.data?.stageLabel || ""),
      "Échec tardif : message juste (finalisation, reprise sans renvoyer la vidéo)"
    );
    const lateContents = await admin5.request("GET", "/api/contents");
    const lateContent = lateContents.data?.contents?.find((content) => content.id === lateId);
    check(
      lateContent?.resumable === true &&
        /finalisation/i.test(lateContent?.error || "") &&
        /Reprendre/.test(lateContent?.error || ""),
      "Échec tardif : contenu repris possible avec un message clair"
    );
    const lateResume = await admin5.request("POST", `/api/contents/${lateId}/resume`);
    check(
      lateResume.status === 202 &&
        lateResume.data?.mode === "finalize" &&
        lateResume.data?.job?.status === "done" &&
        lateResume.data?.job?.segmentsUploaded === 2 &&
        Boolean(lateResume.data?.job?.playerUrl),
      "Échec tardif : Reprendre finalise le média prêt sans renvoyer la vidéo"
    );
    const latePlaylistPath = path.join(DIR5, "outputs", lateId, "master.m3u8");
    const lateDiskAfter = JSON.parse(
      fs.readFileSync(path.join(DIR5, "outputs", lateId, "job.json"), "utf8")
    );
    check(
      fs.existsSync(latePlaylistPath) &&
        validateWorkerPlaylist(fs.readFileSync(latePlaylistPath, "utf8"), lateDiskAfter) === null &&
        !fs.existsSync(path.join(DIR5, "outputs", lateId, "source")),
      "Échec tardif : playlist reconstruite valide et aucune source stockée"
    );
  }
  // 7d-quater. Ancien job.json (avant c402809) : segments au format { name }
  // sans webUri, ancien message d'erreur, clé/segments manquants -> bouton
  // Reprendre visible, message corrigé et raison claire si la reprise est bloquée.
  console.log("7d-quater. Anciens jobs en échec : reprise tolérante et raison affichée");
  {
    const idLegacy = crypto.randomUUID();
    const tokenLegacy = crypto.randomBytes(16).toString("base64url");
    const legacyDir = path.join(DIR5, "outputs", idLegacy);
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(legacyDir, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
    const legacySegments = [
      { name: `${idLegacy}-seg_00001` },
      { name: `${idLegacy}-seg_00002` },
    ];
    fs.writeFileSync(
      path.join(legacyDir, "job.json"),
      JSON.stringify({
        id: idLegacy,
        token: tokenLegacy,
        status: "error",
        stage: "error",
        queue: "distributed",
        execution: "worker",
        inputMode: "relay",
        sourceMode: "relay",
        name: "Ancien Dune.mp4",
        size: 2_280_000_000,
        duration: 9355,
        segDuration: 6,
        createdAt: Date.now() - 3600_000,
        finishedAt: Date.now() - 600_000,
        segmentsTotal: 2,
        segmentsUploaded: 2,
        segmentsGenerated: 2,
        segments: legacySegments,
        error:
          "Le worker a interrompu le téléchargement de la vidéo. Renvoie la vidéo pour recommencer.",
        owner: ADMIN_USER,
      }),
      { mode: 0o600 }
    );
    const stateLegacyUnit = collectJobSegments(
      { id: idLegacy, segmentsTotal: 2, segmentsUploaded: 2, segments: [] },
      { libraryImages: legacySegments.map((entry) => ({ name: entry.name })) }
    );
    const stateLegacyNames = collectJobSegments({
      id: idLegacy,
      segmentsTotal: 2,
      segmentsUploaded: 2,
      segments: legacySegments,
    });
    check(
      stateLegacyUnit.hasAll &&
        stateLegacyNames.hasAll &&
        stateLegacyNames.segments.every((entry) => /^seg_\d{5}\.ts$/.test(entry.segment)) &&
        isLateFailure({
          status: "error",
          segmentsTotal: 2,
          segmentsUploaded: 2,
          error: "Le worker a interrompu le téléchargement de la vidéo. Renvoie la vidéo pour recommencer.",
        }),
      "Ancien job : segments { name } ou bibliothèque TikTok reconnus, échec tardif détecté"
    );
    const legacyContents = await admin5.request("GET", "/api/contents");
    const legacyContent = legacyContents.data?.contents?.find((item) => item.id === idLegacy);
    check(
      legacyContent?.resumable === true &&
        legacyContent?.resumeIssue == null &&
        /finalisation/i.test(legacyContent?.error || "") &&
        /Reprendre/.test(legacyContent?.error || "") &&
        !/interrompu le téléchargement/i.test(legacyContent?.error || ""),
      "Ancien job : bouton Reprendre possible et ancien message remplacé par l'échec en finalisation"
    );
    const legacyResume = await admin5.request("POST", `/api/contents/${idLegacy}/resume`);
    const legacyPlaylistPath = path.join(legacyDir, "master.m3u8");
    const legacyDisk = JSON.parse(fs.readFileSync(path.join(legacyDir, "job.json"), "utf8"));
    check(
      legacyResume.status === 202 &&
        legacyResume.data?.mode === "finalize" &&
        legacyResume.data?.job?.status === "done" &&
        fs.existsSync(legacyPlaylistPath) &&
        validateWorkerPlaylist(fs.readFileSync(legacyPlaylistPath, "utf8"), legacyDisk) === null &&
        legacyDisk.segments.every((entry) => entry.segment && entry.name),
      "Ancien job sans webUri ni champ segment : Reprendre finalise et reconstruit la playlist"
    );

    const idNoKey = crypto.randomUUID();
    const noKeyDir = path.join(DIR5, "outputs", idNoKey);
    fs.mkdirSync(noKeyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(noKeyDir, "job.json"),
      JSON.stringify({
        id: idNoKey,
        token: crypto.randomBytes(16).toString("base64url"),
        status: "error",
        stage: "error",
        queue: "distributed",
        sourceMode: "relay",
        name: "Ancien sans clé.mp4",
        createdAt: Date.now() - 7200_000,
        segmentsTotal: 2,
        segmentsUploaded: 2,
        segments: legacySegments.map((entry) => ({ name: entry.name.replace(idLegacy, idNoKey) })),
        error:
          "Le worker a interrompu le téléchargement de la vidéo. Renvoie la vidéo pour recommencer.",
        owner: ADMIN_USER,
      }),
      { mode: 0o600 }
    );
    const noKeyContents = await admin5.request("GET", "/api/contents");
    const noKeyContent = noKeyContents.data?.contents?.find((item) => item.id === idNoKey);
    check(
      noKeyContent?.resumable === false &&
        /fichier de lecture.*absent/i.test(noKeyContent?.resumeIssue || "") &&
        /finalisation/i.test(noKeyContent?.error || ""),
      "Ancien job sans clé AES : reprise bloquée avec la raison précise affichée"
    );
    const noKeyResume = await admin5.request("POST", `/api/contents/${idNoKey}/resume`);
    check(
      noKeyResume.status === 409 && /Impossible de reprendre ce média/i.test(noKeyResume.data?.error || "") && !/AES|enc\.key|TikTok/i.test(noKeyResume.data?.error || ""),
      "Ancien job sans clé AES : Reprendre refuse avec un message générique"
    );

    const idMissing = crypto.randomUUID();
    const missingDir = path.join(DIR5, "outputs", idMissing);
    fs.mkdirSync(missingDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(missingDir, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
    fs.writeFileSync(
      path.join(missingDir, "job.json"),
      JSON.stringify({
        id: idMissing,
        token: crypto.randomBytes(16).toString("base64url"),
        status: "error",
        stage: "error",
        queue: "distributed",
        sourceMode: "relay",
        name: "Ancien segments manquants.mp4",
        createdAt: Date.now() - 10800_000,
        segmentsTotal: 5,
        segmentsUploaded: 5,
        segments: [
          { name: `${idMissing}-seg_00001` },
          { name: `${idMissing}-seg_00002` },
        ],
        error:
          "Le worker a interrompu le téléchargement de la vidéo. Renvoie la vidéo pour recommencer.",
        owner: ADMIN_USER,
      }),
      { mode: 0o600 }
    );
    const missingContents = await admin5.request("GET", "/api/contents");
    const missingContent = missingContents.data?.contents?.find((item) => item.id === idMissing);
    check(
      missingContent?.resumable === false &&
        /il manque 3 fichier\(s\) de lecture sur 5/i.test(missingContent?.resumeIssue || ""),
      "Ancien job incomplet : nombre de segments manquants expliqué sur la carte"
    );
    const missingResume = await admin5.request("POST", `/api/contents/${idMissing}/resume`);
    check(
      missingResume.status === 409 && /Impossible de reprendre ce média/i.test(missingResume.data?.error || ""),
      "Ancien job incomplet : Reprendre refuse avec un message générique"
    );

    // Job interrompu pendant la conversion avec seulement une partie des
    // segments envoyés : il ne doit jamais être pris pour un échec tardif, sinon
    // « Reprendre » finaliserait une vidéo tronquée.
    const idPartial = crypto.randomUUID();
    const partialDir = path.join(DIR5, "outputs", idPartial);
    fs.mkdirSync(partialDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(partialDir, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
    const partialSegments = Array.from({ length: 100 }, (_, index) => {
      const seg = `seg_${String(index + 1).padStart(5, "0")}.ts`;
      return {
        segment: seg,
        name: `${idPartial}-${seg.replace(/\.ts$/, "")}`,
        webUri: `https://example.test/${seg}.png`,
      };
    });
    const partialJob = {
      id: idPartial,
      token: crypto.randomBytes(16).toString("base64url"),
      status: "error",
      stage: "error",
      queue: "distributed",
      execution: "worker",
      inputMode: "relay",
      sourceMode: "relay",
      name: "Dune partie.mp4",
      size: 2_280_000_000,
      duration: 9300,
      convertDuration: 9300,
      segDuration: 6,
      createdAt: Date.now() - 4200_000,
      finishedAt: Date.now() - 600_000,
      segmentsTotal: 0,
      segmentsUploaded: 100,
      segmentsGenerated: 100,
      segments: partialSegments,
      error:
        "Le worker a interrompu le téléchargement de la vidéo. Renvoie la vidéo pour recommencer.",
      owner: ADMIN_USER,
    };
    fs.writeFileSync(path.join(partialDir, "job.json"), JSON.stringify(partialJob), {
      mode: 0o600,
    });
    const partialState = collectJobSegments(partialJob);
    check(
      partialState.expected === 1550 &&
        partialState.required === 1549 &&
        !partialState.hasAll &&
        partialState.missing === 1449 &&
        !hasAllSegments(partialJob) &&
        !isLateFailure(partialJob),
      "Job interrompu à 100 / 1550 segments : jamais considéré comme complet (durée 155 min, segments de 6 s)"
    );
    const partialContents = await admin5.request("GET", "/api/contents");
    const partialContent = partialContents.data?.contents?.find((item) => item.id === idPartial);
    check(
      partialContent?.resumable === false &&
        /il manque 1449 fichier\(s\) de lecture sur 1550/i.test(partialContent?.resumeIssue || "") &&
        partialContent?.diagnostic?.phase === "upload" &&
        partialContent?.diagnostic?.segmentsSent === 100 &&
        partialContent?.diagnostic?.segmentsExpected === 1550 &&
        partialContent?.diagnostic?.percent === 6 &&
        partialContent?.diagnostic?.sourceMode === "relay" &&
        partialContent?.diagnostic?.sourceAvailable === false &&
        partialContent?.diagnostic?.resumable === false &&
        /renvoie la vidéo/i.test(partialContent?.diagnostic?.action || "") &&
        !/finalisation/i.test(partialContent?.error || ""),
      "Job interrompu : diagnostic clair (envoi des segments, 100 / 1550, 6 %, action renvoyer la vidéo) sans fausse finalisation"
    );
    const partialResume = await admin5.request("POST", `/api/contents/${idPartial}/resume`);
    const partialAfter = JSON.parse(fs.readFileSync(path.join(partialDir, "job.json"), "utf8"));
    check(
      partialResume.status === 409 &&
        /Impossible de reprendre ce média/i.test(partialResume.data?.error || "") &&
        !fs.existsSync(path.join(partialDir, "master.m3u8")) &&
        partialAfter.status === "error",
      "Job interrompu : Reprendre refuse au lieu de finaliser une vidéo tronquée"
    );

    const contentsUiSrc = fs.readFileSync(path.join(ROOT, "public", "js", "contents.js"), "utf8");
    const mediaUiSrc = fs.readFileSync(path.join(ROOT, "public", "js", "media.js"), "utf8");
    check(
      /content-diagnostic/.test(contentsUiSrc) &&
        /item\.diagnostic/.test(contentsUiSrc) &&
        /diagnostic\.phaseLabel/.test(contentsUiSrc) &&
        /diagnostic\.reason/.test(contentsUiSrc) &&
        /diagnostic\.action/.test(contentsUiSrc) &&
        /payload\.mode === "finalize"/.test(contentsUiSrc) &&
        /payload\.mode === "queued"/.test(mediaUiSrc),
      "Interface : bloc Diagnostic affiché sur un contenu en échec et messages de reprise justes (finalisation / source conservée)"
    );
    check(
      /const resumeBlocked = item\.origin === "local" && item\.status === "error" && item\.resumable === false;/.test(contentsUiSrc) &&
        /data-action="resume"\$\{resumeBlocked \? ` disabled/.test(contentsUiSrc) &&
        /content-resume-issue/.test(contentsUiSrc) &&
        /item\.origin === "local" && item\.status === "error"/.test(mediaUiSrc) &&
        /disabled: blocked/.test(mediaUiSrc) &&
        /resumeIssue/.test(mediaUiSrc),
      "Interface : bouton Reprendre toujours visible sur un échec, désactivé avec la raison si nécessaire (Contenus et menu Médias)"
    );
  }

  // 7d-quinquies. Envoi relayé échoué après réception complète : le worker a
  // gardé la vidéo sur son disque, « Reprendre » relance sans renvoyer la vidéo.
  console.log("7d-quinquies. Envoi relayé : source conservée sur le worker et reprise sans renvoi");
  {
    const retainedHb = await workerApi(workerToken, "/api/workers/heartbeat", {
      body: { name: "Worker test", concurrency: 2, hasTikTok: false },
    });
    check(
      retainedHb.status === 200,
      "Source conservée : worker joignable avant l'envoi relayé"
    );
    const retainedUp = startUploadRequest(admin5, server5.base, samplePath, "Source conservée.mp4", 2);
    const retainedId = retainedUp.id;
    await waitRelayQueued(admin5, retainedId);
    const firstClaim = await workerApi(workerToken, "/api/workers/claim", {
      body: { name: "Worker test", concurrency: 2, hasTikTok: false },
    });
    const firstLease = firstClaim.data?.job?.id === retainedId ? firstClaim.data.job.leaseId || "" : "";
    check(
      firstClaim.status === 200 && Boolean(firstLease),
      "Source conservée : job relayé réclamé par le worker"
    );
    const sourceRes = await fetch(`${server5.base}/api/workers/jobs/${retainedId}/source`, {
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "X-Worker-Name": "Worker test",
        "X-Worker-Lease": firstLease,
      },
    });
    const retainedBytes = Buffer.from(await sourceRes.arrayBuffer());
    check(
      sourceRes.status === 200 && retainedBytes.length === fs.statSync(samplePath).size,
      "Source conservée : vidéo relayée entièrement reçue par le worker"
    );
    const retainedConfirm = await confirmRelaySource(
      server5.base,
      workerToken,
      retainedId,
      firstLease,
      retainedBytes.length
    );
    check(
      retainedConfirm.status === 200,
      "Source conservée : spool confirmé par le worker, 202 libéré"
    );
    const retainedUpload = await retainedUp.promise;
    check(
      retainedUpload.status === 202 && retainedUpload.data?.jobId === retainedId,
      "Source conservée : l'envoi navigateur se termine en 202"
    );
    await sleep(150);
    const failRetained = await workerApi(workerToken, `/api/workers/jobs/${retainedId}/fail`, {
      body: {
        leaseId: firstLease,
        error: "Panne simulée après réception de la vidéo.",
        retryable: true,
        sourceRetained: true,
      },
    });
    check(
      failRetained.status === 200 && failRetained.data?.requeued === true,
      "Source conservée : échec temporaire remis en file automatiquement"
    );
    const retainedDisk = JSON.parse(
      fs.readFileSync(path.join(DIR5, "outputs", retainedId, "job.json"), "utf8")
    );
    check(
      retainedDisk.status === "queued" &&
        retainedDisk.sourceRetained?.workerId === workerId &&
        Number(retainedDisk.sourceRetained?.size) > 0 &&
        !fs.existsSync(path.join(DIR5, "outputs", retainedId, "source")),
      "Source conservée : job en file avec sourceRetained pointant le worker, aucune source sur le serveur"
    );
    const retainedContents = await admin5.request("GET", "/api/contents");
    const retainedContent = retainedContents.data?.contents?.find((item) => item.id === retainedId);
    check(
      retainedContent?.status === "processing" &&
        !retainedDisk.error &&
        retainedDisk.attempts === 1,
      "Source conservée : job actif remis en file (essai 1 / 2) sans erreur"
    );
    // Le worker réel retrouve la source dans son dossier de travail et convertit
    // sans que le navigateur renvoie la vidéo.
    const workerSourceDir = path.join(DIR5_WORKER, "outputs", retainedId);
    fs.mkdirSync(workerSourceDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workerSourceDir, "source"), retainedBytes);
    worker5 = await startWorkerProcess(DIR5_WORKER, {
      WORKER_SERVER_URL: server5.base,
      WORKER_TOKEN: workerToken,
      WORKER_NAME: "Worker test",
      WORKER_CONCURRENCY: "2",
      WORKER_POLL_MS: "150",
      WORKER_HEARTBEAT_MS: "400",
    });
    const retainedJob = await waitJob(admin5, retainedId, 60_000);
    check(
      retainedJob.status === "done" &&
        retainedJob.workerName === "Worker test" &&
        retainedJob.segmentsTotal >= 1 &&
        /reprise depuis la vidéo conservée/.test(worker5.logs.join("")),
      "Source conservée : le worker reprend la vidéo sur son disque et termine sans nouvel envoi"
    );
    await waitFor(
      async () => !fs.existsSync(workerSourceDir),
      10_000,
      "nettoyage de la source conservée après réussite"
    ).catch(() => false);
    const retainedDoneDisk = JSON.parse(
      fs.readFileSync(path.join(DIR5, "outputs", retainedId, "job.json"), "utf8")
    );
    check(
      !fs.existsSync(workerSourceDir) && retainedDoneDisk.sourceRetained == null,
      "Source conservée : dossier worker nettoyé et sourceRetained effacé après réussite"
    );
    await stopProcess(worker5.child);
    workerLogs.push(...worker5.logs);
    worker5 = null;
  }

  worker5 = await startWorkerProcess(DIR5_WORKER, {
    WORKER_SERVER_URL: server5.base,
    WORKER_TOKEN: workerToken,
    WORKER_NAME: "Worker test",
    WORKER_CONCURRENCY: "2",
    WORKER_POLL_MS: "150",
    WORKER_HEARTBEAT_MS: "400",
  });

  res = await admin5.request("DELETE", `/api/workers/${workerId}`);
  check(res.status === 200 && res.data?.ok, "Révocation d'un worker par l'administrateur");
  workerRes = await workerApi(workerToken, "/api/workers/heartbeat", {
    body: { name: "Worker test", concurrency: 2, hasTikTok: false },
  });
  eq(workerRes.status, 401, "Jeton d'un worker révoqué refusé (401)");
  res = await admin5.request("GET", "/api/workers");
  check(!res.data?.workers?.some((worker) => worker.id === workerId), "Worker révoqué retiré de la liste");
  await stopProcess(worker5.child);
  workerLogs.push(...worker5.logs);
  worker5 = null;
  const workerLogText = [...(server5.logs || []), ...workerLogs].join("\n");
  check(
    !workerLogText.includes(workerToken) && !workerLogText.includes(ENV_WORKER_TOKEN),
    "Aucun jeton worker en clair dans les journaux du serveur ni du worker"
  );

  console.log("7d-bis. Onglet Stockage : rapport, droits admin et nettoyage sûr");
  {
    const orphanId = "55555555-5555-4555-8555-555555555555";
    const orphanDir = path.join(DIR5, "outputs", orphanId);
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "source"), Buffer.alloc(4096, 1));
    const oldDate = new Date(Date.now() - STALE_MIN_AGE_MS - 60_000);
    fs.utimesSync(orphanDir, oldDate, oldDate);
    const oldTmp = path.join(DIR5, "tmp", "ancien-envoi.bin");
    fs.mkdirSync(path.dirname(oldTmp), { recursive: true });
    fs.writeFileSync(oldTmp, Buffer.alloc(2048, 2));
    fs.utimesSync(oldTmp, oldDate, oldDate);
    const readyKeyPath = path.join(DIR5, "outputs", id5, "enc.key");
    const readyPlaylistPath = path.join(DIR5, "outputs", id5, "master.m3u8");
    const readyJobPath = path.join(DIR5, "outputs", id5, "job.json");
    const readyKeyBefore = fs.readFileSync(readyKeyPath);
    const workersJsonPath = path.join(DIR5, "data", "workers.json");
    const mediaJsonPath = path.join(DIR5, "data", "media.json");

    eq((await anon5.request("GET", "/api/storage")).status, 401, "GET /api/storage sans session refusé (401)");
    eq((await bob5.request("GET", "/api/storage")).status, 403, "GET /api/storage refusé à un compte non-admin (403)");
    eq(
      (await bob5.request("POST", "/api/storage/cleanup", { json: {} })).status,
      403,
      "POST /api/storage/cleanup refusé à un compte non-admin (403)"
    );
    const storageRes = await admin5.request("GET", "/api/storage");
    const storageEntries = (storageRes.data?.groups || []).flatMap((group) => group.entries || []);
    const orphanEntry = storageEntries.find((entry) => entry.path === `outputs/${orphanId}`);
    const oldTmpEntry = storageEntries.find((entry) => entry.path === "tmp/ancien-envoi.bin");
    check(
      storageRes.status === 200 &&
        storageRes.data?.ok === true &&
        storageRes.data?.limits?.diskBytes === 1024 * 1024 * 1024 &&
        storageRes.data?.limits?.ramBytes === 512 * 1024 * 1024 &&
        Number.isFinite(storageRes.data?.totals?.usedBytes) &&
        Number(storageRes.data?.totals?.removableBytes) >= 6144,
      "Stockage admin : rapport complet avec limites Wispbyte 1 Go / 512 Mo et espace récupérable"
    );
    check(
      orphanEntry?.removable === true &&
        /orphelin/i.test(orphanEntry?.purpose || "") &&
        oldTmpEntry?.removable === true &&
        storageEntries.some(
          (entry) =>
            entry.path === `outputs/${id5}/enc.key` &&
            entry.removable === false &&
            /fichier de lecture/i.test(entry.purpose || "")
        ) &&
        storageEntries.some(
          (entry) =>
            entry.path === `outputs/${id5}/master.m3u8` && entry.removable === false
        ) &&
        storageEntries.some(
          (entry) => entry.path === `outputs/${id5}/job.json` && entry.removable === false
        ) &&
        storageEntries.every((entry) => !String(entry.path).startsWith("/")),
      "Stockage admin : utilité et protection de chaque élément (orphelin supprimable, clé/playlist/suivi protégés)"
    );
    const cleanupRes = await admin5.request("POST", "/api/storage/cleanup", { json: {} });
    check(
      cleanupRes.status === 200 &&
        cleanupRes.data?.ok === true &&
        Number(cleanupRes.data?.freedBytes) >= 6144 &&
        !fs.existsSync(orphanDir) &&
        !fs.existsSync(oldTmp),
      "Nettoyage admin : orphelin et temporaire ancien supprimés, espace récupéré résumé"
    );
    check(
      fs.existsSync(readyKeyPath) &&
        fs.existsSync(readyPlaylistPath) &&
        fs.existsSync(readyJobPath) &&
        fs.readFileSync(readyKeyPath).equals(readyKeyBefore) &&
        fs.existsSync(workersJsonPath) &&
        fs.existsSync(mediaJsonPath),
      "Nettoyage admin : média prêt intact et clés protégées (enc.key, workers.json, media.json)"
    );
    const afterStorage = await admin5.request("GET", "/api/storage");
    const afterEntries = (afterStorage.data?.groups || []).flatMap((group) => group.entries || []);
    check(
      afterStorage.status === 200 &&
        !afterEntries.some((entry) => entry.path === `outputs/${orphanId}`) &&
        !afterEntries.some((entry) => entry.path === "tmp/ancien-envoi.bin"),
      "Stockage admin : rapport actualisé après nettoyage (éléments supprimés absents)"
    );
  }

  console.log("7e. Le serveur lui-même comme worker FFmpeg (file distribuée locale)");
  server6 = await startServer(DIR6, 3316, {
    WORKER_DISTRIBUTED: "on",
    WORKER_LEASE_SECONDS: "5",
    WORKER_MAX_ATTEMPTS: "2",
  });
  const admin6 = makeClient(server6.base);
  eq((await admin6.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 6 (worker local)");
  res = await admin6.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.mode === "distributed" &&
      res.data.workers.some((worker) => worker.source === "local" && worker.online && worker.status === "idle"),
    "Mode distribué : worker local intégré connecté et disponible"
  );
  const localMedia = await uploadMedia(admin6, server6.base, samplePath, "Conversion locale distribuée.mp4", 2);
  eq(localMedia.job.workerName, "Serveur principal", "Conversion prise en charge par le worker local du serveur");
  check(localMedia.job.segmentsTotal >= 1, "Segments produits par le worker local");
  check(!fs.existsSync(path.join(DIR6, "outputs", localMedia.id, "source")), "Vidéo source supprimée après traitement local distribué");
  const playlist6 = await admin6.request("GET", `/hls/${localMedia.id}/master.m3u8`);
  check(playlist6.status === 200, "Playlist du worker local relue depuis le serveur");
  res = await admin6.request("GET", "/api/workers");
  check(
    res.data?.workers?.some((worker) => worker.source === "local" && worker.status === "idle") &&
      res.data?.queue?.queued === 0 && res.data?.queue?.active === 0,
    "File vide après conversion locale distribuée"
  );

  console.log("7f. Sécurité : playlist worker, bombe ZIP, transport worker, Docker");
  const fakeWorkerJob = {
    id: "11111111-2222-4333-8444-555555555555",
    token: "abcdefghijklmnopqrstuv",
    segments: [{ segment: "seg_00000.ts" }, { segment: "seg_00001.ts" }],
  };
  const validWorkerPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-KEY:METHOD=AES-128,URI="/key/${fakeWorkerJob.id}?k=${fakeWorkerJob.token}",IV=0x00000000000000000000000000000000`,
    "#EXTINF:2.000000,",
    "seg_00000.ts",
    "#EXTINF:2.000000,",
    "seg_00001.ts",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
  check(validateWorkerPlaylist(validWorkerPlaylist, fakeWorkerJob) === null, "Playlist worker normale acceptée par le validateur strict");
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace(
      "#EXT-X-ENDLIST\n",
      "#EXT-X-KEY:METHOD=AES-128,URI=\"https://evil.example/k\"\n#EXT-X-ENDLIST\n"
    ), fakeWorkerJob)),
    "Playlist worker : clé AES externe supplémentaire refusée"
  );
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace("seg_00000.ts", "https://evil.example/seg.ts"), fakeWorkerJob)),
    "Playlist worker : URL de segment externe refusée"
  );
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace(fakeWorkerJob.token, "mauvaisjeton0123456789"), fakeWorkerJob)),
    "Playlist worker : URI de clé avec un autre jeton refusée"
  );
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace("#EXT-X-ENDLIST\n", ""), fakeWorkerJob)),
    "Playlist worker : playlist sans ENDLIST refusée"
  );
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace("#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-STREAM-INF:BANDWIDTH=1"), fakeWorkerJob)),
    "Playlist worker : balise HLS non autorisée refusée"
  );
  check(
    Boolean(validateWorkerPlaylist(validWorkerPlaylist.replace(
      "seg_00000.ts\n#EXTINF:2.000000,\nseg_00001.ts",
      "seg_00001.ts\n#EXTINF:2.000000,\nseg_00000.ts"
    ), fakeWorkerJob)),
    "Playlist worker : segments dans le désordre ou hors job refusés"
  );
  let bombError = null;
  try {
    const bombZip = createZip([{ name: "bomb.bin", data: Buffer.alloc(21 * 1024 * 1024) }]);
    readZip(bombZip, { maxEntries: 10, maxBytes: 20 * 1024 * 1024 });
  } catch (err) {
    bombError = err;
  }
  check(
    Boolean(bombError) && /trop volumineuse/i.test(String(bombError.userMessage || bombError.message)),
    "Bombe ZIP refusée avant décompression complète (limite 20 Mo)"
  );
  const insecureWorker = spawnSync(process.execPath, ["worker.js"], {
    cwd: ROOT,
    env: makeWorkerEnv(DIR5_WORKER, {
      WORKER_SERVER_URL: "http://example.invalid",
      WORKER_TOKEN: "x".repeat(32),
    }),
    encoding: "utf8",
    timeout: 10_000,
  });
  check(
    insecureWorker.status === 1 && /HTTPS/.test(`${insecureWorker.stdout || ""}${insecureWorker.stderr || ""}`),
    "Worker externe : serveur distant en HTTP clair refusé au démarrage"
  );
  const dockerIgnoreLines = fs.readFileSync(path.join(ROOT, ".dockerignore"), "utf8").split(/\r?\n/);
  check(
    dockerIgnoreLines.includes("users.json") && dockerIgnoreLines.includes("*.tmp"),
    ".dockerignore exclut users.json et les fichiers temporaires"
  );
  const workersUiJs = fs.readFileSync(path.join(ROOT, "public", "js", "workers.js"), "utf8");
  const appUiJs = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
  const uiCss = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  check(
    /AUTO_REFRESH_MS\s*=\s*60_000/.test(workersUiJs) &&
      /\/api\/workers/.test(workersUiJs) &&
      /load\(\{ silent: true \}\)\.finally\(schedule\)/.test(workersUiJs),
    "Interface Workers : sondage automatique de /api/workers toutes les 60 s"
  );
  check(
    /lastSeen/.test(workersUiJs) && /actualisé à/.test(workersUiJs),
    "Interface Workers : affiche le dernier contact et l'heure de mise à jour"
  );
  check(
    /#workerNameInput\s*\{[^}]*width:\s*100%/.test(uiCss) &&
      /id="workerNameInput"[^>]*placeholder="Worker 2"/.test(indexHtml),
    "Champ Nom du worker : pleine largeur, placeholder non tronqué"
  );
  check(
    /const topbarEl = document\.querySelector\("\.topbar"\)/.test(appUiJs) &&
      /--topbar-h/.test(uiCss) &&
      /max-width: 1140px/.test(uiCss),
    "Barre du haut responsive : pas de débordement horizontal, barres collantes alignées"
  );

  }

  {
  console.log("7g. Cadence lente, paquet worker, mise à jour à distance et commande tk update");
  server7 = await startServer(DIR7, 3317, {
    WORKER_LOCAL: "0",
    WORKER_DISTRIBUTED: "on",
    WORKER_LEASE_SECONDS: "6",
  });
  createUserInDir(DIR7, BOB_USER, BOB_PASS);
  const admin7 = makeClient(server7.base);
  const bob7 = makeClient(server7.base);
  eq((await admin7.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 7 (mise à jour worker)");
  eq((await bob7.login(BOB_USER, BOB_PASS)).status, 200, "Connexion de bob sur le serveur 7 (mise à jour worker)");

  res = await admin4.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.leaseSeconds === 180 && res.data?.heartbeatMs === 60000,
    "Dashboard par défaut : bail de 180 s et heartbeat toutes les 60 s"
  );
  check(
    res.data?.offlineWindowMs === 125000,
    "Fenêtre en ligne par défaut cohérente : 125 s (2 heartbeats + 5 s, plafonnée au bail)"
  );
  const cfgSource7 = fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8");
  const runnerSource7 = fs.readFileSync(path.join(ROOT, "lib", "worker-runner.js"), "utf8");
  const workersSource7 = fs.readFileSync(path.join(ROOT, "lib", "workers.js"), "utf8");
  check(
    /intEnv\("WORKER_LEASE_SECONDS", 180, 2, 600\)/.test(cfgSource7) &&
      /intEnv\("WORKER_POLL_MS", 60_000, 100, 300_000\)/.test(runnerSource7) &&
      /intEnv\("WORKER_HEARTBEAT_MS", 60_000, 200, 300_000\)/.test(runnerSource7),
    "Défauts worker : bail 180 s, poll 60 000 ms, heartbeat 60 000 ms"
  );
  check(
    /Math\.min\(60_000, Math\.max\(200, Math\.floor\(leaseMs\(\) \/ 3\)\)\)/.test(workersSource7) &&
      /heartbeatIntervalMs\(\) \* 2 \+ 5000/.test(workersSource7),
    "Cadence serveur : heartbeat plafonné à 60 s et fenêtre en ligne dérivée du heartbeat"
  );

  res = await admin7.request("POST", "/api/workers", { json: { name: "Worker maj", concurrency: 1 } });
  const token7 = res.data?.token || "";
  const workerId7 = res.data?.worker?.id || "";
  check(res.status === 201 && Boolean(token7) && UUID_RE_TEST(workerId7), "Worker dédié créé sur le serveur 7");

  const workerApi7 = async (authToken, pathname, { method = "POST", body, headers = {} } = {}) => {
    const h = { ...headers };
    if (authToken) h.Authorization = `Bearer ${authToken}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const response = await fetch(`${server7.base}${pathname}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data, headers: response.headers };
  };

  let pkgRes = await workerApi7("", "/api/workers/package", { method: "GET" });
  eq(pkgRes.status, 401, "Paquet worker sans jeton refusé (401)");
  pkgRes = await workerApi7("jeton-faux", "/api/workers/package/download", { method: "GET" });
  eq(pkgRes.status, 401, "Téléchargement du paquet avec un mauvais jeton refusé (401)");
  pkgRes = await workerApi7(token7, "/api/workers/package", { method: "GET" });
  const pkgInfo = pkgRes.data || {};
  check(
    pkgRes.status === 200 && pkgRes.data?.ok && /^[0-9a-f]{12}$/.test(pkgInfo.version || "") &&
      /^[0-9a-f]{64}$/.test(pkgInfo.checksum || "") && Number(pkgInfo.size) > 1000 &&
      Array.isArray(pkgInfo.files) && pkgInfo.files.includes("worker.js") &&
      pkgInfo.files.includes("bin/tk.mjs") && pkgInfo.files.includes("lib/worker-runner.js") &&
      pkgInfo.files.includes("lib/worker-update.js"),
    "Paquet worker : version, empreinte SHA-256, taille et liste des fichiers exposées"
  );
  check(
    !pkgInfo.files.includes(".env") && !pkgInfo.files.includes("users.json") &&
      !pkgInfo.files.includes("server.js") && !pkgInfo.files.includes("README.md"),
    "Paquet worker : aucun fichier de configuration, secret ou serveur inclus"
  );
  const pkgDownload = await fetch(`${server7.base}/api/workers/package/download`, {
    headers: { Authorization: `Bearer ${token7}` },
  });
  const pkgBuffer = Buffer.from(await pkgDownload.arrayBuffer());
  const pkgSha = crypto.createHash("sha256").update(pkgBuffer).digest("hex");
  check(
    pkgDownload.status === 200 && pkgSha === pkgInfo.checksum &&
      pkgDownload.headers.get("x-worker-checksum") === pkgInfo.checksum &&
      pkgDownload.headers.get("x-worker-version") === pkgInfo.version &&
      pkgBuffer.length === pkgInfo.size,
    "Téléchargement du paquet : empreinte et version conformes aux en-têtes et à l'annonce"
  );
  const pkgEntries = readZip(pkgBuffer);
  check(
    pkgEntries.length === WORKER_PACKAGE_FILES.length &&
      pkgEntries.every((entry) => WORKER_PACKAGE_FILES.includes(entry.name)) &&
      pkgEntries.every((entry) => !entry.data.includes(Buffer.from(token7))) &&
      pkgEntries.every((entry) => !entry.data.includes(Buffer.from("test-session"))),
    "Paquet ZIP : uniquement les fichiers source du worker, aucun jeton ni secret"
  );
  const verifiedPkg = verifyWorkerPackage(pkgBuffer, {
    checksum: pkgInfo.checksum,
    version: pkgInfo.version,
  });
  check(
    verifiedPkg.version === pkgInfo.version && verifiedPkg.files.size === WORKER_PACKAGE_FILES.length,
    "Paquet vérifié localement : version recalculée identique"
  );
  const tamperedPkg = Buffer.from(pkgBuffer);
  tamperedPkg[tamperedPkg.length - 1] ^= 0xff;
  let tamperError = null;
  try {
    verifyWorkerPackage(tamperedPkg, { checksum: pkgInfo.checksum, version: pkgInfo.version });
  } catch (err) {
    tamperError = err;
  }
  check(Boolean(tamperError) && /empreinte/i.test(tamperError.message), "Empreinte invalide : paquet altéré refusé");
  let versionMismatchError = null;
  try {
    verifyWorkerPackage(pkgBuffer, { checksum: pkgInfo.checksum, version: "000000000000" });
  } catch (err) {
    versionMismatchError = err;
  }
  check(
    Boolean(versionMismatchError) && /version annoncée/i.test(versionMismatchError.message),
    "Paquet d'une autre version : refusé"
  );

  res = await bob7.request("POST", "/api/workers/update", { json: { id: workerId7 } });
  eq(res.status, 403, "Demande de mise à jour refusée à un compte non-admin (403)");
  res = await admin7.request("POST", "/api/workers/update", { json: { id: "00000000-0000-4000-8000-000000000000" } });
  eq(res.status, 404, "Demande de mise à jour d'un worker inconnu refusée (404)");

  // File d'attente de mise à jour : worker jamais connecté (ancien code, sans version).
  res = await admin7.request("POST", "/api/workers/update", { json: { id: workerId7 } });
  check(
    res.status === 200 && res.data?.ok && res.data?.latestVersion === pkgInfo.version &&
      Array.isArray(res.data?.workers) && res.data.workers.some((w) => w.id === workerId7),
    "Dashboard : worker marqué à mettre à jour"
  );
  res = await admin7.request("GET", "/api/workers");
  let view7 = res.data?.workers?.find((w) => w.id === workerId7);
  check(
    view7?.updateRequested === true && view7?.version === null &&
      res.data?.workerPackage?.version === pkgInfo.version,
    "Onglet Workers : paquet exposé et demande de mise à jour visible"
  );
  let claim7 = await workerApi7(token7, "/api/workers/claim", {
    body: { name: "Worker maj", concurrency: 1 },
  });
  check(
    claim7.status === 200 && claim7.data?.job === null && claim7.data?.update?.requested === false,
    "Ancien worker sans version : continue de fonctionner, pas de mise à jour forcée"
  );
  res = await admin7.request("POST", "/api/workers/update", { json: { all: true } });
  check(
    res.status === 200 && res.data?.ok && Array.isArray(res.data?.workers) &&
      res.data.workers.some((w) => w.id === workerId7),
    "Dashboard : « Tout mettre à jour » marque les workers"
  );
  let hb7 = await workerApi7(token7, "/api/workers/heartbeat", {
    body: { name: "Worker maj", concurrency: 1, version: pkgInfo.version },
  });
  check(
    hb7.status === 200 && hb7.data?.leaseSeconds === 6 && hb7.data?.heartbeatMs === 2000 &&
      hb7.data?.worker?.version === pkgInfo.version && hb7.data?.update?.requested === false,
    "Heartbeat : bail 6 s → heartbeat 2 s, version enregistrée, demande effacée si à jour"
  );
  res = await admin7.request("GET", "/api/workers");
  view7 = res.data?.workers?.find((w) => w.id === workerId7);
  check(
    view7?.version === pkgInfo.version && view7?.updateRequested === false && view7?.updateAvailable === false,
    "Worker à jour : version affichée, aucune mise à jour en attente"
  );
  res = await admin7.request("POST", "/api/workers/update", { json: { id: workerId7 } });
  hb7 = await workerApi7(token7, "/api/workers/heartbeat", {
    body: { name: "Worker maj", concurrency: 1, version: "aaaaaaaaaaaa" },
  });
  check(
    hb7.status === 200 && hb7.data?.update?.requested === true && hb7.data?.update?.version === pkgInfo.version,
    "Ancienne version (empreinte différente) : mise à jour proposée au prochain contact"
  );
  claim7 = await workerApi7(token7, "/api/workers/claim", {
    body: { name: "Worker maj", concurrency: 1, version: "aaaaaaaaaaaa" },
  });
  check(
    claim7.status === 200 && claim7.data?.job === null && claim7.data?.update?.requested === true,
    "Worker marqué à mettre à jour : aucun nouveau job réservé avant la mise à jour"
  );
  res = await admin7.request("DELETE", `/api/workers/${workerId7}`);
  check(res.status === 200 && res.data?.ok, "Worker « Worker maj » révoqué après les tests de file d'attente");

  // Mise à jour automatique depuis le Dashboard : le worker applique le paquet et redémarre.
  res = await admin7.request("POST", "/api/workers", { json: { name: "Worker auto", concurrency: 1 } });
  const tokenAuto = res.data?.token || "";
  const workerIdAuto = res.data?.worker?.id || "";
  copyWorkerInstall(DIR7_WORKER);
  fs.appendFileSync(path.join(DIR7_WORKER, "lib", "worker-runner.js"), "\n// version de test (avant mise à jour)\n");
  const tamperedVersion = computeInstalledWorkerVersion(DIR7_WORKER);
  check(
    /^[0-9a-f]{12}$/.test(tamperedVersion || "") && tamperedVersion !== pkgInfo.version,
    `Installation locale modifiée : version distincte du paquet (${tamperedVersion})`
  );
  worker7 = await startWorkerProcess(
    DIR7_WORKER,
    {
      WORKER_SERVER_URL: server7.base,
      WORKER_TOKEN: tokenAuto,
      WORKER_NAME: "Worker auto",
      WORKER_CONCURRENCY: "1",
      WORKER_POLL_MS: "300",
      WORKER_HEARTBEAT_MS: "400",
    },
    { root: DIR7_WORKER }
  );
  await waitFor(
    async () => {
      const response = await admin7.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdAuto);
      return view && view.online && view.version === tamperedVersion;
    },
    10_000,
    "connexion du worker local à sa version de test"
  );
  res = await admin7.request("GET", "/api/workers");
  view7 = res.data?.workers?.find((w) => w.id === workerIdAuto);
  check(
    view7?.online && view7?.version === tamperedVersion && view7?.updateAvailable === true &&
      view7?.updateRequested === false,
    "Onglet Workers : version du worker affichée et mise à jour disponible"
  );
  const oldPid = readPidFile(path.join(DIR7_WORKER, "worker.pid"));
  check(Boolean(oldPid) && oldPid === worker7.child.pid, "Worker local : fichier worker.pid écrit avec son PID");
  res = await admin7.request("POST", "/api/workers/update", { json: { id: workerIdAuto } });
  check(res.status === 200 && res.data?.ok, "Dashboard : clic « Mettre à jour » envoyé pour le worker");
  await waitFor(
    async () => {
      const response = await admin7.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdAuto);
      return (
        view && view.online && view.version === pkgInfo.version &&
        view.updateRequested === false && view.updateAvailable === false
      );
    },
    20_000,
    "mise à jour automatique du worker et nouvelle version"
  );
  res = await admin7.request("GET", "/api/workers");
  view7 = res.data?.workers?.find((w) => w.id === workerIdAuto);
  check(
    view7?.version === pkgInfo.version && view7?.updateRequested === false && view7?.updateAvailable === false,
    "Worker mis à jour depuis le Dashboard : nouvelle version renvoyée et demande effacée"
  );
  check(
    fs.readFileSync(path.join(DIR7_WORKER, "lib", "worker-runner.js"), "utf8") ===
      fs.readFileSync(path.join(ROOT, "lib", "worker-runner.js"), "utf8") &&
      computeInstalledWorkerVersion(DIR7_WORKER) === pkgInfo.version,
    "Fichiers du worker remplacés par ceux du paquet vérifié"
  );
  await waitFor(async () => worker7.child.exitCode !== null, 8000, "arrêt de l'ancien processus worker");
  const newPid = readPidFile(path.join(DIR7_WORKER, "worker.pid"));
  check(Boolean(newPid) && newPid !== oldPid, "Worker relancé par la mise à jour avec un nouveau PID");
  await stopPid(newPid);

  // Commande tk update sur une box + cadence lente (heartbeat imposé par le serveur).
  res = await admin7.request("POST", "/api/workers", { json: { name: "Worker box", concurrency: 1 } });
  const tokenBox = res.data?.token || "";
  const workerIdBox = res.data?.worker?.id || "";
  copyWorkerInstall(DIR8_WORKER);
  fs.appendFileSync(path.join(DIR8_WORKER, "lib", "config.js"), "\n// version de test (box)\n");
  const boxVersion = computeInstalledWorkerVersion(DIR8_WORKER);
  check(boxVersion !== pkgInfo.version, "Installation box modifiée : version différente du paquet");
  const tkBin = path.join(DIR8_WORKER, "bin", "tk.mjs");
  check((fs.statSync(tkBin).mode & 0o111) !== 0, "Commande tk : fichier exécutable installé dans bin/");
  const boxEnv = makeWorkerEnv(DIR8_WORKER, {
    WORKER_SERVER_URL: server7.base,
    WORKER_TOKEN: tokenBox,
    WORKER_NAME: "Worker box",
    WORKER_CONCURRENCY: "1",
    WORKER_POLL_MS: "2000",
  });
  const tkHelp = await runCommand(process.execPath, [tkBin, "help"], { cwd: DIR8_WORKER, env: boxEnv });
  check(tkHelp.status === 0 && /tk update/.test(tkHelp.output), "Commande tk : aide disponible");
  const tkVersion = await runCommand(process.execPath, [tkBin, "version"], { cwd: DIR8_WORKER, env: boxEnv });
  check(tkVersion.status === 0 && tkVersion.output.includes(boxVersion), "Commande tk : version installée affichée");
  worker8 = await startWorkerProcess(
    DIR8_WORKER,
    {
      WORKER_SERVER_URL: server7.base,
      WORKER_TOKEN: tokenBox,
      WORKER_NAME: "Worker box",
      WORKER_CONCURRENCY: "1",
      WORKER_POLL_MS: "2000",
    },
    { root: DIR8_WORKER }
  );
  await waitFor(
    async () => {
      const response = await admin7.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdBox);
      return view && view.online && view.version === boxVersion;
    },
    10_000,
    "connexion du worker box à cadence lente"
  );
  await sleep(6800);
  res = await admin7.request("GET", "/api/workers");
  view7 = res.data?.workers?.find((w) => w.id === workerIdBox);
  check(view7?.online === true, "Cadence lente : le worker qui contacte toutes les 2 s reste vu en ligne");

  const cliUpdate = await runCommand(process.execPath, [tkBin, "update"], {
    cwd: DIR8_WORKER,
    env: boxEnv,
  });
  check(
    cliUpdate.status === 0 && /Mise à jour du worker/.test(cliUpdate.output) &&
      cliUpdate.output.includes(pkgInfo.version),
    "tk update : télécharge, vérifie et applique le paquet depuis le Dashboard"
  );
  check(
    computeInstalledWorkerVersion(DIR8_WORKER) === pkgInfo.version &&
      fs.readFileSync(path.join(DIR8_WORKER, "lib", "config.js"), "utf8") ===
        fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8"),
    "tk update : fichiers installés remplacés par la version du paquet"
  );
  await waitFor(async () => worker8.child.exitCode !== null, 8000, "arrêt de l'ancien worker box par tk update");
  let boxNewPid = null;
  await waitFor(
    async () => {
      const pid = readPidFile(path.join(DIR8_WORKER, "worker.pid"));
      boxNewPid = pid;
      return Boolean(pid) && pid !== worker8.child.pid;
    },
    8000,
    "nouveau PID du worker box après tk update"
  );
  check(Boolean(boxNewPid) && boxNewPid !== worker8.child.pid, "tk update : worker relancé avec un nouveau PID");
  await waitFor(
    async () => {
      const response = await admin7.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdBox);
      return view && view.online && view.version === pkgInfo.version;
    },
    15_000,
    "nouvelle version du worker box visible après tk update"
  );
  check(true, "Worker relancé par tk update : nouvelle version visible dans l'onglet Workers");
  const cliAgain = await runCommand(process.execPath, [tkBin, "update"], {
    cwd: DIR8_WORKER,
    env: boxEnv,
  });
  check(cliAgain.status === 0 && /déjà à jour/i.test(cliAgain.output), "tk update : deuxième lancement indique déjà à jour");

  // Fenêtre en ligne : toujours en ligne avant le bail, hors ligne à son expiration.
  const stoppedAt = Date.now();
  await stopPid(boxNewPid);
  await sleep(3300);
  res = await admin7.request("GET", "/api/workers");
  view7 = res.data?.workers?.find((w) => w.id === workerIdBox);
  check(view7?.online === true, "Fenêtre en ligne : worker encore vu en ligne juste après son arrêt");
  await waitFor(
    async () => {
      const response = await admin7.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdBox);
      return view && view.online === false && view.status === "offline";
    },
    4500,
    "passage hors ligne à l'expiration du bail"
  );
  check(
    Date.now() - stoppedAt < 10_000,
    "Fenêtre en ligne plafonnée au bail : worker arrêté vu hors ligne en moins de 10 s"
  );

  const workersUiJs7 = fs.readFileSync(path.join(ROOT, "public", "js", "workers.js"), "utf8");
  const indexHtml7 = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  check(
    /\/api\/workers\/update/.test(workersUiJs7) && /data-action="update"/.test(workersUiJs7) &&
      /worker-version/.test(workersUiJs7) &&
      /id="workersUpdateAll"/.test(indexHtml7),
    "Onglet Workers : version par worker, bouton Mettre à jour et Tout mettre à jour"
  );
  const installScript7 = fs.readFileSync(path.join(ROOT, "scripts", "install-tk.sh"), "utf8");
  const pkgJson7 = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  check(
    /ln -sfn/.test(installScript7) && /tk\.mjs/.test(installScript7) && pkgJson7.bin?.tk === "./bin/tk.mjs",
    "Installation de tk : bin npm et script d'installation dans le PATH"
  );

  console.log("7h. Sauvegarde Dropbox de la configuration des workers et restauration automatique");
  const callWorkerApi = async (base, authToken, pathname, { method = "POST", body } = {}) => {
    const headers = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  };
  const readRemoteWorkerState = async () => {
    const zip = await mockDownload("/tk-cdn/tkcdn-state.zip");
    const entries = readZip(zip, { maxEntries: 400, maxBytes: 60 * 1024 * 1024 });
    const map = new Map(entries.map((entry) => [entry.name, entry.data]));
    const workersData = map.get("workers.json");
    return {
      map,
      raw: workersData ? workersData.toString("utf8") : "",
      parsed: workersData ? JSON.parse(workersData.toString("utf8")) : null,
      manifest: map.has("manifest.json") ? JSON.parse(map.get("manifest.json").toString("utf8")) : null,
    };
  };
  const expectedHashBox = crypto.createHash("sha256").update(tokenBox).digest("hex");
  await waitFor(
    async () => {
      try {
        const remote = await readRemoteWorkerState();
        return Boolean(remote.parsed?.workers?.some((w) => w.id === workerIdBox));
      } catch {
        return false;
      }
    },
    20_000,
    "sauvegarde Dropbox immédiate de workers.json après changement"
  );
  const remoteAfterCreate = await readRemoteWorkerState();
  const remoteBox = remoteAfterCreate.parsed?.workers?.find((w) => w.id === workerIdBox);
  check(
    remoteAfterCreate.map.has("workers.json") &&
      remoteBox?.tokenHash === expectedHashBox &&
      remoteBox?.name === "Worker box",
    "Sauvegarde Dropbox : workers.json contient le worker avec l'empreinte SHA-256 de son jeton"
  );
  check(
    remoteAfterCreate.raw.length > 0 &&
      !remoteAfterCreate.raw.includes(tokenBox) &&
      !remoteAfterCreate.raw.includes(tokenAuto),
    "Sauvegarde Dropbox : aucun jeton worker en clair dans workers.json"
  );
  check(
    Number(remoteAfterCreate.manifest?.workers) === remoteAfterCreate.parsed.workers.length &&
      remoteAfterCreate.parsed.workers.length >= 1,
    "Sauvegarde Dropbox : manifest.json compte les workers sauvegardés"
  );

  res = await admin7.request("POST", "/api/workers/update", { json: { id: workerIdBox } });
  check(res.status === 200 && res.data?.ok, "Demande de mise à jour avant contrôle de la sauvegarde immédiate");
  await waitFor(
    async () => {
      const remote = await readRemoteWorkerState();
      const entry = remote.parsed?.workers?.find((w) => w.id === workerIdBox);
      return Boolean(entry && Number(entry.updateRequestedAt) > 0);
    },
    15_000,
    "sauvegarde immédiate après demande de mise à jour"
  );
  check(true, "Changement de configuration worker (mise à jour demandée) sauvegardé immédiatement");
  let hbClear = await workerApi7(tokenBox, "/api/workers/heartbeat", {
    body: { name: "Worker box", concurrency: 1, version: pkgInfo.version },
  });
  check(
    hbClear.status === 200 && hbClear.data?.worker?.version === pkgInfo.version,
    "Heartbeat du worker avec sa version à jour accepté"
  );
  await waitFor(
    async () => {
      const remote = await readRemoteWorkerState();
      const entry = remote.parsed?.workers?.find((w) => w.id === workerIdBox);
      return Boolean(entry && !entry.updateRequestedAt);
    },
    15_000,
    "sauvegarde immédiate après effacement de la demande de mise à jour"
  );
  check(true, "Changement de configuration worker (demande effacée) sauvegardé immédiatement");

  // Nouveau serveur sans aucune donnée locale : restauration automatique au démarrage.
  check(
    !fs.existsSync(path.join(DIR8, "data", "workers.json")),
    "Serveur 8 : aucune configuration locale des workers avant démarrage"
  );
  server8 = await startServer(DIR8, 3318);
  const admin8 = makeClient(server8.base);
  eq((await admin8.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 8 (sans données locales)");
  const restoredStorePath = path.join(DIR8, "data", "workers.json");
  check(fs.existsSync(restoredStorePath), "Serveur 8 : workers.json restauré automatiquement au démarrage");
  if (fs.existsSync(restoredStorePath)) {
    eq(
      (fs.statSync(restoredStorePath).mode & 0o777).toString(8),
      "600",
      "Serveur 8 : workers.json restauré avec droits 600"
    );
  }
  const restoredRaw = fs.existsSync(restoredStorePath) ? fs.readFileSync(restoredStorePath, "utf8") : "";
  const restoredStored = restoredRaw ? JSON.parse(restoredRaw) : { workers: [] };
  check(
    restoredStored.workers.some((w) => w.id === workerIdBox && w.tokenHash === expectedHashBox) &&
      !restoredRaw.includes(tokenBox) &&
      !restoredRaw.includes(tokenAuto),
    "Serveur 8 : worker restauré à l'identique, empreintes seules dans workers.json"
  );
  check(
    server8.logs.join("").includes("configuration des workers restaurée depuis tkcdn-state.zip") &&
      !server8.logs.join("").includes(tokenBox) &&
      !server8.logs.join("").includes(tokenAuto),
    "Serveur 8 : restauration journalisée sans aucun jeton en clair"
  );
  res = await admin8.request("GET", "/api/workers");
  const restoredView8 = res.data?.workers?.find((w) => w.id === workerIdBox);
  check(
    res.status === 200 && restoredView8?.name === "Worker box" && restoredView8?.managed === true,
    "Serveur 8 : worker restauré visible dans l'onglet Workers"
  );
  check(
    !JSON.stringify(res.data).includes(expectedHashBox) && !JSON.stringify(res.data).includes(tokenBox),
    "Serveur 8 : GET /api/workers n'expose ni jeton ni empreinte"
  );
  const hb8 = await callWorkerApi(server8.base, tokenBox, "/api/workers/heartbeat", {
    body: { name: "Worker box", concurrency: 1, version: pkgInfo.version },
  });
  check(
    hb8.status === 200 && hb8.data?.ok && hb8.data?.worker?.id === workerIdBox,
    "Serveur 8 : jeton habituel du worker accepté après restauration (heartbeat 200)"
  );

  // Création d'un worker sur le serveur 8 : le nouveau workers.json part sur Dropbox sans clic manuel.
  res = await admin8.request("POST", "/api/workers", { json: { name: "Worker neuf", concurrency: 1 } });
  const tokenFresh = res.data?.token || "";
  const workerIdFresh = res.data?.worker?.id || "";
  check(res.status === 201 && Boolean(tokenFresh) && UUID_RE_TEST(workerIdFresh), "Serveur 8 : création d'un nouveau worker dédié");
  const expectedHashFresh = crypto.createHash("sha256").update(tokenFresh).digest("hex");
  await waitFor(
    async () => {
      const remote = await readRemoteWorkerState();
      return Boolean(remote.parsed?.workers?.some((w) => w.id === workerIdFresh));
    },
    15_000,
    "sauvegarde Dropbox immédiate après création d'un worker"
  );
  const remoteAfterFresh = await readRemoteWorkerState();
  const remoteFresh = remoteAfterFresh.parsed?.workers?.find((w) => w.id === workerIdFresh);
  check(
    remoteFresh?.tokenHash === expectedHashFresh &&
      remoteFresh?.name === "Worker neuf" &&
      remoteAfterFresh.raw.includes(expectedHashBox) &&
      !remoteAfterFresh.raw.includes(tokenFresh) &&
      !remoteAfterFresh.raw.includes(tokenBox),
    "Sauvegarde immédiate : nouveau worker et son empreinte sur Dropbox, jetons absents, ancien worker conservé"
  );

  // Restauration manuelle admin : la configuration des workers fait partie de l'état restauré.
  res = await admin8.request("POST", "/api/contents/backup/restore");
  check(
    res.status === 200 && res.data?.ok &&
      res.data?.stateRestored?.workers === remoteAfterFresh.parsed.workers.length,
    `Restauration manuelle : configuration des workers restaurée (${res.data?.stateRestored?.workers ?? "absent"})`
  );
  const hbManual = await callWorkerApi(server8.base, tokenFresh, "/api/workers/heartbeat", {
    body: { name: "Worker neuf", concurrency: 1 },
  });
  check(hbManual.status === 200, "Restauration manuelle : le jeton du worker restauré reste accepté");
  await stopServer(server8);
  server8 = null;

  // Deuxième nouveau serveur : les deux workers restaurés fonctionnent avec leurs jetons habituels.
  check(
    !fs.existsSync(path.join(DIR9, "data", "workers.json")),
    "Serveur 9 : aucune configuration locale des workers avant démarrage"
  );
  server9 = await startServer(DIR9, 3319);
  const admin9 = makeClient(server9.base);
  eq((await admin9.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 9 (nouveau serveur)");
  const hbOld = await callWorkerApi(server9.base, tokenBox, "/api/workers/heartbeat", {
    body: { name: "Worker box", concurrency: 1 },
  });
  const hbNew = await callWorkerApi(server9.base, tokenFresh, "/api/workers/heartbeat", {
    body: { name: "Worker neuf", concurrency: 1 },
  });
  check(
    hbOld.status === 200 && hbNew.status === 200,
    "Nouveau serveur : les jetons restaurés depuis Dropbox sont acceptés sans recréer les workers"
  );
  res = await admin9.request("GET", "/api/workers");
  const view9Workers = (res.data?.workers || []).filter((w) =>
    [workerIdBox, workerIdFresh].includes(w.id)
  );
  check(
    view9Workers.length === 2 && view9Workers.every((w) => w.online),
    "Nouveau serveur : les deux workers restaurés sont visibles et en ligne"
  );
  check(
    server9.logs.join("").includes("configuration des workers restaurée depuis tkcdn-state.zip") &&
      !server9.logs.join("").includes(tokenBox) &&
      !server9.logs.join("").includes(tokenFresh),
    "Nouveau serveur : restauration journalisée sans aucun jeton en clair"
  );
  check(
    (fs.statSync(path.join(DIR9, "data", "workers.json")).mode & 0o777).toString(8) === "600",
    "Nouveau serveur : workers.json restauré avec droits 600"
  );

  // Révocation : sauvegarde immédiate, puis restauration sur un serveur qui a perdu workers.json.
  res = await admin9.request("DELETE", `/api/workers/${workerIdFresh}`);
  check(res.status === 200 && res.data?.ok, "Révocation du nouveau worker sur le serveur 9");
  await waitFor(
    async () => {
      const remote = await readRemoteWorkerState();
      return (
        Boolean(remote.parsed?.workers?.some((w) => w.id === workerIdBox)) &&
        !remote.parsed?.workers?.some((w) => w.id === workerIdFresh)
      );
    },
    15_000,
    "sauvegarde Dropbox immédiate après révocation"
  );
  const remoteAfterRevoke = await readRemoteWorkerState();
  check(
    !remoteAfterRevoke.raw.includes(expectedHashFresh) && remoteAfterRevoke.raw.includes(expectedHashBox),
    "Sauvegarde immédiate : worker révoqué retiré de workers.json, autre worker conservé"
  );
  await stopServer(server9);
  server9 = null;
  fs.rmSync(path.join(DIR9, "data", "workers.json"), { force: true });
  server9 = await startServer(DIR9, 3319);
  const admin9b = makeClient(server9.base);
  eq((await admin9b.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Reconnexion admin sur le serveur 9 redémarré sans workers.json");
  const hbRevoked = await callWorkerApi(server9.base, tokenFresh, "/api/workers/heartbeat", {
    body: { name: "Worker neuf", concurrency: 1 },
  });
  const hbKept = await callWorkerApi(server9.base, tokenBox, "/api/workers/heartbeat", {
    body: { name: "Worker box", concurrency: 1 },
  });
  check(
    hbRevoked.status === 401 && hbKept.status === 200,
    "Après restauration : jeton du worker révoqué refusé (401), jeton de l'autre worker accepté (200)"
  );
  const restoredAgainRaw = fs.readFileSync(path.join(DIR9, "data", "workers.json"), "utf8");
  check(
    restoredAgainRaw.includes(expectedHashBox) &&
      !restoredAgainRaw.includes(expectedHashFresh) &&
      !restoredAgainRaw.includes(tokenBox) &&
      !restoredAgainRaw.includes(tokenFresh),
    "Après restauration : workers.json local réécrit avec le seul worker conservé (empreintes seulement)"
  );
  await stopServer(server9);
  server9 = null;

  console.log("7i. Boutons Tout envoyer et Tout récupérer de l'onglet Workers");
  res = await admin7.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.backupConfigured === true && res.data?.publisherConfigured === true,
    "GET /api/workers expose l'état Dropbox et TikTok pour les actions de sauvegarde"
  );
  const dir7WorkersCount = JSON.parse(
    fs.readFileSync(path.join(DIR7, "data", "workers.json"), "utf8")
  ).workers.length;
  res = await bob7.request("POST", "/api/backup/save");
  eq(res.status, 403, "Tout envoyer refusé à un compte non-admin (403)");
  res = await bob7.request("POST", "/api/contents/backup/restore");
  eq(res.status, 403, "Tout récupérer refusé à un compte non-admin (403)");

  const beforeSendAll = Date.now();
  res = await admin7.request("POST", "/api/backup/save");
  const sendAllState = res.data?.state || {};
  check(
    res.status === 200 && res.data?.ok && sendAllState.status === "sent" &&
      Number.isFinite(sendAllState.uploadedAt) && sendAllState.uploadedAt >= beforeSendAll - 1000 &&
      sendAllState.path === "/tk-cdn/tkcdn-state.zip" &&
      !sendAllState.error &&
      Number(sendAllState.summary?.workers) === dir7WorkersCount &&
      Number(sendAllState.summary?.users) >= 1,
    "Tout envoyer : sauvegarde complète immédiate de l'état (comptes, médias, workers) avec date"
  );
  const remoteAfterSendAll = await readRemoteWorkerState();
  check(
    remoteAfterSendAll.parsed?.workers?.length === dir7WorkersCount &&
      !remoteAfterSendAll.raw.includes(tokenBox) &&
      !remoteAfterSendAll.raw.includes(tokenAuto),
    "Tout envoyer : workers.json présent dans tkcdn-state.zip, empreintes seulement"
  );

  await mockConfig({ dropboxFail: true });
  res = await admin7.request("POST", "/api/backup/save");
  check(
    res.status >= 500 && /sauvegarde/i.test(res.data?.error || "") && !/Dropbox|TikTok/i.test(res.data?.error || ""),
    "Tout envoyer : erreur générique si la sauvegarde en ligne échoue"
  );
  res = await admin7.request("POST", "/api/contents/backup/restore");
  check(
    res.status >= 500 && /sauvegarde/i.test(res.data?.error || "") && !/Dropbox|TikTok/i.test(res.data?.error || ""),
    "Tout récupérer : erreur générique si la sauvegarde en ligne échoue"
  );
  await mockConfig({ dropboxFail: false });

  res = await admin7.request("POST", "/api/contents/backup/restore");
  check(
    res.status === 200 && res.data?.ok &&
      res.data?.stateRestored?.workers === dir7WorkersCount &&
      Number.isFinite(Number(res.data?.stateRestored?.users)) &&
      Number.isFinite(Number(res.data?.stateRestored?.jobs)) &&
      Array.isArray(res.data?.recovered),
    "Tout récupérer : restauration complète depuis Dropbox (comptes, médias, workers, archives)"
  );

  check(
    !fs.existsSync(path.join(DIR10, "data", "workers.json")),
    "Serveur 10 (sans Dropbox) : aucune configuration locale avant démarrage"
  );
  server10 = await startServer(DIR10, 3320, {
    DROPBOX_APP_KEY: "",
    DROPBOX_APP_SECRET: "",
    DROPBOX_REFRESH_TOKEN: "",
  });
  const admin10 = makeClient(server10.base);
  eq((await admin10.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 10 (sans Dropbox)");
  res = await admin10.request("GET", "/api/workers");
  check(
    res.status === 200 && res.data?.backupConfigured === false,
    "Sans Dropbox : GET /api/workers signale Dropbox non configuré"
  );
  res = await admin10.request("POST", "/api/backup/save");
  check(
    res.status === 503 && /sauvegarde/i.test(res.data?.error || "") && !/Dropbox/i.test(res.data?.error || ""),
    "Tout envoyer sans sauvegarde en ligne : erreur générique (503)"
  );
  res = await admin10.request("POST", "/api/contents/backup/restore");
  check(
    res.status === 503 && /sauvegarde/i.test(res.data?.error || "") && !/Dropbox/i.test(res.data?.error || ""),
    "Tout récupérer sans sauvegarde en ligne : erreur générique (503)"
  );

  const workersUiJs8 = fs.readFileSync(path.join(ROOT, "public", "js", "workers.js"), "utf8");
  const indexHtml8 = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const uiCss8 = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
  check(
    /id="workersOnlineBackup"[^>]*>Tout envoyer</.test(indexHtml8) &&
      /id="workersOnlineRestore"[^>]*>Tout récupérer</.test(indexHtml8) &&
      /id="workersOnlineMessage"/.test(indexHtml8) &&
      /id="workerOnlineRestoreDialog"/.test(indexHtml8) &&
      /comptes, dossiers et médias/.test(indexHtml8) &&
      /configuration des workers/.test(indexHtml8) &&
      /workers-backup/.test(uiCss8) && /\.callout\.info/.test(uiCss8),
    "Onglet Workers : boutons Tout envoyer et Tout récupérer, zone de résultat et dialogue de confirmation"
  );
  check(
    /fetch\("\/api\/backup\/save", \{ method: "POST" \}\)/.test(workersUiJs8) &&
      /fetch\("\/api\/contents\/backup\/restore", \{ method: "POST" \}\)/.test(workersUiJs8) &&
      /backupRestoreBtn\?\.addEventListener\("click", \(\) => openBackupRestoreDialog\(\)\)/.test(workersUiJs8) &&
      /backupRestoreDialog\?\.showModal\(\)/.test(workersUiJs8) &&
      /backupRestoreOk\?\.addEventListener\("click", \(\) => restoreAllFromBackup\(\)\)/.test(workersUiJs8),
    "Onglet Workers : confirmation obligatoire avant Tout récupérer, appels aux API existantes"
  );
  const restoreBtnBlock = (workersUiJs8.match(/function openBackupRestoreDialog\(\)[\s\S]*?\n  \}/) || [""])[0];
  check(
    /showModal\(\)/.test(restoreBtnBlock) && !/fetch\(/.test(restoreBtnBlock),
    "Onglet Workers : le clic sur Tout récupérer ouvre la confirmation sans lancer la restauration"
  );
  check(
    /Tout envoyé dans la sauvegarde en ligne le/.test(workersUiJs8) &&
      /Tout récupéré depuis la sauvegarde en ligne le/.test(workersUiJs8) &&
      /dateTimeFmt/.test(workersUiJs8) &&
      /BACKUP_NOT_CONFIGURED/.test(workersUiJs8) &&
      /sauvegarde en ligne n'est pas configurée sur ce serveur/.test(workersUiJs8) &&
      /workers : \$\{Number\(restored\.workers\) \|\| 0\}/.test(workersUiJs8) &&
      /Number\(summary\.workers\)/.test(workersUiJs8),
    "Onglet Workers : résultat daté, compteur de workers restaurés et erreur si Dropbox n'est pas configuré"
  );
  }

  console.log("7j. Le worker lit son fichier .env (dossier du script, shell prioritaire)");
  const parsedEnvTest = parseEnvContent(
    '# commentaire\nA=simple\nB="avec espaces et # dièse"\nC=\'guillemets simples\'\nexport D=exporte\nE=valeur # commentaire de fin\n\n'
  );
  check(
    parsedEnvTest.A === "simple" &&
      parsedEnvTest.B === "avec espaces et # dièse" &&
      parsedEnvTest.C === "guillemets simples" &&
      parsedEnvTest.D === "exporte" &&
      parsedEnvTest.E === "valeur",
    "Analyseur .env local : guillemets, commentaires, lignes vides et export"
  );
  const admin7env = makeClient(server7.base);
  eq((await admin7env.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 7 pour le test du fichier .env");
  res = await admin7env.request("POST", "/api/workers", { json: { name: "Worker env fichier", concurrency: 1 } });
  const tokenEnvFile = res.data?.token || "";
  const workerIdEnvFile = res.data?.worker?.id || "";
  check(
    res.status === 201 && Boolean(tokenEnvFile) && UUID_RE_TEST(workerIdEnvFile),
    "Worker dédié créé pour le test du fichier .env"
  );
  copyWorkerInstall(DIR11_WORKER);
  const workerDataDir11 = path.join(FULL_DIR, "worker11-data");
  const workerDataDir11Shell = path.join(FULL_DIR, "worker11-data-shell");
  const workerDataDir11Url = path.join(FULL_DIR, "worker11-data-url");
  fs.writeFileSync(
    path.join(DIR11_WORKER, ".env"),
    [
      "# configuration locale du worker",
      `WORKER_SERVER_URL=${server7.base}`,
      `WORKER_TOKEN=${tokenEnvFile}`,
      'WORKER_NAME="Worker env fichier"',
      "export WORKER_CONCURRENCY=1",
      "WORKER_POLL_MS=300",
      "WORKER_HEARTBEAT_MS=400",
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  const workerEnvWithoutFileVars = (dir) => {
    const env = makeWorkerEnv(dir);
    for (const key of [
      "WORKER_SERVER_URL",
      "WORKER_TOKEN",
      "WORKER_NAME",
      "WORKER_CONCURRENCY",
      "WORKER_POLL_MS",
      "WORKER_HEARTBEAT_MS",
    ]) {
      delete env[key];
    }
    return env;
  };
  const spawnEnvWorker = (env, cwd = FULL_DIR) => {
    const child = spawn(
      process.execPath,
      ["--import", path.join(ROOT, "tests/full/hook.mjs"), path.join(DIR11_WORKER, "worker.js")],
      { cwd, env, stdio: ["ignore", "pipe", "pipe"] }
    );
    const logs = [];
    child.stdout.on("data", (d) => logs.push(d.toString()));
    child.stderr.on("data", (d) => logs.push(d.toString()));
    return { child, logs, output: () => logs.join("") };
  };
  // 1) Variables absentes du shell : tout vient du .env, lancé hors du dossier du worker.
  worker11 = spawnEnvWorker(workerEnvWithoutFileVars(workerDataDir11));
  await waitFor(
    async () => worker11.child.exitCode === null && worker11.output().includes("prêt"),
    15_000,
    "démarrage du worker avec fichier .env"
  );
  check(
    worker11.output().includes("[worker] fichier .env chargé") &&
      worker11.output().includes(`serveur ${server7.base}`) &&
      worker11.output().includes("« Worker env fichier »"),
    "Worker lancé hors de son dossier : WORKER_SERVER_URL, WORKER_TOKEN et WORKER_NAME lus dans .env"
  );
  await waitFor(
    async () => {
      const response = await admin7env.request("GET", "/api/workers");
      const view = response.data?.workers?.find((w) => w.id === workerIdEnvFile);
      return view && view.online;
    },
    10_000,
    "connexion du worker configuré par .env"
  );
  check(true, "Worker configuré par .env reconnu en ligne par le Dashboard");
  // 2) Variables déjà dans l'environnement : elles priment sur le .env.
  worker11Shell = spawnEnvWorker({
    ...workerEnvWithoutFileVars(workerDataDir11Shell),
    WORKER_SERVER_URL: server7.base,
    WORKER_TOKEN: "jeton-du-shell-invalide",
    WORKER_NAME: "Worker env shell",
  });
  await waitFor(
    async () =>
      worker11Shell.child.exitCode !== null || worker11Shell.output().includes("Jeton refusé"),
    15_000,
    "worker avec variables d'environnement prioritaires"
  );
  check(
    worker11Shell.output().includes("« Worker env shell »") &&
      worker11Shell.output().includes(`serveur ${server7.base}`) &&
      worker11Shell.output().includes("Jeton refusé") &&
      !worker11Shell.output().includes("« Worker env fichier »"),
    "Priorité à l'environnement : WORKER_NAME et WORKER_TOKEN du shell priment sur .env"
  );
  await stopProcess(worker11Shell.child);
  worker11Url = spawnEnvWorker({
    ...workerEnvWithoutFileVars(workerDataDir11Url),
    WORKER_SERVER_URL: "http://127.0.0.1:9",
  });
  await waitFor(
    async () => worker11Url.child.exitCode !== null || worker11Url.output().includes("prêt"),
    15_000,
    "worker avec WORKER_SERVER_URL prioritaire"
  );
  check(
    worker11Url.output().includes("serveur http://127.0.0.1:9") &&
      !worker11Url.output().includes(`serveur ${server7.base}`),
    "Priorité à l'environnement : WORKER_SERVER_URL du shell prime sur .env"
  );
  await stopProcess(worker11Url.child);
  // 3) La commande tk lit le même .env (sans variables dans l'environnement).
  const tkEnvFileOnly = workerEnvWithoutFileVars(path.join(FULL_DIR, "worker11-tk-data"));
  const tkEnvOnly = await runCommand(
    process.execPath,
    [path.join(DIR11_WORKER, "bin", "tk.mjs"), "update"],
    { cwd: FULL_DIR, env: tkEnvFileOnly }
  );
  check(
    tkEnvOnly.status === 0 && /déjà à jour/i.test(tkEnvOnly.output) &&
      tkEnvOnly.output.includes(computeInstalledWorkerVersion(DIR11_WORKER)),
    "tk update lit WORKER_SERVER_URL et WORKER_TOKEN dans le .env du dossier du worker"
  );
  const tkEnvPriority = await runCommand(
    process.execPath,
    [path.join(DIR11_WORKER, "bin", "tk.mjs"), "update"],
    { cwd: FULL_DIR, env: { ...tkEnvFileOnly, WORKER_TOKEN: "jeton-du-shell-invalide" } }
  );
  check(
    tkEnvPriority.status !== 0 && /Jeton refusé/i.test(tkEnvPriority.output),
    "tk update : WORKER_TOKEN du shell prioritaire sur le .env"
  );

  console.log("7k. Ordre de priorité des workers : préféré, repli, persistance et nettoyage");
  server12 = await startServer(DIR12, 3321, {
    WORKER_LOCAL: "0",
    WORKER_DISTRIBUTED: "on",
    WORKER_LEASE_SECONDS: "2",
    WORKER_MAX_ATTEMPTS: "2",
    DROPBOX_APP_KEY: "",
    DROPBOX_APP_SECRET: "",
    DROPBOX_REFRESH_TOKEN: "",
  });
  createUserInDir(DIR12, BOB_USER, BOB_PASS);
  const admin12 = makeClient(server12.base);
  const bob12 = makeClient(server12.base);
  const anon12 = makeClient(server12.base);
  eq((await admin12.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 12 (priorité des workers)");
  eq((await bob12.login(BOB_USER, BOB_PASS)).status, 200, "Connexion de bob sur le serveur 12 (priorité des workers)");
  let res12 = await admin12.request("POST", "/api/workers", { json: { name: "Worker alpha", concurrency: 2 } });
  const tokenAlpha = res12.data?.token || "";
  const workerIdAlpha = res12.data?.worker?.id || "";
  check(res12.status === 201 && Boolean(tokenAlpha) && UUID_RE_TEST(workerIdAlpha), "Création du worker alpha (2 jobs simultanés)");
  res12 = await admin12.request("POST", "/api/workers", { json: { name: "Worker beta", concurrency: 1 } });
  const tokenBeta = res12.data?.token || "";
  const workerIdBeta = res12.data?.worker?.id || "";
  check(res12.status === 201 && Boolean(tokenBeta) && UUID_RE_TEST(workerIdBeta), "Création du worker beta (1 job simultané)");
  res12 = await admin12.request("GET", "/api/workers");
  const viewAlpha12 = res12.data?.workers?.find((worker) => worker.id === workerIdAlpha);
  const viewBeta12 = res12.data?.workers?.find((worker) => worker.id === workerIdBeta);
  check(
    res12.status === 200 &&
      Array.isArray(res12.data?.priority) &&
      res12.data.priority[0] === workerIdAlpha &&
      res12.data.priority[1] === workerIdBeta &&
      res12.data.preferredWorkerId === workerIdAlpha &&
      viewAlpha12?.priorityRank === 1 && viewAlpha12?.preferred === true &&
      viewBeta12?.priorityRank === 2 && viewBeta12?.preferred === false,
    "Ordre de priorité par défaut : workers dédiés classés dans leur ordre de création"
  );
  check(
    !res12.data.priority.includes("local") &&
      res12.data.workers.find((worker) => worker.source === "local")?.priorityRank === null,
    "Le serveur principal (worker local) n'entre pas dans l'ordre de priorité"
  );
  eq(
    (await anon12.request("POST", "/api/workers/priority", { json: { order: [workerIdBeta, workerIdAlpha] } })).status,
    401,
    "POST /api/workers/priority sans session refusé (401)"
  );
  eq(
    (await bob12.request("POST", "/api/workers/priority", { json: { order: [workerIdBeta, workerIdAlpha] } })).status,
    403,
    "POST /api/workers/priority refusé à un compte non-admin (403)"
  );
  eq(
    (await admin12.request("POST", "/api/workers/priority", { json: { order: "pas-une-liste" } })).status,
    400,
    "Ordre de priorité invalide refusé (400)"
  );
  eq(
    (await admin12.request("POST", "/api/workers/priority", { json: { order: ["local", workerIdAlpha] } })).status,
    400,
    "Worker local refusé dans l'ordre de priorité (400)"
  );
  res12 = await admin12.request("POST", "/api/workers/priority", { json: { order: [workerIdBeta, workerIdAlpha] } });
  check(
    res12.status === 200 && res12.data?.ok &&
      res12.data?.priority?.[0] === workerIdBeta && res12.data?.priority?.[1] === workerIdAlpha,
    "Worker beta désigné comme worker préféré (\"Préféré\" / montée dans l'ordre)"
  );
  res12 = await admin12.request("GET", "/api/workers");
  const externalOrder12 = (res12.data?.workers || [])
    .filter((worker) => worker.source !== "local")
    .map((worker) => worker.id);
  check(
    res12.data?.priority?.[0] === workerIdBeta &&
      res12.data?.preferredWorkerId === workerIdBeta &&
      res12.data.workers.find((worker) => worker.id === workerIdBeta)?.preferred === true &&
      res12.data.workers.find((worker) => worker.id === workerIdAlpha)?.priorityRank === 2 &&
      externalOrder12[0] === workerIdBeta && externalOrder12[1] === workerIdAlpha,
    "Interface admin : ordre de priorité, préféré et rangs exposés, workers triés par priorité"
  );
  const store12 = JSON.parse(fs.readFileSync(path.join(DIR12, "data", "workers.json"), "utf8"));
  check(
    Array.isArray(store12.priority) &&
      store12.priority[0] === workerIdBeta && store12.priority[1] === workerIdAlpha,
    "Ordre de priorité enregistré dans workers.json"
  );
  const workerApi12 = async (authToken, pathname, body) => {
    const response = await fetch(`${server12.base}${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  };
  await workerApi12(tokenAlpha, "/api/workers/heartbeat", { name: "Worker alpha", concurrency: 2 });
  await workerApi12(tokenBeta, "/api/workers/heartbeat", { name: "Worker beta", concurrency: 1 });
  const upPriority1 = startUploadRequest(admin12, server12.base, samplePath, "Priorite job 1.mp4", 2);
  const jobPriority1 = upPriority1.id;
  await waitRelayQueued(admin12, jobPriority1);
  check(true, "Job 1 mis en file pour le test de priorité");
  let claim12 = await workerApi12(tokenAlpha, "/api/workers/claim", { name: "Worker alpha", concurrency: 2 });
  check(
    claim12.status === 200 && claim12.data?.job === null,
    "Worker moins prioritaire : aucun job tant que le worker préféré est en ligne et disponible"
  );
  res12 = await admin12.request("GET", `/api/jobs/${jobPriority1}`);
  check(res12.data?.status === "queued", "Le job reste en attente pour le worker préféré");
  const claimBeta = await workerApi12(tokenBeta, "/api/workers/claim", { name: "Worker beta", concurrency: 1 });
  const leaseBeta1 = claimBeta.data?.job?.leaseId || "";
  check(
    claimBeta.status === 200 && claimBeta.data?.job?.id === jobPriority1 &&
      Boolean(claimBeta.data?.job?.leaseId),
    "Worker préféré : reçoit le job en premier"
  );
  const sourcePriority1 = await downloadRelaySource(server12.base, tokenBeta, jobPriority1, leaseBeta1);
  const upPriority1Done = await upPriority1.promise;
  check(
    sourcePriority1.status === 200 && upPriority1Done.status === 202 && upPriority1Done.data?.jobId === jobPriority1,
    "Job 1 relayé en flux au worker préféré (202 après transmission)"
  );
  const upPriority2 = startUploadRequest(admin12, server12.base, samplePath, "Priorite job 2.mp4", 2);
  const jobPriority2 = upPriority2.id;
  await waitRelayQueued(admin12, jobPriority2);
  const claimAlpha2 = await workerApi12(tokenAlpha, "/api/workers/claim", { name: "Worker alpha", concurrency: 2 });
  const leaseAlpha2 = claimAlpha2.data?.job?.leaseId || "";
  check(
    claimAlpha2.status === 200 && claimAlpha2.data?.job?.id === jobPriority2,
    "Worker préféré saturé (concurrence atteinte) : le job passe au worker suivant"
  );
  await downloadRelaySource(server12.base, tokenAlpha, jobPriority2, leaseAlpha2);
  await upPriority2.promise;
  await workerApi12(tokenBeta, `/api/workers/jobs/${jobPriority1}/fail`, {
    leaseId: leaseBeta1,
    error: "Test priorité : job libéré.",
    retryable: false,
  });
  await workerApi12(tokenAlpha, `/api/workers/jobs/${jobPriority2}/fail`, {
    leaseId: leaseAlpha2,
    error: "Test priorité : job libéré.",
    retryable: false,
  });
  const upPriority3 = startUploadRequest(admin12, server12.base, samplePath, "Priorite job 3.mp4", 2);
  const jobPriority3 = upPriority3.id;
  await waitRelayQueued(admin12, jobPriority3);
  await sleep(2300);
  await workerApi12(tokenAlpha, "/api/workers/heartbeat", { name: "Worker alpha", concurrency: 2 });
  const claimOffline = await workerApi12(tokenAlpha, "/api/workers/claim", { name: "Worker alpha", concurrency: 2 });
  check(
    claimOffline.status === 200 && claimOffline.data?.job?.id === jobPriority3,
    "Worker préféré hors ligne : le job va au worker suivant dans la liste"
  );
  const leaseAlpha3 = claimOffline.data?.job?.leaseId || "";
  await downloadRelaySource(server12.base, tokenAlpha, jobPriority3, leaseAlpha3);
  await upPriority3.promise;
  const workersUiJs9 = fs.readFileSync(path.join(ROOT, "public", "js", "workers.js"), "utf8");
  const indexHtml9 = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const uiCss9 = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
  check(
    /\/api\/workers\/priority/.test(workersUiJs9) &&
      /data-action="priority-up"/.test(workersUiJs9) &&
      /data-action="priority-down"/.test(workersUiJs9) &&
      /data-action="priority-preferred"/.test(workersUiJs9) &&
      /currentPriorityOrder/.test(workersUiJs9),
    "Onglet Workers : boutons monter, descendre et Préféré reliés à /api/workers/priority"
  );
  check(
    /workers-priority-note/.test(indexHtml9) && /Ordre de priorité/.test(indexHtml9) &&
      /\.worker-priority-tag/.test(uiCss9) && /\.worker-priority-controls/.test(uiCss9),
    "Onglet Workers : note d'ordre de priorité et badges de priorité stylés"
  );
  await stopServer(server12);
  server12 = null;
  server12 = await startServer(DIR12, 3321, {
    WORKER_LOCAL: "0",
    WORKER_DISTRIBUTED: "on",
    WORKER_LEASE_SECONDS: "2",
    WORKER_MAX_ATTEMPTS: "2",
    DROPBOX_APP_KEY: "",
    DROPBOX_APP_SECRET: "",
    DROPBOX_REFRESH_TOKEN: "",
  });
  const admin12b = makeClient(server12.base);
  eq((await admin12b.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Reconnexion admin après redémarrage du serveur 12");
  res12 = await admin12b.request("GET", "/api/workers");
  check(
    res12.status === 200 &&
      res12.data?.priority?.[0] === workerIdBeta &&
      res12.data?.priority?.[1] === workerIdAlpha &&
      res12.data?.preferredWorkerId === workerIdBeta,
    "Redémarrage du serveur : ordre de priorité restauré depuis workers.json"
  );
  res12 = await admin12b.request("DELETE", `/api/workers/${workerIdBeta}`);
  check(res12.status === 200 && res12.data?.ok, "Révocation du worker préféré");
  res12 = await admin12b.request("GET", "/api/workers");
  const storeAfterDelete12 = JSON.parse(fs.readFileSync(path.join(DIR12, "data", "workers.json"), "utf8"));
  check(
    Array.isArray(res12.data?.priority) &&
      res12.data.priority.length === 1 &&
      res12.data.priority[0] === workerIdAlpha &&
      Array.isArray(storeAfterDelete12.priority) &&
      storeAfterDelete12.priority.length === 1 &&
      storeAfterDelete12.priority[0] === workerIdAlpha,
    "Worker révoqué retiré de l'ordre de priorité (workers.json nettoyé)"
  );

  console.log("7l. Ajout d'un média par lien (MP4, M3U8, Referer et Origin)");
  server1 = await startServer(DIR1, 3311);
  eq(
    (await admin1.login(ADMIN_USER, ADMIN_PASS)).status,
    200,
    "Reconnexion admin sur le serveur 1 pour le test par lien"
  );
  const restartContents1 = await admin1.request("GET", "/api/contents");
  const restartContentA1 = (restartContents1.data.contents || []).find((content) => content.id === idA);
  eq(
    restartContentA1?.publicPlayerUrl,
    `/player.html?job=${idA}&t=${tokenA}`,
    "Redémarrage réel du serveur : lien public A inchangé"
  );
  eq(
    fs.readFileSync(path.join(DIR1, "outputs", idA, "public-token"), "utf8").trim(),
    tokenA,
    "Redémarrage réel du serveur : copie du jeton public A conservée"
  );
  await mockConfig({
    tiktokUploadFail: false,
    tiktokListFail: false,
    tiktokDeleteFail: false,
    dropboxFail: false,
    dropboxListFail: false,
    cdnFail: false,
  });
  const REMOTE_PORT = 4598;
  const remoteHlsDir = path.join(FULL_DIR, "remote-hls");
  fs.mkdirSync(remoteHlsDir, { recursive: true });
  const remoteHlsFf = spawnSync(
    FFMPEG,
    [
      "-y", "-v", "error",
      "-i", samplePath,
      "-c", "copy",
      "-hls_time", "1",
      "-hls_playlist_type", "vod",
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", path.join(remoteHlsDir, "seg_%03d.m4s"),
      path.join(remoteHlsDir, "index.m3u8"),
    ],
    { encoding: "utf8" }
  );
  check(
    remoteHlsFf.status === 0 && fs.existsSync(path.join(remoteHlsDir, "index.m3u8")),
    "Playlist HLS de test générée par FFmpeg"
  );
  const remoteHlsVariantDir = path.join(remoteHlsDir, "low");
  fs.rmSync(remoteHlsVariantDir, { recursive: true, force: true });
  fs.mkdirSync(remoteHlsVariantDir, { recursive: true });
  for (const name of fs.readdirSync(remoteHlsDir)) {
    if (name === "low" || name === "master.m3u8") continue;
    fs.copyFileSync(path.join(remoteHlsDir, name), path.join(remoteHlsVariantDir, name));
  }
  const remoteHlsMaster = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nlow/index.m3u8\n";
  // Variante HLS en segments MPEG-TS (.ts), comme les sites de streaming : le
  // binaire ffmpeg-static Linux plantait en SIGSEGV sur ce type d'entrée.
  const remoteHlsTsDir = path.join(FULL_DIR, "remote-hls-ts");
  const remoteHlsTsLowDir = path.join(remoteHlsTsDir, "low");
  fs.rmSync(remoteHlsTsDir, { recursive: true, force: true });
  fs.mkdirSync(remoteHlsTsLowDir, { recursive: true });
  const remoteHlsTsFf = spawnSync(
    FFMPEG,
    [
      "-y", "-v", "error",
      "-i", samplePath,
      "-c", "copy",
      "-hls_time", "1",
      "-hls_playlist_type", "vod",
      "-hls_segment_filename", path.join(remoteHlsTsLowDir, "seg_%03d.ts"),
      path.join(remoteHlsTsLowDir, "index.m3u8"),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, GCONV_PATH: path.dirname(FFMPEG) },
    }
  );
  check(
    remoteHlsTsFf.status === 0 &&
      fs.existsSync(path.join(remoteHlsTsLowDir, "index.m3u8")) &&
      fs.readdirSync(remoteHlsTsLowDir).some((name) => name.endsWith(".ts")),
    "Playlist HLS MPEG-TS (.ts) de test générée par FFmpeg"
  );
  const remoteHlsTsMaster = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nlow/index.m3u8\n";
  const remoteMediaBytesIn = (dir) =>
    fs
      .readdirSync(dir)
      .filter((name) => /\.(mp4|m4s|ts)$/.test(name))
      .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
  const remoteHlsMediaBytes = remoteMediaBytesIn(remoteHlsDir);
  const remoteHlsTsMediaBytes = remoteMediaBytesIn(remoteHlsTsLowDir);
  check(
    remoteHlsMediaBytes > 0 && remoteHlsTsMediaBytes > 0,
    "Playlists HLS de test : octets réels des segments connus pour vérifier la taille enregistrée"
  );
  const remoteAuthLog = [];
  const remoteAuthStats = { missingHeaders: 0 };
  const logRemoteAuth = (kind, req, ok) => {
    remoteAuthLog.push({
      kind,
      path: String(req.url || "").split("?")[0],
      referer: req.headers.referer || null,
      origin: req.headers.origin || null,
      range: req.headers.range || null,
      ok,
    });
    if (!ok) remoteAuthStats.missingHeaders += 1;
  };
  const remoteVideoBytes = fs.readFileSync(samplePath);
  const remoteBigPath = path.join(FULL_DIR, "sample-big-range.mp4");
  const remoteBigFf = spawnSync(
    FFMPEG,
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=8",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p",
      "-movflags", "+faststart", remoteBigPath,
    ],
    { encoding: "utf8" }
  );
  const remoteBigBytes = fs.existsSync(remoteBigPath) ? fs.readFileSync(remoteBigPath) : Buffer.alloc(0);
  check(
    remoteBigFf.status === 0 && remoteBigBytes.length > 700 * 1024,
    "Vidéo de test « gros lien » (plusieurs morceaux Range) générée"
  );
  // MP4 fragmenté à moov vide (duration 0, sans mehd) : sur un flux, FFmpeg
  // n'annonce que la durée du premier fragment (2 s pour 20 s de vidéo), comme
  // la source 4K de 1 h 50 qui annonçait 10,43 s.
  const remoteFragPath = path.join(FULL_DIR, "sample-fragmented.mp4");
  const remoteFragFf = spawnSync(
    FFMPEG,
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=20",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-g", "48", "-pix_fmt", "yuv420p",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      remoteFragPath,
    ],
    { encoding: "utf8" }
  );
  const remoteFragBytes = fs.existsSync(remoteFragPath)
    ? fs.readFileSync(remoteFragPath)
    : Buffer.alloc(0);
  const fragPipeProbe = Buffer.from(
    spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-i", "pipe:0", "-t", "1", "-f", "null", "-"], {
      input: remoteFragBytes,
      encoding: "utf8",
      timeout: 30_000,
    }).stderr || ""
  ).toString("utf8");
  const fragPipeDuration = /Duration:\s*00:00:0(\d\.\d+)/.exec(fragPipeProbe);
  check(
    remoteFragFf.status === 0 &&
      remoteFragBytes.length > 100 * 1024 &&
      mp4DurationStateFromHeader(remoteFragBytes) === "unknown" &&
      mp4DurationStateFromHeader(remoteVideoBytes) === "known" &&
      fragPipeDuration != null &&
      Number(fragPipeDuration[1]) < 5,
    "En-tête MP4 fragmenté sans durée totale détecté (FFmpeg sur pipe n'annonce que le premier fragment) et MP4 faststart reconnu comme fiable"
  );
  const remoteMoovEndPath = path.join(FULL_DIR, "sample-moov-end.mp4");
  const remoteMoovEndFf = spawnSync(
    FFMPEG,
    ["-y", "-v", "error", "-i", samplePath, "-c", "copy", remoteMoovEndPath],
    { encoding: "utf8" }
  );
  const remoteMoovEndBytes = fs.readFileSync(remoteMoovEndPath);
  check(
    remoteMoovEndFf.status === 0 &&
      remoteMoovEndBytes.length > 1000 &&
      remoteMoovEndBytes.indexOf("mdat") < remoteMoovEndBytes.indexOf("moov"),
    "Vidéo MP4 de test avec index moov à la fin générée"
  );
  const remoteRequiredReferer = "https://source.example/watch";
  const remoteRequiredOrigin = "https://source.example";
  const remoteServerClosed = new Map();
  const remoteStats = {
    hugeClosed: 0,
    slowStreamCompleted: 0,
    slowStreamRangeRequests: 0,
    moovEndCompleted: 0,
    moovEndRangeRequests: 0,
    rangesFastActive: 0,
    rangesFastMaxActive: 0,
    rangesFastRangeRequests: 0,
    rangesFastCompleted: 0,
    rangesBigActive: 0,
    rangesBigMaxActive: 0,
    rangesBigRangeRequests: 0,
    rangesBigCompleted: 0,
    fragRangeRequests: 0,
    fragCompleted: 0,
    rangesMoovActive: 0,
    rangesMoovMaxActive: 0,
    rangesMoovRangeRequests: 0,
    rangesMoovCompleted: 0,
    badRangeRangeRequests: 0,
    flakyRangeRequests: 0,
    flakyCut: 0,
    flakyCompleted: 0,
  };
  const streamSlowBody = (
    req,
    res,
    body,
    { chunks = 12, delayMs = 120, status = 200, headers = {}, onComplete = null } = {}
  ) => {
    res.writeHead(status, {
      "Content-Type": "video/mp4",
      "Content-Length": body.length,
      ...headers,
    });
    const chunkSize = Math.max(1, Math.ceil(body.length / chunks));
    let index = 0;
    let closed = false;
    const timers = [];
    const sendNext = () => {
      if (closed) return;
      const start = index * chunkSize;
      if (start >= body.length) {
        onComplete?.();
        res.end();
        return;
      }
      res.write(body.subarray(start, Math.min(body.length, start + chunkSize)));
      index += 1;
      timers.push(setTimeout(sendNext, delayMs));
    };
    res.on("close", () => {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
    });
    sendNext();
  };
  const parseByteRange = (header, total) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(header || "").trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = Math.min(total - 1, Number(match[2]));
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= total) {
      return null;
    }
    return { start, end };
  };
  remoteSourceServer = http.createServer((req, res) => {
    const remoteUrl = new URL(req.url, `http://127.0.0.1:${REMOTE_PORT}`);
    const remotePath = remoteUrl.pathname;
    const remoteHeadersOk =
      req.headers.referer === remoteRequiredReferer && req.headers.origin === remoteRequiredOrigin;
    const sendRemoteText = (status, body) => {
      const bytes = Buffer.from(String(body));
      res.writeHead(status, { "Content-Type": "text/plain", "Content-Length": bytes.length });
      res.end(bytes);
    };
    if (remotePath === "/video.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
        "Content-Disposition": 'attachment; filename="source-video.mp4"',
      });
      return res.end(remoteVideoBytes);
    }
    if (remotePath === "/slow-stream.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      if (req.headers.range) remoteStats.slowStreamRangeRequests += 1;
      streamSlowBody(req, res, remoteVideoBytes, {
        chunks: 16,
        delayMs: 120,
        onComplete: () => {
          remoteStats.slowStreamCompleted += 1;
        },
      });
      return;
    }
    if (remotePath === "/moov-end-slow.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      if (req.headers.range) remoteStats.moovEndRangeRequests += 1;
      streamSlowBody(req, res, remoteMoovEndBytes, {
        chunks: 10,
        delayMs: 150,
        headers: { "Content-Disposition": 'attachment; filename="moov-end.mp4"' },
        onComplete: () => {
          remoteStats.moovEndCompleted += 1;
        },
      });
      return;
    }
    if (remotePath === "/ranges-fast.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const range = parseByteRange(req.headers.range, remoteVideoBytes.length);
      if (range) {
        remoteStats.rangesFastRangeRequests += 1;
        remoteStats.rangesFastActive += 1;
        remoteStats.rangesFastMaxActive = Math.max(
          remoteStats.rangesFastMaxActive,
          remoteStats.rangesFastActive
        );
        res.on("close", () => {
          remoteStats.rangesFastActive -= 1;
        });
        const slice = remoteVideoBytes.subarray(range.start, range.end + 1);
        streamSlowBody(req, res, slice, {
          chunks: 10,
          delayMs: 150,
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.start}-${range.end}/${remoteVideoBytes.length}`,
          },
          onComplete: () => {
            remoteStats.rangesFastCompleted += 1;
          },
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="ranges-fast.mp4"',
      });
      return res.end(remoteVideoBytes);
    }
    if (remotePath === "/ranges-big.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const range = parseByteRange(req.headers.range, remoteBigBytes.length);
      if (range) {
        remoteStats.rangesBigRangeRequests += 1;
        remoteStats.rangesBigActive += 1;
        remoteStats.rangesBigMaxActive = Math.max(
          remoteStats.rangesBigMaxActive,
          remoteStats.rangesBigActive
        );
        res.on("close", () => {
          remoteStats.rangesBigActive -= 1;
        });
        const slice = remoteBigBytes.subarray(range.start, range.end + 1);
        streamSlowBody(req, res, slice, {
          chunks: Math.max(4, Math.ceil(slice.length / 65536)),
          delayMs: 120,
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.start}-${range.end}/${remoteBigBytes.length}`,
          },
          onComplete: () => {
            remoteStats.rangesBigCompleted += 1;
          },
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteBigBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="ranges-big.mp4"',
      });
      return res.end(remoteBigBytes);
    }
    if (remotePath === "/fragmented-slow.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const range = parseByteRange(req.headers.range, remoteFragBytes.length);
      if (range) {
        remoteStats.fragRangeRequests += 1;
        const slice = remoteFragBytes.subarray(range.start, range.end + 1);
        streamSlowBody(req, res, slice, {
          chunks: Math.max(8, Math.ceil(slice.length / 32768)),
          delayMs: 150,
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.start}-${range.end}/${remoteFragBytes.length}`,
          },
          onComplete: () => {
            remoteStats.fragCompleted += 1;
          },
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteFragBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="fragmented-slow.mp4"',
      });
      return res.end(remoteFragBytes);
    }
    if (remotePath === "/ranges-moov-end.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const range = parseByteRange(req.headers.range, remoteMoovEndBytes.length);
      if (range) {
        remoteStats.rangesMoovRangeRequests += 1;
        remoteStats.rangesMoovActive += 1;
        remoteStats.rangesMoovMaxActive = Math.max(
          remoteStats.rangesMoovMaxActive,
          remoteStats.rangesMoovActive
        );
        res.on("close", () => {
          remoteStats.rangesMoovActive -= 1;
        });
        const slice = remoteMoovEndBytes.subarray(range.start, range.end + 1);
        streamSlowBody(req, res, slice, {
          chunks: 8,
          delayMs: 120,
          status: 206,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${range.start}-${range.end}/${remoteMoovEndBytes.length}`,
          },
          onComplete: () => {
            remoteStats.rangesMoovCompleted += 1;
          },
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteMoovEndBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="ranges-moov-end.mp4"',
      });
      return res.end(remoteMoovEndBytes);
    }
    if (remotePath === "/ranges-flaky.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const range = parseByteRange(req.headers.range, remoteVideoBytes.length);
      if (range) {
        remoteStats.flakyRangeRequests += 1;
        const slice = remoteVideoBytes.subarray(range.start, range.end + 1);
        const rangeHeaders = {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.start}-${range.end}/${remoteVideoBytes.length}`,
        };
        if (remoteStats.flakyCut < 2) {
          remoteStats.flakyCut += 1;
          res.writeHead(206, {
            "Content-Type": "video/mp4",
            "Content-Length": slice.length,
            ...rangeHeaders,
          });
          const half = Math.max(1, Math.floor(slice.length / 2));
          res.write(slice.subarray(0, half), () => {
            setTimeout(() => {
              try {
                res.socket?.destroy();
              } catch {}
            }, 40);
          });
          return;
        }
        streamSlowBody(req, res, slice, {
          chunks: 6,
          delayMs: 60,
          status: 206,
          headers: rangeHeaders,
          onComplete: () => {
            remoteStats.flakyCompleted += 1;
          },
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="ranges-flaky.mp4"',
      });
      return res.end(remoteVideoBytes);
    }
    if (remotePath === "/ranges-ignored.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      if (req.headers.range) {
        remoteStats.badRangeRangeRequests += 1;
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": remoteVideoBytes.length,
          "Accept-Ranges": "bytes",
        });
        return res.end(remoteVideoBytes);
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": 'attachment; filename="ranges-ignored.mp4"',
      });
      return res.end(remoteVideoBytes);
    }
    if (remotePath === "/redirect.mp4") {
      res.writeHead(302, { Location: "/video.mp4" });
      return res.end();
    }
    if (remotePath === "/slow.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const chunks = 5;
      const chunkSize = Math.ceil(remoteVideoBytes.length / chunks);
      let index = 0;
      let closed = false;
      const timers = [];
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
      });
      const sendNext = () => {
        if (closed) return;
        if (index >= chunks) {
          res.end();
          return;
        }
        const start = index * chunkSize;
        const part = remoteVideoBytes.subarray(
          start,
          Math.min(remoteVideoBytes.length, start + chunkSize)
        );
        index += 1;
        res.write(part);
        timers.push(setTimeout(sendNext, 250));
      };
      res.on("close", () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
      });
      sendNext();
      return;
    }
    if (remotePath === "/huge.mp4") {
      // Lien de 2 Go (> disque Wispbyte) : en-tête seulement, le serveur ne
      // doit lire que les premiers octets puis couper la connexion.
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": 2 * 1024 * 1024 * 1024,
      });
      res.write(remoteVideoBytes.subarray(0, Math.min(remoteVideoBytes.length, 4096)));
      res.on("close", () => {
        remoteStats.hugeClosed += 1;
      });
      return;
    }
    if (remotePath === "/stall.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
      });
      const partial = remoteVideoBytes.subarray(
        0,
        Math.max(64, Math.min(remoteVideoBytes.length - 1, 2048))
      );
      res.write(partial);
      return;
    }
    if (remotePath === "/truncated.mp4") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length + 4096,
      });
      const socket = req.socket;
      res.write(remoteVideoBytes);
      // Coupe la connexion avant d'atteindre le Content-Length annoncé,
      // après la réponse 202 et la création du job.
      setTimeout(() => {
        try {
          socket?.destroy();
        } catch {}
      }, 300);
      return;
    }
    if (remotePath === "/empty.mp4") {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 0 });
      return res.end();
    }
    if (remotePath === "/chunked.mp4") {
      // Flux chunked : aucun Content-Length.
      res.writeHead(200, { "Content-Type": "video/mp4" });
      const chunks = 4;
      const chunkSize = Math.ceil(remoteVideoBytes.length / chunks);
      let index = 0;
      let closed = false;
      const timers = [];
      const sendNext = () => {
        if (closed) return;
        if (index >= chunks) {
          res.end();
          return;
        }
        const start = index * chunkSize;
        res.write(
          remoteVideoBytes.subarray(start, Math.min(remoteVideoBytes.length, start + chunkSize))
        );
        index += 1;
        timers.push(setTimeout(sendNext, 300));
      };
      res.on("close", () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
      });
      sendNext();
      return;
    }
    if (remotePath === "/drip.mp4") {
      // Données régulières et lentes : vérifie que le délai sans données ne
      // coupe pas un consommateur plus lent que le réseau (backpressure).
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
      });
      const partSize = Math.max(1, Math.ceil(remoteVideoBytes.length / 4));
      let offset = 0;
      let closed = false;
      const timers = [];
      const sendNext = () => {
        if (closed) return;
        if (offset >= remoteVideoBytes.length) {
          res.end();
          return;
        }
        const part = remoteVideoBytes.subarray(
          offset,
          Math.min(remoteVideoBytes.length, offset + partSize)
        );
        offset += part.length;
        res.write(part);
        timers.push(setTimeout(sendNext, 40));
      };
      res.on("close", () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
      });
      sendNext();
      return;
    }
    if (remotePath === "/verybig.mp4") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": 8 * 1024 * 1024 * 1024 + 1,
      });
      res.flushHeaders?.();
      const socket = req.socket;
      setTimeout(() => {
        try {
          socket?.destroy();
        } catch {}
      }, 2000);
      return;
    }
    if (remotePath === "/html-as-bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end("<!DOCTYPE html><html><body>page de connexion</body></html>");
    }
    if (remotePath === "/redirect-loop.mp4") {
      res.writeHead(302, { Location: "/redirect-loop.mp4" });
      return res.end();
    }
    if (remotePath === "/redirect-ftp.mp4") {
      res.writeHead(302, { Location: "ftp://source.example/video.mp4" });
      return res.end();
    }
    if (remotePath === "/veryslow.mp4") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
      });
      const chunks = 24;
      const chunkSize = Math.max(1, Math.ceil(remoteVideoBytes.length / chunks));
      let index = 0;
      let closed = false;
      const timers = [];
      const sendNext = () => {
        if (closed) return;
        if (index >= chunks) {
          res.end();
          return;
        }
        const start = index * chunkSize;
        res.write(
          remoteVideoBytes.subarray(start, Math.min(remoteVideoBytes.length, start + chunkSize))
        );
        index += 1;
        timers.push(setTimeout(sendNext, 250));
      };
      res.on("close", () => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
      });
      sendNext();
      return;
    }
    if (remotePath === "/cancel.mp4") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": remoteVideoBytes.length,
      });
      res.write(remoteVideoBytes.subarray(0, Math.max(1, Math.floor(remoteVideoBytes.length / 4))));
      let closed = false;
      const timer = setInterval(() => {
        if (closed) return;
        try {
          res.write(Buffer.from("x"));
        } catch {}
      }, 200);
      res.on("close", () => {
        closed = true;
        clearInterval(timer);
        remoteServerClosed.set(remotePath, true);
      });
      return;
    }
    if (remotePath === "/missing.mp4") return sendRemoteText(404, "not found");
    if (remotePath === "/page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<html><body>pas une vidéo</body></html>");
    }
    if (remotePath === "/hls/index.m3u8") {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const playlist = fs.readFileSync(path.join(remoteHlsDir, "index.m3u8"));
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Content-Length": playlist.length,
      });
      return res.end(playlist);
    }
    if (remotePath.startsWith("/hls/") && /\.(ts|m4s|mp4)$/.test(remotePath)) {
      if (!remoteHeadersOk) return sendRemoteText(403, "forbidden");
      const remoteFile = path.join(remoteHlsDir, path.basename(remotePath));
      if (!fs.existsSync(remoteFile)) return sendRemoteText(404, "not found");
      const bytes = fs.readFileSync(remoteFile);
      res.writeHead(200, {
        "Content-Type": remotePath.endsWith(".ts") ? "video/mp2t" : "video/mp4",
        "Content-Length": bytes.length,
      });
      return res.end(bytes);
    }
    // Routes strictes pour vérifier Referer et Origin sur CHAQUE requête :
    // fichier, redirection, plages Range, HLS maître → variante → init →
    // segments, et en-tête seul (Referer ou Origin uniquement).
    const sendAuthVideo = (body, filename) => {
      const range = req.headers.range
        ? parseByteRange(req.headers.range, body.length)
        : null;
      if (range) {
        const slice = body.subarray(range.start, range.end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Content-Length": slice.length,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.start}-${range.end}/${body.length}`,
        });
        return res.end(slice);
      }
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": body.length,
        "Accept-Ranges": "bytes",
        "Content-Disposition": `attachment; filename="${filename}"`,
      });
      return res.end(body);
    };
    if (remotePath === "/auth/file.mp4" || remotePath === "/auth/final.mp4") {
      const ok = remoteHeadersOk;
      logRemoteAuth(remotePath === "/auth/final.mp4" ? "redirect-target" : "both", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      return sendAuthVideo(remoteVideoBytes, "auth-video.mp4");
    }
    if (remotePath === "/auth/redirect.mp4") {
      const ok = remoteHeadersOk;
      logRemoteAuth("redirect", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      res.writeHead(302, { Location: "/auth/final.mp4" });
      return res.end();
    }
    if (remotePath === "/auth/referer-only.mp4") {
      const ok = req.headers.referer === remoteRequiredReferer;
      logRemoteAuth("referer-only", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      return sendAuthVideo(remoteVideoBytes, "referer-video.mp4");
    }
    if (remotePath === "/auth/origin-only.mp4") {
      const ok = req.headers.origin === remoteRequiredOrigin;
      logRemoteAuth("origin-only", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      return sendAuthVideo(remoteVideoBytes, "origin-video.mp4");
    }
    if (remotePath === "/auth/hls-ts/master.m3u8" || remotePath.startsWith("/auth/hls-ts/")) {
      const ok = remoteHeadersOk;
      logRemoteAuth("hls-ts", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      if (remotePath === "/auth/hls-ts/master.m3u8") {
        const bytes = Buffer.from(remoteHlsTsMaster);
        res.writeHead(200, {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Content-Length": bytes.length,
        });
        return res.end(bytes);
      }
      const rel = remotePath.slice("/auth/hls-ts/".length);
      const authTsFile = path.join(remoteHlsTsLowDir, path.basename(rel));
      if (!fs.existsSync(authTsFile)) return sendRemoteText(404, "not found");
      const bytes = fs.readFileSync(authTsFile);
      res.writeHead(200, {
        "Content-Type": rel.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : rel.endsWith(".ts")
            ? "video/mp2t"
            : "video/mp4",
        "Content-Length": bytes.length,
      });
      return res.end(bytes);
    }
    if (remotePath === "/auth/hls/master.m3u8" || remotePath.startsWith("/auth/hls/")) {
      const ok = remoteHeadersOk;
      logRemoteAuth("hls", req, ok);
      if (!ok) return sendRemoteText(403, "forbidden");
      if (remotePath === "/auth/hls/master.m3u8") {
        const bytes = Buffer.from(remoteHlsMaster);
        res.writeHead(200, {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Content-Length": bytes.length,
        });
        return res.end(bytes);
      }
      const rel = remotePath.slice("/auth/hls/".length);
      const authHlsFile = path.join(remoteHlsVariantDir, path.basename(rel));
      if (!fs.existsSync(authHlsFile)) return sendRemoteText(404, "not found");
      const bytes = fs.readFileSync(authHlsFile);
      res.writeHead(200, {
        "Content-Type": rel.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : rel.endsWith(".ts")
            ? "video/mp2t"
            : "video/mp4",
        "Content-Length": bytes.length,
      });
      return res.end(bytes);
    }
    return sendRemoteText(404, "not found");
  });
  await new Promise((resolve) => remoteSourceServer.listen(REMOTE_PORT, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${REMOTE_PORT}`;

  const remoteAnon = makeClient(server1.base);
  let remoteRes = await remoteAnon.request("POST", "/upload-url", {
    json: { url: `${remoteBase}/video.mp4` },
  });
  eq(remoteRes.status, 401, "POST /upload-url sans session refusé (401)");
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: { url: "ftp://source.example/video.mp4" },
  });
  check(
    remoteRes.status === 400 && /http/i.test(remoteRes.data?.error || ""),
    "Lien non HTTP refusé avec un message clair (400)"
  );
  remoteRes = await admin1.request("POST", "/upload-url", { json: { url: "pas-un-lien" } });
  check(
    remoteRes.status === 400 && /lien/i.test(remoteRes.data?.error || ""),
    "Lien invalide refusé avec un message clair (400)"
  );
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: { url: `${remoteBase}/missing.mp4` },
  });
  check(
    remoteRes.status === 502 && /404/.test(remoteRes.data?.error || ""),
    "Lien introuvable : erreur claire avec le code HTTP 404"
  );
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: { url: `${remoteBase}/video.mp4` },
  });
  check(
    remoteRes.status === 502 &&
      /403/.test(remoteRes.data?.error || "") &&
      /Referer/i.test(remoteRes.data?.error || "") &&
      /Origin/.test(remoteRes.data?.error || ""),
    "Lien refusé (403) : erreur claire qui mentionne Referer et Origin"
  );
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      url: `${remoteBase}/page`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 502 && /HTML/i.test(remoteRes.data?.error || ""),
    "Page HTML refusée avec une erreur claire"
  );

  const remoteVideoId = crypto.randomUUID();
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      id: remoteVideoId,
      seg: 2,
      url: `${remoteBase}/video.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === remoteVideoId,
    "Téléchargement par lien accepté (HTTP 202) avec Referer et Origin"
  );
  const remoteVideoJob = await waitJob(admin1, remoteVideoId);
  check(
    remoteVideoJob.status === "done" && remoteVideoJob.segmentsTotal >= 1,
    "Vidéo MP4 téléchargée par lien convertie comme un envoi habituel"
  );
  check(
    remoteVideoJob.name === "source-video.mp4",
    "Nom du fichier repris depuis le lien source"
  );

  const remoteRedirectId = crypto.randomUUID();
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      id: remoteRedirectId,
      seg: 2,
      url: `${remoteBase}/redirect.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === remoteRedirectId,
    "Redirection du lien suivie pour le téléchargement"
  );
  const remoteRedirectJob = await waitJob(admin1, remoteRedirectId);
  eq(remoteRedirectJob.status, "done", "Vidéo derrière une redirection convertie");

  const remoteHlsId = crypto.randomUUID();
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      id: remoteHlsId,
      seg: 2,
      url: `${remoteBase}/hls/index.m3u8`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === remoteHlsId,
    "Playlist M3U8 acceptée avec Referer et Origin (HTTP 202)"
  );
  const remoteHlsJob = await waitJob(admin1, remoteHlsId);
  const directHlsMediaRes = await admin1.request("GET", "/api/media?light=1");
  const directHlsMediaItem = (directHlsMediaRes.data?.items || []).find(
    (item) => item.id === remoteHlsId
  );
  check(
    remoteHlsJob.status === "done" &&
      remoteHlsJob.segmentsTotal >= 1 &&
      remoteHlsJob.size === remoteHlsMediaBytes &&
      directHlsMediaItem?.size === remoteHlsMediaBytes,
    `Playlist M3U8 sans taille annoncée : taille totale de la source enregistrée (${remoteHlsJob.size} octets) et reportée sur le média dans Médias`
  );
  const directHlsDisk = JSON.parse(
    fs.readFileSync(path.join(DIR1, "outputs", remoteHlsId, "job.json"), "utf8")
  );
  check(
    directHlsDisk.size === remoteHlsMediaBytes &&
      remoteVideoJob.size === remoteVideoBytes.length,
    "Taille de la source HLS persistée dans job.json ; lien direct dont la taille connue garde exactement sa taille d'origine"
  );

  // Referer et Origin : normalisation des valeurs recopiées puis vérification
  // HTTP réelle sur une playlist maître, sa variante, l'init et les segments.
  const normalizedHeaders = buildRemoteHeaders({
    referer: "  Referer: source.example/watch#part  ",
    origin: "https://source.example/some/page/",
  });
  const emptyHeaders = buildRemoteHeaders({});
  check(
    normalizedHeaders.referer === remoteRequiredReferer &&
      normalizedHeaders.origin === remoteRequiredOrigin &&
      normalizeRefererHeader('"https://source.example/watch"') === remoteRequiredReferer &&
      normalizeOriginHeader("https://source.example/") === remoteRequiredOrigin &&
      normalizeOriginHeader("source.example") === remoteRequiredOrigin &&
      emptyHeaders.referer === undefined &&
      emptyHeaders.origin === undefined,
    "Referer et Origin normalisés : espaces, préfixe copié, guillemets, fragment, schéma manquant, slash ou chemin d'Origin retirés"
  );
  remoteAuthLog.length = 0;
  remoteAuthStats.missingHeaders = 0;
  const directAuthHlsId = crypto.randomUUID();
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      id: directAuthHlsId,
      seg: 2,
      url: `${remoteBase}/auth/hls/master.m3u8`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const directAuthHlsJob = await waitJob(admin1, directAuthHlsId);
  const directAuthHlsEntries = remoteAuthLog.filter((entry) => entry.kind === "hls");
  const directAuthHlsPaths = directAuthHlsEntries.map((entry) => entry.path);
  check(
    remoteRes.status === 202 &&
      directAuthHlsJob.status === "done" &&
      directAuthHlsJob.segmentsTotal >= 1 &&
      directAuthHlsPaths.includes("/auth/hls/master.m3u8") &&
      directAuthHlsPaths.includes("/auth/hls/low/index.m3u8") &&
      directAuthHlsPaths.includes("/auth/hls/low/init.mp4") &&
      directAuthHlsPaths.some((p) => /^\/auth\/hls\/low\/seg_\d+\.m4s$/.test(p)) &&
      directAuthHlsEntries.every(
        (entry) =>
          entry.referer === remoteRequiredReferer &&
          entry.origin === remoteRequiredOrigin &&
          entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Playlist M3U8 maître → variante → init → segments : Referer et Origin reçus par la source sur chaque requête (mode direct)"
  );

  const remoteMediaRes = await admin1.request("GET", "/api/media");
  const remoteMediaIds = new Set((remoteMediaRes.data?.items || []).map((item) => item.id));
  check(
    [remoteVideoId, remoteRedirectId, remoteHlsId].every((id) => remoteMediaIds.has(id)),
    "Les médias ajoutés par lien suivent le stockage et l'interface habituels"
  );
  const remoteContentsRes = await admin1.request("GET", "/api/contents");
  check(
    (remoteContentsRes.data?.contents || []).some(
      (content) => content.id === remoteVideoId && content.status === "done"
    ),
    "Le média ajouté par lien apparaît prêt dans Contenus"
  );

  const remoteIndexHtml = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const remoteAppJs = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
  const remoteCss = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
  check(
    remoteIndexHtml.includes('id="mediaUrlInput"') &&
      remoteIndexHtml.includes('id="mediaRefererInput"') &&
      remoteIndexHtml.includes('id="mediaOriginInput"'),
    "Formulaire Convertir : champs lien, Referer et Origin présents"
  );
  check(
    remoteIndexHtml.includes('placeholder="https://exemple.com/video.mp4"') &&
      remoteIndexHtml.includes('placeholder="https://exemple.com/page"') &&
      remoteIndexHtml.includes('placeholder="https://exemple.com"'),
    "Formulaire Convertir : placeholders du lien, du Referer et de l'Origin présents"
  );
  const remoteOptionsCss = /\.remote-options\s*\{([^}]*)\}/.exec(remoteCss)?.[1] || "";
  const remoteInputCss = /\.remote-input\s*\{([^}]*)\}/.exec(remoteCss)?.[1] || "";
  check(
    /display\s*:\s*flex/.test(remoteOptionsCss) &&
      /flex-direction\s*:\s*column/.test(remoteOptionsCss) &&
      !/repeat\(\s*2/.test(remoteOptionsCss) &&
      /width\s*:\s*100%/.test(remoteOptionsCss) &&
      /width\s*:\s*100%/.test(remoteInputCss),
    "Formulaire Convertir : Referer et Origin sur leur propre ligne, pleine largeur (placeholders non coupés)"
  );
  check(
    /\/upload-url/.test(remoteAppJs) && /referer/i.test(remoteAppJs) && /origin/i.test(remoteAppJs) &&
      /referer:\s*mediaRefererInput\?\.value\.trim\(\)\s*\|\|\s*""/.test(remoteAppJs) &&
      /origin:\s*mediaOriginInput\?\.value\.trim\(\)\s*\|\|\s*""/.test(remoteAppJs),
    "Interface : le lien, le Referer et l'Origin saisis sont lus et envoyés à /upload-url"
  );

  console.log("7m. Limite de 8 Go : envoi local, lien, worker, espace disque et délais");
  const EIGHT_GO = 8 * 1024 * 1024 * 1024;
  const uploadJs = fs.readFileSync(path.join(ROOT, "lib", "pipeline.js"), "utf8");
  const remoteJs = fs.readFileSync(path.join(ROOT, "lib", "remote-media.js"), "utf8");
  const runnerJs = fs.readFileSync(path.join(ROOT, "lib", "worker-runner.js"), "utf8");
  const workersJs = fs.readFileSync(path.join(ROOT, "lib", "workers.js"), "utf8");
  const serverJs = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const appJsSize = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
  const indexHtmlSize = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const readmeText = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const workersDoc = fs.readFileSync(path.join(ROOT, "WORKERS.md"), "utf8");
  const styleCssUi = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
  const allPublicJsUi = fs
    .readdirSync(path.join(ROOT, "public", "js"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(ROOT, "public", "js", name), "utf8"))
    .join("\n");
  check(
    !fs.existsSync(path.join(ROOT, "public", "js", "library.js")) &&
      !/tab-library|panel-library|libraryBadge|\/js\/library\.js|confirmDialog/.test(indexHtmlSize) &&
      !/library:\s*document\.getElementById\("panel-library"\)/.test(appJsSize) &&
      !/TkLibrary(?!Sync)/.test(allPublicJsUi) &&
      !/\/api\/library/.test(allPublicJsUi) &&
      !/\.lib-grid|\.lib-card|\.lib-check|\.thumb-empty|\.lib-name|\.lib-meta|\.lib-sub/.test(styleCssUi) &&
      /window\.TkToast\s*=/.test(appJsSize) &&
      /id="contentToolbar" class="lib-toolbar"/.test(indexHtmlSize) &&
      /\.lib-toolbar\s*\{/.test(styleCssUi),
    "Interface : onglet Bibliothèque, panneau, modale, script et styles retirés ; barre d'outils et notifications des Contenus conservées"
  );
  check(
    MAX_UPLOAD_BYTES === EIGHT_GO && MAX_SOURCE_BYTES === EIGHT_GO && MAX_REMOTE_BYTES === EIGHT_GO,
    "Limites serveur, lien et worker fixées à 8 Go"
  );
  check(
    /limits:\s*\{[^}]*fileSize:\s*8 \* 1024 \* 1024 \* 1024/.test(serverJs) &&
      /La vidéo dépasse la limite de 8 Go\./.test(serverJs) &&
      /MAX_FILE_SIZE = 8 \* 1024 \* 1024 \* 1024/.test(appJsSize) &&
      /La vidéo dépasse la limite de 8 Go\./.test(appJsSize) &&
      /jusqu'à 8 Go/.test(indexHtmlSize) &&
      /jusqu'à 8 Go/.test(appJsSize),
    "Formulaire, multer et messages d'erreur acceptés jusqu'à 8 Go"
  );
  check(
    !/limite de 4 Go|max 4 Go|jusqu'à 4 Go|4 \* 1024 \* 1024 \* 1024/.test(
      [uploadJs, remoteJs, runnerJs, serverJs, appJsSize, indexHtmlSize, readmeText, workersDoc].join("\n")
    ),
    "Anciens textes et limites de 4 Go retirés du code et de la documentation"
  );
  check(
    /await checkSpoolDiskSpace\(declaredBytes[\s\S]*await checkDiskSpace\(\{ dir: config\.outputsDir \}\)/.test(runnerJs) &&
      /await checkSpoolDiskSpace\(expectedSize/.test(runnerJs) &&
      !/runtimeNeededBytes\(observed\) \+ sourceBytes/.test(runnerJs) &&
      /sourceStat\.size/.test(workersJs) &&
      /stat\(sourcePath\)/.test(workersJs),
    "Espace disque : taille réelle de la source avant téléchargement puis contrôle après téléchargement sans double comptage"
  );
  check(
    /if \(sourceStat && sourceStat\.size > MAX_UPLOAD_BYTES\)/.test(uploadJs) &&
      /await checkDiskSpace\(\{ dir: jobDir \}\)/.test(uploadJs),
    "Espace disque serveur : taille réelle de la source contrôlée avant la conversion"
  );
  check(
    resolveRangeConnections({}, 0) === 4 &&
      resolveRangeConnections({}, undefined) === 4 &&
      resolveRangeConnections({ WORKER_RANGE_CONNECTIONS: "0" }, 0) === 4 &&
      resolveRangeConnections({ WORKER_RANGE_CONNECTIONS: "6" }, 0) === 6 &&
      resolveRangeConnections({}, 6) === 6 &&
      resolveRangeConnections({ WORKER_RANGE_CONNECTIONS: "99" }, 2) === 8 &&
      (() => {
        const plan = rangeChunkPlan(6655390374, 4);
        return (
          plan.chunks.length > 700 &&
          plan.chunks[0].size <= 8 * 1024 * 1024 &&
          plan.windowBytes <= 64 * 1024 * 1024 &&
          plan.chunks.reduce((sum, chunk) => sum + chunk.size, 0) === 6655390374 &&
          plan.chunks[plan.chunks.length - 1].end === 6655390374 - 1
        );
      })(),
    "Gros lien distant : 4 connexions Range par défaut (0 du Dashboard = 4), morceaux de 8 Mo au plus et avance disque bornée à 64 Mo"
  );
  check(
    SOURCE_DOWNLOAD_TIMEOUT_MS === 2 * 60 * 60 * 1000 &&
      SOURCE_IDLE_TIMEOUT_MS === 10 * 60 * 1000 &&
      /WORKER_SOURCE_TIMEOUT_MS/.test(runnerJs) &&
      !/AbortSignal\.timeout\(SOURCE_DOWNLOAD_TIMEOUT_MS\)/.test(runnerJs) &&
      /keepOpen: true/.test(runnerJs) &&
      /aucune donnée reçue depuis \$\{Math\.round\(SOURCE_IDLE_TIMEOUT_MS \/ 60000\)\} minutes/.test(runnerJs) &&
      /httpServer\.requestTimeout = 0/.test(serverJs) &&
      /sans aucune donnée pendant 10 minutes/.test(workersDoc),
    "Délais compatibles avec un envoi et une conversion de plus d'une heure (source relayée : 10 min sans données seulement)"
  );

  // 7m-bis. Mémoire FFmpeg : threads bornés par les limites du conteneur et
  // réglages x264 économes, avec un petit encodage 4K simulé pour mesurer la RSS.
  {
    const ffmpegJs = fs.readFileSync(path.join(ROOT, "lib", "ffmpeg.js"), "utf8");
    const limits = detectFfmpegLimits();
    const gb = 1024 * 1024 * 1024;
    check(
      limits.effectiveCpus >= 1 &&
        limits.effectiveMemBytes > 0 &&
        ffmpegThreadCount({ FFMPEG_THREADS: "1" }, limits) === 1 &&
        ffmpegThreadCount({}, { effectiveCpus: 1.25, effectiveMemBytes: 4 * gb }) <= 2 &&
        ffmpegThreadCount({}, { effectiveCpus: 16, effectiveMemBytes: 4 * gb }) <= 2 &&
        ffmpegThreadCount({}, { effectiveCpus: 16, effectiveMemBytes: 9 * gb }) <= 4,
      "Mémoire FFmpeg : threads bornés par les cœurs et la RAM du conteneur (4 Go → 2 threads, 9 Go → 4 threads, FFMPEG_THREADS respecté)"
    );
    const sampleArgs = hlsEncodeArgs({
      inputArg: "/tmp/source.mp4",
      jobDir: "/tmp/job",
      playlistPath: "/tmp/job/master.m3u8",
      segDuration: 6,
      threads: 2,
      limits: { effectiveCpus: 2, effectiveMemBytes: 4 * gb },
    });
    const argText = sampleArgs.join(" ");
    check(
      ENCODE_CRF === 19 &&
        ENCODE_AUDIO_BITRATE === "192k" &&
        argText.includes("-filter_threads 2") &&
        argText.includes("-threads 2 -i /tmp/source.mp4") &&
        argText.includes("-vf scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2',format=yuv420p") &&
        !argText.includes("min(1920") &&
        !argText.includes("min(1280") &&
        argText.includes("-crf 19") &&
        argText.includes("-c:a aac -b:a 192k -ac 2") &&
        argText.includes("-x264-params rc-lookahead=10:sync-lookahead=0") &&
        /planHlsFileInput\(/.test(uploadJs) &&
        /planHlsStreamInput\(/.test(uploadJs) &&
        /planHlsFileInput\(/.test(runnerJs) &&
        /planHlsStreamInput\(/.test(runnerJs) &&
        /encodeMode: hlsPlan\.mode/.test(uploadJs) &&
        /progress\.encodeMode = hlsPlan\.mode/.test(runnerJs) &&
        /encodeLabel/.test(serverJs) &&
        /encodeMode/.test(fs.readFileSync(path.join(ROOT, "public", "js", "status.js"), "utf8")) &&
        /encodeMode/.test(fs.readFileSync(path.join(ROOT, "public", "js", "contents.js"), "utf8")) &&
        /hlsEncodeArgs\(/.test(uploadJs) &&
        /hlsEncodeArgs\(/.test(runnerJs) &&
        /ffmpegResourceSummary\(\)/.test(runnerJs) &&
        /SIGKILL\) : le worker a manqué de mémoire/.test(ffmpegJs) &&
        /WORKER_FULL_SPOOL_MB/.test(runnerJs),
      "Arguments FFmpeg partagés Dashboard/worker : conversion H.264 CRF 19 à la même résolution, AAC 192 kbit/s, détection avant FFmpeg et information copié/converti dans l'interface"
    );
    check(
      /threads/.test(ffmpegResourceSummary().cpu + ffmpegResourceSummary().mem) ||
        typeof ffmpegResourceSummary().threads === "number",
      "Ressources FFmpeg résumées dans les journaux du worker"
    );

    // Choix copie sans perte / conversion : règles navigateur réelles (H.264
    // 8 bits 4:2:0 progressif sans rotation + AAC-LC seulement).
    const mkMedia = (videoOver = {}, audioOver = undefined) => ({
      duration: 60,
      video: {
        codec: "h264",
        profile: "High",
        pixFmt: "yuv420p",
        bitDepth: 8,
        chroma: "420",
        rotation: 0,
        interlaced: false,
        ...videoOver,
      },
      audio:
        audioOver === null
          ? null
          : { codec: "aac", profile: "LC", channels: 2, ...audioOver },
    });
    const copyPlan = chooseHlsPlan(mkMedia());
    const hevc10Plan = chooseHlsPlan(mkMedia({ codec: "hevc", profile: "Main 10", bitDepth: 10, pixFmt: "yuv420p10le" }));
    const av1Plan = chooseHlsPlan(mkMedia({ codec: "av1", profile: "Main", pixFmt: "yuv420p" }));
    const tenBitPlan = chooseHlsPlan(mkMedia({ profile: "High 10", bitDepth: 10, pixFmt: "yuv420p10le" }));
    const chroma422Plan = chooseHlsPlan(mkMedia({ profile: "High 4:2:2", chroma: "422", pixFmt: "yuv422p" }));
    const rotatedPlan = chooseHlsPlan(mkMedia({ rotation: 90 }));
    const mp3Plan = chooseHlsPlan(mkMedia({}, { codec: "mp3", profile: null }));
    const heAacPlan = chooseHlsPlan(mkMedia({}, { profile: "HE-AAC", channels: 6 }));
    const silentPlan = chooseHlsPlan(mkMedia({}, null));
    const sparsePlan = chooseHlsPlan(mkMedia(), {
      keyframes: { ok: true, complete: true, count: 3, first: 0, maxGap: COPY_MAX_KEYFRAME_GAP_SECONDS + 5 },
    });
    const lateKeyPlan = chooseHlsPlan(mkMedia(), {
      keyframes: { ok: true, complete: true, count: 2, first: 4, maxGap: 2 },
    });
    const unverifiedPlan = chooseHlsPlan(mkMedia(), {
      keyframes: { ok: false, complete: true, count: 0, first: null, maxGap: null },
    });
    const copyArgsText = hlsEncodeArgs({
      inputArg: "/tmp/copied.mp4",
      jobDir: "/tmp/job",
      playlistPath: "/tmp/job/master.m3u8",
      segDuration: 10,
      plan: copyPlan,
    }).join(" ");
    const mp3ArgsText = hlsEncodeArgs({
      inputArg: "/tmp/mp3.mp4",
      jobDir: "/tmp/job",
      playlistPath: "/tmp/job/master.m3u8",
      segDuration: 10,
      plan: mp3Plan,
    }).join(" ");
    const silentArgsText = hlsEncodeArgs({
      inputArg: "/tmp/silent.mp4",
      jobDir: "/tmp/job",
      playlistPath: "/tmp/job/master.m3u8",
      segDuration: 10,
      plan: silentPlan,
    }).join(" ");
    check(
      copyPlan.mode === "copy" &&
        copyPlan.videoAction === "copy" &&
        copyPlan.audioAction === "copy" &&
        copyPlan.label === "Copié sans perte (H.264 + AAC)" &&
        copyPlan.reasons.length === 0 &&
        copyArgsText.includes("-c:v copy -c:a copy") &&
        copyArgsText.includes("-hls_flags independent_segments+temp_file") &&
        silentPlan.mode === "copy" &&
        silentPlan.audioAction === "none" &&
        silentArgsText.includes("-c:v copy -an"),
      "Copie sans perte : H.264 8 bits 4:2:0 + AAC-LC copiés tels quels en HLS chiffré (sans son : -an)"
    );
    check(
      hevc10Plan.mode === "convert" &&
        av1Plan.mode === "convert" &&
        tenBitPlan.mode === "convert" &&
        chroma422Plan.mode === "convert" &&
        rotatedPlan.mode === "convert" &&
        /hevc/.test(hevc10Plan.reasons.join(" ")) &&
        /10 bits/.test(hevc10Plan.reasons.join(" ")) &&
        /av1/.test(av1Plan.reasons.join(" ")) &&
        /10 bits/.test(tenBitPlan.reasons.join(" ")) &&
        /422/.test(chroma422Plan.reasons.join(" ")) &&
        /pivotée/.test(rotatedPlan.reasons.join(" ")) &&
        hevc10Plan.label.includes("Converti en H.264 (CRF 19)"),
      "Conversion obligatoire : HEVC Main 10/HDR10, AV1, H.264 10 bits ou 4:2:2 et vidéos pivotées ne sont pas copiés"
    );
    check(
      mp3Plan.mode === "copy" &&
        mp3Plan.videoAction === "copy" &&
        mp3Plan.audioAction === "convert" &&
        /son converti en AAC 192 kbit/.test(mp3Plan.label) &&
        mp3ArgsText.includes("-c:v copy") &&
        mp3ArgsText.includes("-c:a aac -b:a 192k -ac 2") &&
        heAacPlan.mode === "copy" &&
        heAacPlan.audioAction === "convert",
      "Audio : AAC-LC copié, MP3/HE-AAC/multicanal converti en AAC 192 kbit/s même quand la vidéo est copiée"
    );
    check(
      sparsePlan.mode === "convert" &&
        /trop espacées/.test(sparsePlan.reasons.join(" ")) &&
        lateKeyPlan.mode === "convert" &&
        /première image clé/.test(lateKeyPlan.reasons.join(" ")) &&
        unverifiedPlan.mode === "convert" &&
        /non vérifiées/.test(unverifiedPlan.reasons.join(" ")),
      "Images clés trop espacées, première image clé tardive ou non vérifiées : conversion au lieu d'une copie découpée trop loin"
    );

    // Profil adapté aux faibles cœurs : le preset reste superfast sous 3,5 cœurs
    // et veryfast au-delà, mais la résolution d'origine est toujours conservée.
    const lowLimits = { effectiveCpus: 1.25, effectiveMemBytes: 4 * gb };
    const midLimits = { effectiveCpus: 2, effectiveMemBytes: 4 * gb };
    const highLimits = { effectiveCpus: 8, effectiveMemBytes: 9 * gb };
    const lowProfile = hlsEncodeProfile({}, lowLimits);
    const midProfile = hlsEncodeProfile({}, midLimits);
    const highProfile = hlsEncodeProfile({}, highLimits);
    check(
      lowProfile.preset === "superfast" &&
        midProfile.preset === "superfast" &&
        highProfile.preset === "veryfast" &&
        lowProfile.crf === 19 &&
        lowProfile.audioBitrate === "192k" &&
        !("maxEdge" in lowProfile) &&
        argText.includes("-preset superfast") &&
        argText.includes("-crf 19") &&
        argText.includes(",format=yuv420p"),
      "Preset x264 adapté aux cœurs (superfast / veryfast) avec CRF 19, AAC 192 kbit/s et résolution d'origine conservée"
    );

    // Échantillons réels : copie H.264/AAC, conversion d'une vidéo pivotée,
    // audio MP3 converti, HEVC 10 bits et images clés trop espacées.
    const copyDir = path.join(FULL_DIR, "ffmpeg-copy");
    fs.mkdirSync(copyDir, { recursive: true });
    const copySource = path.join(copyDir, "copy-source.mp4");
    const genCopy = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15:duration=12",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-keyint_min", "15",
        "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
        "-movflags", "+faststart", copySource,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const copyKey = path.join(copyDir, "enc.key");
    fs.writeFileSync(copyKey, Buffer.alloc(16, 7));
    fs.writeFileSync(path.join(copyDir, "enc.keyinfo"), `http://127.0.0.1/key/copy\n${copyKey}\n`);
    const fileCopyPlan = await planHlsFileInput(copySource);
    const copyPlaylistPath = path.join(copyDir, "master.m3u8");
    const copyRun = spawnSync(
      FFMPEG,
      hlsEncodeArgs({
        inputArg: copySource,
        jobDir: copyDir,
        playlistPath: copyPlaylistPath,
        segDuration: 10,
        threads: 2,
        plan: fileCopyPlan,
      }),
      { encoding: "utf8", timeout: 30_000 }
    );
    const copyPlaylist = fs.existsSync(copyPlaylistPath) ? fs.readFileSync(copyPlaylistPath, "utf8") : "";
    const copyDurations = [...copyPlaylist.matchAll(/#EXTINF:([\d.]+)/g)].map((match) => Number(match[1]));
    const copySeg0 = path.join(copyDir, "seg_00000.ts");
    let copySegDec = "";
    if (fs.existsSync(copySeg0)) {
      const decipher = crypto.createDecipheriv("aes-128-cbc", Buffer.alloc(16, 7), Buffer.alloc(16, 0));
      const clear = Buffer.concat([decipher.update(fs.readFileSync(copySeg0)), decipher.final()]);
      copySegDec = path.join(copyDir, "seg_00000.clear.ts");
      fs.writeFileSync(copySegDec, clear);
    }
    const copySegCheck = copySegDec
      ? spawnSync(FFMPEG, ["-v", "error", "-i", copySegDec, "-f", "null", "-"], {
          encoding: "utf8",
          timeout: 20_000,
          env: ffmpegSpawnEnv(FFMPEG),
        })
      : { status: null };
    check(
      genCopy.status === 0 &&
        fileCopyPlan.mode === "copy" &&
        fileCopyPlan.videoAction === "copy" &&
        fileCopyPlan.audioAction === "copy" &&
        fileCopyPlan.keyframes?.complete === true &&
        fileCopyPlan.keyframes.maxGap <= 1.1 &&
        copyRun.status === 0 &&
        copyDurations.length >= 2 &&
        copyDurations[0] >= 9.5 && copyDurations[0] <= 10.5 &&
        copyDurations.reduce((sum, value) => sum + value, 0) >= 11.5 &&
        copySegCheck.status === 0,
      `Échantillon H.264/AAC réel : copie sans perte en segments HLS ~10 s (${copyDurations.join(" + ")} s), segments déchiffrés lisibles`
    );
    const preparedStream = await planHlsStreamInput(Readable.from(fs.readFileSync(copySource)), { probeDir: copyDir });
    let replayBytes = 0;
    for await (const chunk of preparedStream.stream) replayBytes += chunk.length;
    check(
      preparedStream.plan.mode === "copy" &&
        preparedStream.plan.videoAction === "copy" &&
        replayBytes === fs.statSync(copySource).size,
      "Flux d'envoi : format détecté sans perdre un octet, début mémorisé puis rejoué devant FFmpeg pour la copie sans perte"
    );
    const rotatedSource = path.join(copyDir, "rotated.mp4");
    const genRot = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-display_rotation", "90", "-i", copySource, "-t", "2", "-c", "copy",
        "-movflags", "+faststart", rotatedSource,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const fileRotPlan = await planHlsFileInput(rotatedSource);
    const rotDir = path.join(copyDir, "rot");
    fs.mkdirSync(rotDir, { recursive: true });
    const rotKey = path.join(rotDir, "enc.key");
    fs.writeFileSync(rotKey, Buffer.alloc(16, 9));
    fs.writeFileSync(path.join(rotDir, "enc.keyinfo"), `http://127.0.0.1/key/rot\n${rotKey}\n`);
    const rotRun = spawnSync(
      FFMPEG,
      hlsEncodeArgs({
        inputArg: rotatedSource,
        jobDir: rotDir,
        playlistPath: path.join(rotDir, "master.m3u8"),
        segDuration: 10,
        threads: 2,
        plan: fileRotPlan,
      }),
      { encoding: "utf8", timeout: 30_000 }
    );
    const rotSeg0 = path.join(rotDir, "seg_00000.ts");
    let rotClear = "";
    if (fs.existsSync(rotSeg0)) {
      const decipher = crypto.createDecipheriv("aes-128-cbc", Buffer.alloc(16, 9), Buffer.alloc(16, 0));
      rotClear = path.join(rotDir, "seg_00000.clear.ts");
      fs.writeFileSync(rotClear, Buffer.concat([decipher.update(fs.readFileSync(rotSeg0)), decipher.final()]));
    }
    const rotInfo = rotClear
      ? spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-i", rotClear], {
          encoding: "utf8",
          timeout: 20_000,
          env: ffmpegSpawnEnv(FFMPEG),
        })
      : { stderr: "" };
    const rotVideoLine = rotInfo.stderr.split(/\r?\n/).find((line) => /Stream #.*Video: h264/.test(line)) || "";
    const rotDim = /,\s*(\d{2,5})x(\d{2,5})/.exec(rotVideoLine);
    const rotArgs = hlsEncodeArgs({
      inputArg: rotatedSource,
      jobDir: rotDir,
      playlistPath: path.join(rotDir, "master.m3u8"),
      segDuration: 10,
      plan: fileRotPlan,
    }).join(" ");
    check(
      genRot.status === 0 &&
        fileRotPlan.mode === "convert" &&
        fileRotPlan.videoAction === "convert" &&
        fileRotPlan.audioAction === "copy" &&
        /pivotée/.test(fileRotPlan.reasons.join(" ")) &&
        rotArgs.includes("-c:v libx264") &&
        rotArgs.includes("-crf 19") &&
        rotArgs.includes("-c:a copy") &&
        rotRun.status === 0 &&
        rotDim &&
        Number(rotDim[1]) === 180 && Number(rotDim[2]) === 320,
      `Vidéo pivotée réelle : convertie en H.264 CRF 19 dans le bon sens (${rotDim ? `${rotDim[1]}×${rotDim[2]}` : "?"}), son AAC copié`
    );
    const mp3Source = path.join(copyDir, "mp3-source.mp4");
    const genMp3 = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-i", copySource, "-t", "2", "-c:v", "copy", "-c:a", "libmp3lame", "-b:a", "96k",
        "-movflags", "+faststart", mp3Source,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const fileMp3Plan = await planHlsFileInput(mp3Source);
    const mp3Dir = path.join(copyDir, "mp3");
    fs.mkdirSync(mp3Dir, { recursive: true });
    const mp3Key = path.join(mp3Dir, "enc.key");
    fs.writeFileSync(mp3Key, Buffer.alloc(16, 5));
    fs.writeFileSync(path.join(mp3Dir, "enc.keyinfo"), `http://127.0.0.1/key/mp3\n${mp3Key}\n`);
    const mp3Run = spawnSync(
      FFMPEG,
      hlsEncodeArgs({
        inputArg: mp3Source,
        jobDir: mp3Dir,
        playlistPath: path.join(mp3Dir, "master.m3u8"),
        segDuration: 10,
        threads: 2,
        plan: fileMp3Plan,
      }),
      { encoding: "utf8", timeout: 30_000 }
    );
    const mp3Seg0 = path.join(mp3Dir, "seg_00000.ts");
    let mp3Clear = "";
    let mp3AudioCodec = "";
    if (fs.existsSync(mp3Seg0)) {
      const decipher = crypto.createDecipheriv("aes-128-cbc", Buffer.alloc(16, 5), Buffer.alloc(16, 0));
      mp3Clear = path.join(mp3Dir, "seg_00000.clear.ts");
      fs.writeFileSync(mp3Clear, Buffer.concat([decipher.update(fs.readFileSync(mp3Seg0)), decipher.final()]));
      const info = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-i", mp3Clear], {
        encoding: "utf8",
        timeout: 20_000,
        env: ffmpegSpawnEnv(FFMPEG),
      });
      const audioLine = info.stderr.split(/\r?\n/).find((line) => /Stream #.*Audio:/.test(line)) || "";
      mp3AudioCodec = /Audio:\s*([A-Za-z0-9_]+)(?:\s*\(([^)]*)\))?/.exec(audioLine) || [];
      mp3AudioCodec = mp3AudioCodec[1] === "aac" ? `aac ${mp3AudioCodec[2] || ""}`.trim() : mp3AudioCodec[1] || "";
    }
    check(
      genMp3.status === 0 &&
        fileMp3Plan.mode === "copy" &&
        fileMp3Plan.videoAction === "copy" &&
        fileMp3Plan.audioAction === "convert" &&
        /son converti en AAC 192 kbit/.test(fileMp3Plan.label) &&
        mp3Run.status === 0 &&
        /^aac( LC)?$/.test(mp3AudioCodec),
      `Vidéo H.264 + audio MP3 réelle : vidéo copiée sans perte, audio converti en AAC (${mp3AudioCodec || "?"})`
    );
    const hevcSource = path.join(copyDir, "hevc10.mp4");
    const genHevc = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=1",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
        "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-x265-params", "log-level=error",
        "-c:a", "aac", "-movflags", "+faststart", hevcSource,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const fileHevcPlan = genHevc.status === 0 ? await planHlsFileInput(hevcSource) : null;
    check(
      genHevc.status === 0 &&
        fileHevcPlan?.mode === "convert" &&
        fileHevcPlan.videoAction === "convert" &&
        fileHevcPlan.audioAction === "copy" &&
        /hevc/.test(fileHevcPlan.reasons.join(" ")) &&
        /10 bits/.test(fileHevcPlan.reasons.join(" ")),
      "Échantillon HEVC Main 10 réel : détecté 10 bits et converti en H.264 CRF 19 (son AAC-LC copié)"
    );
    const sparseSource = path.join(copyDir, "sparse.mp4");
    const genSparse = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=1:duration=25",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "20", "-keyint_min", "20",
        "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-movflags", "+faststart", sparseSource,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const fileSparsePlan = genSparse.status === 0 ? await planHlsFileInput(sparseSource) : null;
    check(
      genSparse.status === 0 &&
        fileSparsePlan?.mode === "convert" &&
        fileSparsePlan.keyframes?.ok === true &&
        fileSparsePlan.keyframes.maxGap > COPY_MAX_KEYFRAME_GAP_SECONDS &&
        /trop espacées/.test(fileSparsePlan.reasons.join(" ")),
      `Images clés trop espacées réelles (${fileSparsePlan?.keyframes?.maxGap ?? "?"} s) : conversion automatique au lieu d'une copie`
    );
  }

  console.log("7n. Téléchargement d'un lien : progression, délais, flux tronqué et journaux");
  const statusJsDownload = fs.readFileSync(path.join(ROOT, "public", "js", "status.js"), "utf8");
  check(
    REMOTE_IDLE_TIMEOUT_MS === 60_000 &&
      REMOTE_TOTAL_TIMEOUT_MS === 2 * 60 * 60 * 1000 &&
      remoteUrlForLog("https://user:pass@exemple.com/a/video.mp4?token=secret#part") ===
        "https://exemple.com/a/video.mp4",
    "Délais par défaut du lien (60 s sans données, 2 h au total) et URL de journal sans secrets"
  );
  check(
    formatRemoteDuration(7199) === "2 h" &&
      formatRemoteDuration(3600) === "1 h" &&
      formatRemoteDuration(3601) === "1 h" &&
      formatRemoteDuration(-5) === "0 s" &&
      formatRemoteDuration(NaN) === "0 s",
    "Durée lisible : arrondi des heures sans « 1 h 60 min » et valeurs invalides à 0 s"
  );
  {
    const now = Date.now();
    const over = computeProgress(
      {
        status: "downloading",
        stage: "downloading",
        createdAt: now - 2000,
        downloadStartedAt: now - 2000,
        downloadReceived: 500,
        downloadTotal: 100,
      },
      now
    );
    const future = computeProgress(
      {
        status: "downloading",
        stage: "downloading",
        createdAt: now,
        downloadStartedAt: now + 60_000,
        downloadReceived: 50,
        downloadTotal: 100,
      },
      now
    );
    const negative = computeProgress(
      {
        status: "downloading",
        stage: "downloading",
        createdAt: now - 2000,
        downloadStartedAt: now - 2000,
        downloadReceived: -40,
        downloadTotal: 100,
      },
      now
    );
    check(
      over.downloadPercent === 100 &&
        over.downloadEtaSeconds === 0 &&
        over.downloadSpeed > 0 &&
        over.downloadReceived === 500,
      "Progression du lien : octets reçus au-delà du total bornés à 100 % et temps restant à 0"
    );
    check(
      future.downloadSpeed === null &&
        future.downloadEtaSeconds === null &&
        future.etaSeconds === null &&
        negative.downloadReceived === 0 &&
        negative.downloadPercent === 0 &&
        negative.downloadSpeed === null,
      "Progression du lien : jamais de vitesse ni de temps restant négatifs (date future ou octets négatifs)"
    );
    const fragmented = computeProgress(
      {
        status: "converting",
        stage: "converting",
        createdAt: now - 740_000,
        convertStartedAt: now - 700_000,
        downloadStartedAt: now - 740_000,
        downloadReceived: 2_070_000_000,
        downloadTotal: 6_655_390_374,
        segmentsTotal: 0,
        segmentsGenerated: 17,
        segmentsUploaded: 17,
        segments: Array.from({ length: 17 }, (_, index) => ({ segment: `seg_${index}.ts` })),
        convertOutTime: 170,
        convertSpeed: 0.2,
        convertDuration: null,
        segDuration: 10,
      },
      now
    );
    check(
      fragmented.percent > 10 &&
        fragmented.percent < 50 &&
        fragmented.segmentsTotal === null &&
        fragmented.segmentsEstimated === null &&
        fragmented.segmentsGenerated === 17 &&
        Number.isFinite(fragmented.etaSeconds) &&
        fragmented.etaSeconds > 60,
      "MP4 fragmenté sans durée d'en-tête lu en flux : pourcentage d'après les octets de la source, pas de faux total 17 / 17 ni de temps restant à 0 s"
    );
  }
  // Statut public assaini : états, étapes, pourcentage et temps estimé.
  {
    const now = Date.now();
    const converting = buildPublicStatus(
      {
        id: "00000000-0000-4000-8000-000000000001",
        status: "converting",
        stage: "converting",
        createdAt: now - 5000,
        convertStartedAt: now - 4000,
        duration: 100,
        convertDuration: 100,
        convertOutTime: 50,
        convertSpeed: 2,
        name: "secret-source-name.mp4",
        sourceRemote: { url: "https://secret.example/video.mp4?token=xyz" },
        owner: "admin",
      },
      now
    );
    const queued = buildPublicStatus(
      { id: "00000000-0000-4000-8000-000000000002", status: "queued", stage: "queued", createdAt: now },
      now
    );
    const ready = buildPublicStatus(
      {
        id: "00000000-0000-4000-8000-000000000003",
        status: "done",
        stage: "done",
        segments: [{ segment: "seg_00001.ts" }],
        createdAt: now - 10000,
        finishedAt: now,
      },
      now
    );
    const failed = buildPublicStatus(
      {
        id: "00000000-0000-4000-8000-000000000004",
        status: "error",
        stage: "error",
        createdAt: now - 3000,
        error: "Échec https://secret.example/video.mp4?token=xyz chemin /data/outputs/x/secret",
      },
      now
    );
    const streaming = buildPublicStatus(
      {
        id: "00000000-0000-4000-8000-000000000005",
        status: "converting",
        stage: "converting",
        createdAt: now - 2000,
        downloadStartedAt: now - 1000,
        downloadReceived: 50,
        downloadTotal: 100,
        duration: 100,
        convertDuration: 100,
        convertOutTime: 0,
        name: "source.mp4",
      },
      now
    );
    const relayUpload = buildPublicStatus(
      {
        id: "00000000-0000-4000-8000-000000000006",
        status: "queued",
        stage: "queued",
        sourceMode: "relay",
        uploadComplete: false,
        size: 1000,
        relayReceived: 500,
        createdAt: now - 1000,
      },
      now
    );
    const allowedKeys = ["ok", "status", "stage", "stageLabel", "percent", "etaSeconds", "ready", "message"];
    check(
      converting.status === "processing" &&
        converting.stage === "converting" &&
        converting.stageLabel === "Conversion de la vidéo" &&
        converting.percent === 30 &&
        converting.etaSeconds === 25 &&
        converting.ready === false &&
        converting.message === null,
      "Statut public : conversion en cours, étape lisible, pourcentage et temps restant estimé"
    );
    check(
      queued.status === "queued" &&
        queued.stage === "queued" &&
        queued.stageLabel === "En file d'attente" &&
        queued.percent === 0 &&
        queued.etaSeconds === null &&
        queued.ready === false,
      "Statut public : média en file d'attente (pas encore commencé)"
    );
    check(
      ready.status === "ready" &&
        ready.stage === "done" &&
        ready.percent === 100 &&
        ready.etaSeconds === 0 &&
        ready.ready === true &&
        ready.message === null,
      "Statut public : média prêt (100 %, temps restant 0)"
    );
    check(
      failed.status === "error" &&
        failed.stage === "error" &&
        failed.stageLabel === "Échec" &&
        failed.message === PUBLIC_ERROR_MESSAGE &&
        failed.ready === false &&
        !JSON.stringify(failed).includes("secret") &&
        !JSON.stringify(failed).includes("token"),
      "Statut public : échec avec message clair générique, sans URL source, chemin ni détail interne"
    );
    check(
      streaming.stage === "converting" &&
        streaming.percent === 10 &&
        streaming.etaSeconds === 1,
      "Statut public : conversion en flux, temps restant repris du téléchargement de la source"
    );
    check(
      relayUpload.status === "processing" &&
        relayUpload.stage === "uploading_source" &&
        relayUpload.stageLabel === "Envoi de la vidéo" &&
        relayUpload.percent === 5 &&
        relayUpload.etaSeconds === 1,
      "Statut public : envoi relayé en cours, étape « Envoi de la vidéo » et progression"
    );
    check(
      [converting, queued, ready, failed, streaming, relayUpload].every((entry) => {
        const keys = Object.keys(entry);
        return keys.length === allowedKeys.length && keys.every((key) => allowedKeys.includes(key));
      }) &&
        !JSON.stringify([converting, streaming]).includes("secret") &&
        !JSON.stringify([converting, streaming]).includes("source.mp4"),
      "Statut public : uniquement les champs publics (jamais nom de fichier, URL source, jeton ou erreur brute)"
    );
  }
  // Liste publique de tous les médias : champs assainis, ordre et liens.
  {
    const now = 1_700_000_000_000;
    const makeJob = (id, status, extra = {}) => ({
      id,
      status,
      stage: status,
      createdAt: now - 1000,
      ...extra,
    });
    const jobs = [
      makeJob("00000000-0000-4000-8000-000000000011", "done", {
        stage: "done",
        segments: [{ segment: "seg_00000.ts" }],
        name: "secret.mp4",
        sourceRemote: { url: "https://secret.example/v.mp4?token=x" },
        workerName: "Worker secret",
        owner: "Rafael",
        error: "boom",
        finishedAt: now,
      }),
      makeJob("00000000-0000-4000-8000-000000000012", "queued", { createdAt: now - 500 }),
      makeJob("00000000-0000-4000-8000-000000000013", "converting", {
        createdAt: now - 5000,
        convertStartedAt: now - 4000,
        duration: 100,
        convertDuration: 100,
        convertOutTime: 50,
        convertSpeed: 2,
      }),
      makeJob("00000000-0000-4000-8000-000000000014", "error", {
        createdAt: now - 300,
        error: "chemin /data/secret et https://secret.example/v.mp4",
      }),
    ];
    const resolveUrls = (job) => ({
      publicPlayerUrl: `/player.html?job=${job.id}&t=jeton-${job.id.slice(-2)}`,
      publicStatusUrl: `/status.html?job=${job.id}&t=jeton-${job.id.slice(-2)}`,
    });
    const list = buildPublicMediaList(jobs, { now, resolveUrls });
    check(
      list.ok === true &&
        list.updatedAt === now &&
        list.count === 4 &&
        list.media.length === 4,
      "Liste publique : réponse ok, date de mise à jour, compteur et tous les médias"
    );
    check(
      list.media[0].status === "processing" &&
        list.media[1].status === "queued" &&
        list.media[2].status === "ready" &&
        list.media[3].status === "error",
      "Liste publique : médias actifs d'abord (en cours, file), puis prêts et échecs"
    );
    check(
      list.media.every((item) => {
        const keys = Object.keys(item);
        return (
          keys.length === PUBLIC_MEDIA_ITEM_KEYS.length &&
          PUBLIC_MEDIA_ITEM_KEYS.every((key) => key in item) &&
          PUBLIC_STATUS_KEYS.every((key) => key in item)
        );
      }) &&
        list.media.every(
          (item) =>
            typeof item.publicPlayerUrl === "string" &&
            item.publicPlayerUrl.startsWith("/player.html?job=") &&
            typeof item.publicStatusUrl === "string" &&
            item.publicStatusUrl.startsWith("/status.html?job=")
        ),
      "Liste publique : mêmes champs publics que l'API par média, plus les liens player et suivi"
    );
    const listJson = JSON.stringify(list.media);
    check(
      !listJson.includes("secret") &&
        !listJson.includes("Worker") &&
        !listJson.includes("Rafael") &&
        !listJson.includes("/data/") &&
        !listJson.includes("sourceRemote") &&
        list.media[0].stage === "converting" &&
        list.media[0].percent === 30 &&
        list.media[0].etaSeconds === 25 &&
        list.media[3].message === PUBLIC_ERROR_MESSAGE,
      "Liste publique : aucun nom de fichier, source, worker, propriétaire, chemin, erreur brute ou détail interne"
    );
    const emptyList = buildPublicMediaList([], { now });
    check(
      emptyList.ok === true && emptyList.count === 0 && Array.isArray(emptyList.media) && emptyList.media.length === 0,
      "Liste publique : liste vide valide sans erreur"
    );
  }
  // Stockage du Dashboard : rapport détaillé et nettoyage sûr.
  {
    const STORAGE_DIR = path.join(FULL_DIR, "storage-unit");
    fs.rmSync(STORAGE_DIR, { recursive: true, force: true });
    const outDir = path.join(STORAGE_DIR, "outputs");
    const tmpDir = path.join(STORAGE_DIR, "tmp");
    const dataSubDir = path.join(STORAGE_DIR, "data");
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(dataSubDir, { recursive: true });
    const readyId = "11111111-1111-4111-8111-111111111111";
    const activeId = "22222222-2222-4222-8222-222222222222";
    const failedId = "33333333-3333-4333-8333-333333333333";
    const orphanId = "44444444-4444-4444-8444-444444444444";
    const write = (rel, content) => {
      const target = path.join(STORAGE_DIR, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const sizeOf = (rel) => fs.statSync(path.join(STORAGE_DIR, rel)).size;
    const oldDate = new Date(Date.now() - STALE_MIN_AGE_MS - 60_000);
    const touchOld = (rel) => fs.utimesSync(path.join(STORAGE_DIR, rel), oldDate, oldDate);
    write(`outputs/${readyId}/job.json`, JSON.stringify({ id: readyId, status: "done", stage: "done", segments: [{ segment: "seg_00000.ts", name: "n", webUri: "https://cdn/x" }], createdAt: Date.now() - 5000, finishedAt: Date.now() }));
    write(`outputs/${readyId}/master.m3u8`, "#EXTM3U\n");
    write(`outputs/${readyId}/enc.key`, Buffer.alloc(16, 7));
    write(`outputs/${readyId}/public-token`, "jeton-public-stable-1234567890abcdef");
    write(`outputs/${readyId}/cover.jpg`, Buffer.alloc(300, 1));
    write(`outputs/${readyId}/source`, Buffer.alloc(600, 2));
    write(`outputs/${readyId}/seg_00000.ts`, Buffer.alloc(120, 3));
    write(`outputs/${readyId}/enc.keyinfo`, "/key/x\n/y\n");
    write(`outputs/${readyId}/.job.json.123.tmp`, "tmp");
    write(`outputs/${activeId}/job.json`, JSON.stringify({ id: activeId, status: "converting", stage: "converting", createdAt: Date.now() }));
    write(`outputs/${activeId}/master.m3u8`, "#EXTM3U\n");
    write(`outputs/${activeId}/enc.key`, Buffer.alloc(16, 8));
    write(`outputs/${activeId}/source`, Buffer.alloc(700, 4));
    write(`outputs/${activeId}/source.part.1`, Buffer.alloc(220, 5));
    write(`outputs/${activeId}/seg_00000.ts`, Buffer.alloc(310, 6));
    write(`outputs/${activeId}/enc.keyinfo`, "active");
    write(`outputs/${failedId}/job.json`, JSON.stringify({ id: failedId, status: "error", stage: "error", createdAt: Date.now() - 5000, error: "secret" }));
    write(`outputs/${failedId}/enc.key`, Buffer.alloc(16, 9));
    write(`outputs/${failedId}/source`, Buffer.alloc(800, 7));
    write(`outputs/${failedId}/seg_00001.ts`, Buffer.alloc(140, 8));
    write(`outputs/${failedId}/enc.keyinfo`, "failed");
    write(`outputs/${orphanId}/source`, Buffer.alloc(900, 9));
    write(`outputs/${orphanId}/seg_00000.ts`, Buffer.alloc(15, 1));
    touchOld(`outputs/${orphanId}`);
    write("outputs/stray.bin", Buffer.alloc(17, 2));
    touchOld("outputs/stray.bin");
    write("users.json", "{\"users\":[]}");
    write("data/media.json", "{}");
    write("data/workers.json", "{\"workers\":[]}");
    write("data/dropbox-backup.json", "{}");
    write("data/url-cache.json", "{}");
    write("data/write.tmp", "abc");
    touchOld("data/write.tmp");
    write("tmp/old-upload.bin", Buffer.alloc(400, 1));
    touchOld("tmp/old-upload.bin");
    write("tmp/fresh-upload.bin", Buffer.alloc(500, 1));

    const diskStub = { totalBytes: 2 * 1024 * 1024 * 1024, freeBytes: 1024 * 1024 * 1024 };
    const report = await buildStorageReport({ dataDir: STORAGE_DIR, disk: diskStub });
    const allEntries = report.groups.flatMap((group) => group.entries);
    const entryAt = (rel) => allEntries.find((entry) => entry.path === rel);
    const expectedRemovable =
      sizeOf(`outputs/${readyId}/source`) +
      sizeOf(`outputs/${readyId}/seg_00000.ts`) +
      sizeOf(`outputs/${readyId}/enc.keyinfo`) +
      sizeOf(`outputs/${readyId}/.job.json.123.tmp`) +
      sizeOf(`outputs/${failedId}/source`) +
      sizeOf(`outputs/${failedId}/seg_00001.ts`) +
      sizeOf(`outputs/${failedId}/enc.keyinfo`) +
      sizeOf(`outputs/${orphanId}/source`) +
      sizeOf(`outputs/${orphanId}/seg_00000.ts`) +
      sizeOf("outputs/stray.bin") +
      sizeOf("tmp/old-upload.bin") +
      sizeOf("data/write.tmp");
    check(
      report.ok === true &&
        report.limits.diskBytes === 1024 * 1024 * 1024 &&
        report.limits.ramBytes === 512 * 1024 * 1024 &&
        WISPBYTE_LIMITS.diskBytes === report.limits.diskBytes &&
        report.disk?.freeBytes === diskStub.freeBytes &&
        report.totals.usedBytes === report.totals.removableBytes + report.totals.protectedBytes &&
        report.totals.removableBytes === expectedRemovable,
      "Stockage : limites Wispbyte (1 Go, 512 Mo), totaux utilisés, protégés et récupérables exacts"
    );
    check(
      allEntries.every(
        (entry) =>
          typeof entry.path === "string" &&
          !entry.path.startsWith("/") &&
          typeof entry.purpose === "string" &&
          entry.purpose.length > 0 &&
          typeof entry.bytes === "number" &&
          entry.bytes >= 0
      ) &&
        !JSON.stringify(report).includes(STORAGE_DIR),
      "Stockage : chaque élément a une taille, un chemin relatif et une utilité lisible, sans chemin absolu"
    );
    check(
      entryAt(`outputs/${readyId}/source`)?.removable === true &&
        entryAt(`outputs/${readyId}/seg_00000.ts`)?.removable === true &&
        entryAt(`outputs/${readyId}/enc.keyinfo`)?.removable === true &&
        entryAt(`outputs/${readyId}/enc.key`)?.removable === false &&
        entryAt(`outputs/${readyId}/master.m3u8`)?.removable === false &&
        entryAt(`outputs/${readyId}/job.json`)?.removable === false &&
        entryAt(`outputs/${readyId}/public-token`)?.removable === false &&
        entryAt(`outputs/${readyId}/cover.jpg`)?.removable === false,
      "Stockage : média prêt — restes supprimables, playlist, clé, suivi, jeton et couverture protégés"
    );
    const activeGroup = report.groups.find((group) => group.id === "active");
    check(
      activeGroup?.entries?.length >= 4 &&
        activeGroup.entries.every((entry) => entry.removable === false) &&
        entryAt(`outputs/${activeId}/source`)?.removable === false &&
        entryAt(`outputs/${activeId}/source.part.1`)?.removable === false &&
        entryAt(`outputs/${activeId}/seg_00000.ts`)?.removable === false &&
        entryAt(`outputs/${activeId}/enc.key`)?.removable === false,
      "Stockage : conversion en cours entièrement protégée (source, parties, segments, clé)"
    );
    check(
      entryAt(`outputs/${failedId}/source`)?.removable === true &&
        Boolean(entryAt(`outputs/${failedId}/source`)?.impact) &&
        entryAt(`outputs/${failedId}/seg_00001.ts`)?.removable === true &&
        entryAt(`outputs/${failedId}/enc.key`)?.removable === false &&
        entryAt(`outputs/${failedId}/job.json`)?.removable === false,
      "Stockage : reste de job en échec supprimable avec avertissement, clé et suivi protégés"
    );
    check(
      entryAt(`outputs/${orphanId}`)?.removable === true &&
        entryAt("outputs/stray.bin")?.removable === true &&
        entryAt("tmp/old-upload.bin")?.removable === true &&
        entryAt("tmp/fresh-upload.bin")?.removable === false &&
        entryAt("data/write.tmp")?.removable === true &&
        entryAt("data/workers.json")?.removable === false &&
        entryAt("data/media.json")?.removable === false &&
        entryAt("users.json")?.removable === false,
      "Stockage : orphelins et temporaires anciens supprimables ; temporaire récent, clés, jetons et comptes protégés"
    );

    const cleaned = await cleanupStorage({ dataDir: STORAGE_DIR, disk: diskStub });
    check(
      cleaned.ok === true &&
        cleaned.freedBytes === expectedRemovable &&
        cleaned.removedFiles === 12 &&
        cleaned.report.totals.removableBytes === 0,
      "Nettoyage : espace libéré et nombre de fichiers supprimés exacts, plus rien de supprimable ensuite"
    );
    check(
      fs.existsSync(path.join(outDir, readyId, "enc.key")) &&
        fs.existsSync(path.join(outDir, readyId, "master.m3u8")) &&
        fs.existsSync(path.join(outDir, readyId, "job.json")) &&
        fs.existsSync(path.join(outDir, readyId, "public-token")) &&
        fs.existsSync(path.join(outDir, readyId, "cover.jpg")) &&
        !fs.existsSync(path.join(outDir, readyId, "source")) &&
        !fs.existsSync(path.join(outDir, readyId, "seg_00000.ts")) &&
        !fs.existsSync(path.join(outDir, readyId, "enc.keyinfo")) &&
        !fs.existsSync(path.join(outDir, readyId, ".job.json.123.tmp")),
      "Nettoyage : média prêt — clé, playlist, suivi, jeton et couverture intacts, restes supprimés"
    );
    check(
      fs.existsSync(path.join(outDir, activeId, "source")) &&
        fs.existsSync(path.join(outDir, activeId, "source.part.1")) &&
        fs.existsSync(path.join(outDir, activeId, "seg_00000.ts")) &&
        fs.existsSync(path.join(outDir, activeId, "enc.key")) &&
        fs.existsSync(path.join(outDir, activeId, "enc.keyinfo")) &&
        fs.existsSync(path.join(outDir, activeId, "master.m3u8")) &&
        fs.existsSync(path.join(outDir, activeId, "job.json")),
      "Nettoyage : conversion en cours intacte (aucun fichier touché)"
    );
    check(
      fs.existsSync(path.join(outDir, failedId, "enc.key")) &&
        fs.existsSync(path.join(outDir, failedId, "job.json")) &&
        !fs.existsSync(path.join(outDir, failedId, "source")) &&
        !fs.existsSync(path.join(outDir, failedId, "seg_00001.ts")) &&
        !fs.existsSync(path.join(outDir, failedId, "enc.keyinfo")),
      "Nettoyage : job en échec — restes supprimés, clé AES et fichier de suivi conservés"
    );
    check(
      !fs.existsSync(path.join(outDir, orphanId)) &&
        !fs.existsSync(path.join(outDir, "stray.bin")) &&
        !fs.existsSync(path.join(tmpDir, "old-upload.bin")) &&
        fs.existsSync(path.join(tmpDir, "fresh-upload.bin")) &&
        !fs.existsSync(path.join(dataSubDir, "write.tmp")) &&
        fs.existsSync(path.join(dataSubDir, "workers.json")) &&
        fs.existsSync(path.join(dataSubDir, "media.json")) &&
        fs.existsSync(path.join(dataSubDir, "dropbox-backup.json")) &&
        fs.existsSync(path.join(dataSubDir, "url-cache.json")) &&
        fs.existsSync(path.join(STORAGE_DIR, "users.json")),
      "Nettoyage : orphelins et temporaires anciens supprimés ; comptes, médias, workers et clés protégés"
    );
  }
  // Sécurité SSRF : les adresses locales et internes sont refusées par défaut.
  {
    let privateMessage = "";
    try {
      await openRemoteMedia(`${remoteBase}/video.mp4`, {
        referer: remoteRequiredReferer,
        origin: remoteRequiredOrigin,
      });
    } catch (err) {
      privateMessage = err?.userMessage || err?.message || "";
    }
    let localhostMessage = "";
    try {
      await openRemoteMedia("http://localhost:4598/video.mp4");
    } catch (err) {
      localhostMessage = err?.userMessage || err?.message || "";
    }
    let metadataMessage = "";
    try {
      await openRemoteMedia("http://169.254.169.254/latest/meta-data");
    } catch (err) {
      metadataMessage = err?.userMessage || err?.message || "";
    }
    check(
      /interne ou locale/i.test(privateMessage) &&
        /interne ou locale/i.test(localhostMessage) &&
        /interne ou locale/i.test(metadataMessage),
      "SSRF : liens vers 127.0.0.1, localhost et 169.254.169.254 refusés par défaut"
    );
    let rebindingMessage = "";
    try {
      await resolveAllowedRemoteAddress(new URL("http://rebind.test/video.mp4"), {}, async () => [
        { address: "127.0.0.1", family: 4 },
      ]);
    } catch (err) {
      rebindingMessage = err?.userMessage || err?.message || "";
    }
    const pinnedAddress = await resolveAllowedRemoteAddress(
      new URL("http://public.test/video.mp4"),
      {},
      async () => [{ address: "93.184.216.34", family: 4 }]
    );
    const pinnedResult = await new Promise((resolve) => {
      pinnedLookup(pinnedAddress)("public.test", {}, (err, address, family) =>
        resolve({ err, address, family })
      );
    });
    check(
      /interne ou locale/i.test(rebindingMessage) &&
        pinnedAddress === "93.184.216.34" &&
        !pinnedResult.err &&
        pinnedResult.address === pinnedAddress &&
        pinnedResult.family === 4 &&
        /requestOnce\(current, headers, \{ signal, pinnedAddress \}\)/.test(
          fs.readFileSync(path.join(ROOT, "lib", "remote-media.js"), "utf8")
        ),
      "SSRF DNS rebinding : adresse privée refusée à la résolution et IP publique épinglée pour la connexion"
    );
  }
  // Lien sans Content-Length (flux chunked).
  {
    const chunked = await openRemoteMedia(`${remoteBase}/chunked.mp4`, {
      idleTimeoutMs: 5000,
      totalTimeoutMs: 15_000,
      allowPrivateHosts: true,
    });
    let chunkedBytes = 0;
    let chunkedError = "";
    try {
      for await (const chunk of chunked.stream) chunkedBytes += chunk.length;
    } catch (err) {
      chunkedError = err?.userMessage || err?.message || "";
    }
    check(
      chunked.kind === "file" &&
        chunked.size === null &&
        chunkedBytes === remoteVideoBytes.length &&
        !chunkedError,
      "Lien sans Content-Length (flux chunked) : taille inconnue mais vidéo entièrement téléchargée"
    );
  }
  // Pages HTML déguisées, limite de 8 Go et redirections dangereuses.
  {
    const expectOpenError = async (url, pattern, label) => {
      let message = "";
      let statusCode = null;
      try {
        const opened = await openRemoteMedia(url, { allowPrivateHosts: true });
        try {
          opened.stream.destroy();
        } catch {}
      } catch (err) {
        message = err?.userMessage || err?.message || "";
        statusCode = err?.statusCode ?? null;
      }
      check(pattern.test(message), label);
      return { message, statusCode };
    };
    await expectOpenError(
      `${remoteBase}/html-as-bin`,
      /page web \(HTML\)/i,
      "Lien qui renvoie du HTML sans en-tête text/html : refusé avec un message clair"
    );
    const big = await expectOpenError(
      `${remoteBase}/verybig.mp4`,
      /dépasse la limite de 8 Go/,
      "Lien annoncé au-delà de 8 Go (Content-Length) : refusé avant téléchargement"
    );
    check(big.statusCode === 413, "Lien au-delà de 8 Go : erreur HTTP 413");
    await expectOpenError(
      `${remoteBase}/redirect-loop.mp4`,
      /trop de redirections/i,
      "Redirections en boucle : refusées avec un message clair"
    );
    await expectOpenError(
      `${remoteBase}/redirect-ftp.mp4`,
      /http:\/\/ et https:\/\//i,
      "Redirection vers un protocole non HTTP(S) : refusée"
    );
  }
  // Consommateur plus lent que le réseau : le délai sans données ne doit pas
  // couper un téléchargement sain (backpressure).
  {
    const drip = await openRemoteMedia(`${remoteBase}/drip.mp4`, {
      idleTimeoutMs: 150,
      totalTimeoutMs: 10_000,
      allowPrivateHosts: true,
    });
    let dripBytes = 0;
    let dripError = "";
    try {
      for await (const chunk of drip.stream) {
        dripBytes += chunk.length;
        await sleep(350);
      }
    } catch (err) {
      dripError = err?.userMessage || err?.message || "";
    }
    check(
      dripBytes === remoteVideoBytes.length && !dripError,
      "Lien sain lu lentement (backpressure) : le délai sans données ne le coupe pas à tort"
    );
  }
  // Flux source détruit avant la fin : la connexion HTTP source est annulée.
  {
    const cancel = await openRemoteMedia(`${remoteBase}/cancel.mp4`, {
      idleTimeoutMs: 5000,
      totalTimeoutMs: 10_000,
      allowPrivateHosts: true,
    });
    let firstLength = 0;
    for await (const chunk of cancel.stream) {
      firstLength = chunk.length;
      break;
    }
    cancel.stream.destroy();
    const closed = await waitFor(
      async () => remoteServerClosed.get("/cancel.mp4") === true,
      3000,
      "fermeture de la connexion source après destruction du flux"
    ).catch(() => false);
    check(
      firstLength > 0 && closed === true,
      "Flux source détruit avant la fin : la connexion HTTP est annulée (pas de socket laissé ouvert)"
    );
  }
  // Lien qui traîne au-delà du délai total : erreur claire côté flux.
  {
    const slow = await openRemoteMedia(
      `${remoteBase}/slow.mp4?token=secret-remote-token-xyz`,
      {
        referer: remoteRequiredReferer,
        origin: remoteRequiredOrigin,
        idleTimeoutMs: 5000,
        totalTimeoutMs: 400,
        allowPrivateHosts: true,
      }
    );
    let totalTimeoutMessage = "";
    try {
      for await (const _chunk of slow.stream) {
        // consommation complète
      }
    } catch (err) {
      totalTimeoutMessage = err?.userMessage || err?.message || "";
    }
    check(
      slow.kind === "file" && slow.size === remoteVideoBytes.length &&
        /délai total/i.test(totalTimeoutMessage),
      "Lien trop lent : abandon au-delà du délai total avec un message clair"
    );
  }
  // Lien qui n'envoie plus de données : erreur claire côté flux.
  {
    const stalled = await openRemoteMedia(`${remoteBase}/stall.mp4`, {
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
      idleTimeoutMs: 300,
      totalTimeoutMs: 5000,
      allowPrivateHosts: true,
    });
    let idleMessage = "";
    try {
      for await (const _chunk of stalled.stream) {
        // consommation complète
      }
    } catch (err) {
      idleMessage = err?.userMessage || err?.message || "";
    }
    check(
      /aucune donnée reçue|n'envoie plus de données/i.test(idleMessage),
      "Lien sans données : abandon après le délai sans données avec un message clair"
    );
  }
  // Lien vide : refusé dès l'ouverture (avant la création du job).
  remoteRes = await admin1.request("POST", "/upload-url", {
    json: {
      url: `${remoteBase}/empty.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 502 && /vide/i.test(remoteRes.data?.error || ""),
    "Lien sans contenu (fichier vide) : refusé avec un message clair"
  );

  // Serveur 5 : file distribuée sans worker local. Un lien n'est JAMAIS
  // téléchargé sur le disque du serveur : l'URL part dans le job et le worker
  // télécharge directement depuis l'origine.
  const admin5n = makeClient(server5.base);
  const anon5 = makeClient(server5.base);
  eq(
    (await admin5n.login(ADMIN_USER, ADMIN_PASS)).status,
    200,
    "Reconnexion admin sur le serveur 5 pour le téléchargement par lien"
  );
  res = await admin5n.request("POST", "/api/workers", { json: { name: "Worker lien", concurrency: 1 } });
  const lienToken = res.data?.token || "";
  const lienWorkerId = res.data?.worker?.id || "";
  const lienApi = async (pathname, body, headers = {}) => {
    const response = await fetch(`${server5.base}${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lienToken}`,
        "X-Worker-Name": "Worker lien",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body || {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  let workerRes = null;
  check(Boolean(lienToken) && UUID_RE_TEST(lienWorkerId), "Worker dédié aux liens créé pour les tests de la file distribuée");

  // 1) Lien de 2 Go, plus gros que le disque de Wispbyte (1 Go) : le serveur
  // accepte tout de suite et ne télécharge rien.
  const hugeId = crypto.randomUUID();
  const hugeStartedAt = Date.now();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: hugeId,
      seg: 2,
      url: `${remoteBase}/huge.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const hugeAckMs = Date.now() - hugeStartedAt;
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === hugeId && hugeAckMs < 1500,
    "Lien de 2 Go (> disque du serveur) accepté en 202 tout de suite, sans téléchargement sur le serveur"
  );
  const hugeJob = await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${hugeId}`);
      return jobRes.status === 200 && jobRes.data ? jobRes.data : null;
    },
    5000,
    "job du lien géant en file"
  );
  check(
    hugeJob.status === "queued" &&
      /En attente de traitement/i.test(hugeJob.stageLabel || "") &&
      hugeJob.workerName === null &&
      hugeJob.active === true &&
      hugeJob.size === 2 * 1024 * 1024 * 1024 &&
      hugeJob.stage !== "downloading",
    "Lien distribué : job en attente d'un worker avec la taille annoncée, sans étape de téléchargement serveur"
  );
  const hugeLink = remoteRes.data?.publicPlayerUrl || "";
  const hugeToken = new URL(hugeLink || "http://x/", "http://x").searchParams.get("t") || "";
  check(
    hugeLink.startsWith(`/player.html?job=${hugeId}&t=`) &&
      /^[A-Za-z0-9_-]{24,64}$/.test(hugeToken) &&
      remoteRes.data?.publicStatusUrl === `/status.html?job=${hugeId}&t=${hugeToken}` &&
      hugeJob.publicPlayerUrl === hugeLink &&
      hugeJob.publicStatusUrl === remoteRes.data?.publicStatusUrl,
    "Lien public du player et lien de suivi disponibles dès la création du job (avant tout traitement)"
  );
  const hugeWaitVisit = await openPublicPlayer(anon5, hugeId, hugeToken);
  check(
    hugeWaitVisit.res.status === 200 &&
      hugeWaitVisit.html.includes("/js/player.js") &&
      hugeWaitVisit.html.includes("waitPercent") &&
      hugeWaitVisit.html.includes("waitEta") &&
      hugeWaitVisit.html.includes("waitProgressFill") &&
      hugeWaitVisit.play?.job === hugeId &&
      hugeWaitVisit.play?.state === "queued" &&
      !hugeWaitVisit.play?.token &&
      hugeWaitVisit.play?.statusPath === `/api/public/status/${hugeId}`,
    "Player sur un média en file : page d'attente propre, sans jeton de lecture, avec pourcentage et temps estimé"
  );
  const hugeStatus = await anon5.request(
    "GET",
    `/api/public/status/${hugeId}?t=${encodeURIComponent(hugeToken)}`
  );
  check(
    hugeStatus.status === 200 &&
      hugeStatus.data?.status === "queued" &&
      hugeStatus.data?.stage === "queued" &&
      hugeStatus.data?.stageLabel === "En file d'attente" &&
      hugeStatus.data?.percent === 0 &&
      hugeStatus.data?.etaSeconds === null &&
      hugeStatus.data?.ready === false &&
      hugeStatus.data?.message === null,
    "Statut public d'un job en file : état « queued », étape lisible, 0 % et temps en attente d'estimation"
  );
  const hugeList = await anon5.request("GET", "/api/public/status", {
    headers: { "X-API-Key": PUBLIC_STATUS_TEST_KEY },
  });
  const hugeListMedia = Array.isArray(hugeList.data?.media) ? hugeList.data.media : [];
  const hugeListItem = hugeListMedia.find(
    (item) => typeof item.publicPlayerUrl === "string" && item.publicPlayerUrl.includes(`job=${hugeId}&`)
  );
  check(
    hugeList.status === 200 &&
      hugeListItem?.status === "queued" &&
      hugeListItem?.stageLabel === "En file d'attente" &&
      hugeListItem?.percent === 0 &&
      hugeListItem?.publicStatusUrl === `/status.html?job=${hugeId}&t=${hugeToken}`,
    "Liste publique : un média en file apparaît avec son état, son étape, 0 % et son lien de suivi"
  );
  const hugeDisk = JSON.parse(fs.readFileSync(path.join(DIR5, "outputs", hugeId, "job.json"), "utf8"));
  check(
    !fs.existsSync(path.join(DIR5, "outputs", hugeId, "source")) &&
      fs.existsSync(path.join(DIR5, "outputs", hugeId, "enc.key")),
    "Lien distribué : aucun fichier source écrit sur le disque du serveur"
  );
  check(
    hugeDisk.sourceMode === "remote" &&
      String(hugeDisk.sourceRemote?.url || "").startsWith(`${remoteBase}/huge.mp4`) &&
      hugeDisk.sourceRemote?.referer === remoteRequiredReferer &&
      hugeDisk.sourceRemote?.origin === remoteRequiredOrigin &&
      hugeDisk.sourceRemote?.size === 2 * 1024 * 1024 * 1024,
    "Lien distribué : URL source, taille et en-têtes Referer/Origin stockés dans le job pour le worker"
  );
  await waitFor(
    async () => remoteStats.hugeClosed >= 1,
    3000,
    "fermeture de la connexion sonde du lien géant"
  ).catch(() => false);
  check(
    remoteStats.hugeClosed >= 1,
    "Lien géant : le serveur lit seulement les premiers octets (en-têtes) puis coupe la connexion"
  );
  workerRes = await lienApi("/api/workers/claim", {
    name: "Worker lien",
    concurrency: 1,
    hasTikTok: false,
  });
  const claimHuge = workerRes.data?.job;
  check(
    workerRes.status === 200 && claimHuge?.id === hugeId &&
      claimHuge?.sourceRemote?.url?.startsWith(`${remoteBase}/huge.mp4`) &&
      claimHuge?.sourceRemote?.referer === remoteRequiredReferer &&
      claimHuge?.sourceRemote?.origin === remoteRequiredOrigin &&
      claimHuge?.size === 2 * 1024 * 1024 * 1024,
    "Claim distribué : le worker reçoit l'URL directe, les en-têtes et la taille (pas un fichier serveur)"
  );
  const remoteSourceRes = await fetch(`${server5.base}/api/workers/jobs/${hugeId}/source`, {
    headers: {
      Authorization: `Bearer ${lienToken}`,
      "X-Worker-Name": "Worker lien",
      "X-Worker-Lease": claimHuge?.leaseId || "",
    },
  });
  const remoteSourceBody = await remoteSourceRes.json().catch(() => ({}));
  check(
    remoteSourceRes.status === 400 && /lien/i.test(remoteSourceBody?.error || ""),
    "Lien distribué : le serveur refuse de servir la source (le worker doit télécharger depuis l'URL)"
  );
  workerRes = await lienApi(`/api/workers/jobs/${hugeId}/fail`, {
    leaseId: claimHuge?.leaseId,
    error: "Test : lien géant non traité",
    retryable: false,
  });
  eq(workerRes.status, 200, "Lien géant libéré proprement pour le test");

  // 2) Worker réel : téléchargement direct depuis le lien d'origine, conversion
  // et envoi TikTok, sans aucune source sur le disque du serveur.
  worker5 = await startWorkerProcess(DIR5_WORKER, {
    WORKER_SERVER_URL: server5.base,
    WORKER_TOKEN: lienToken,
    WORKER_NAME: "Worker lien",
    WORKER_CONCURRENCY: "1",
    WORKER_POLL_MS: "150",
    WORKER_HEARTBEAT_MS: "400",
    WORKER_RANGE_CONNECTIONS: "4",
    REMOTE_ALLOW_PRIVATE_HOSTS: "1",
    REMOTE_IDLE_TIMEOUT_MS: "1500",
  });
  await waitFor(
    async () => {
      const response = await admin5n.request("GET", "/api/workers");
      const view = response.data?.workers?.find((worker) => worker.id === lienWorkerId);
      return view && view.online;
    },
    10_000,
    "connexion du worker qui télécharge les liens"
  );
  const remoteDoneId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: remoteDoneId,
      seg: 2,
      url: `${remoteBase}/video.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === remoteDoneId,
    "Lien distribué : accepté en 202 pour un téléchargement direct par le worker"
  );
  const remoteDoneJob = await waitJob(admin5n, remoteDoneId, 60_000);
  check(
    remoteDoneJob.status === "done" &&
      remoteDoneJob.segmentsTotal >= 1 &&
      remoteDoneJob.name === "source-video.mp4",
    "Lien distribué : le worker télécharge depuis le lien d'origine (Referer/Origin) et convertit"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", remoteDoneId, "source")),
    "Lien distribué : la vidéo source n'est jamais écrite sur le disque du serveur"
  );
  await waitFor(
    async () => !fs.existsSync(path.join(DIR5_WORKER, "outputs", remoteDoneId)),
    10_000,
    "nettoyage du dossier de travail du worker après le lien"
  );
  check(
    !fs.existsSync(path.join(DIR5_WORKER, "outputs", remoteDoneId)),
    "Worker : dossier de travail nettoyé après le lien"
  );

  // 2b) Démarrage de FFmpeg avant la fin du téléchargement (lien séquentiel).
  console.log("7n-1. Worker : FFmpeg démarre pendant le téléchargement d'un lien");
  const streamId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: streamId,
      seg: 2,
      url: `${remoteBase}/slow-stream.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === streamId,
    "Lien lent : accepté en 202 pour un démarrage en flux"
  );
  const streamLink = remoteRes.data?.publicPlayerUrl || "";
  const streamToken = new URL(streamLink || "http://x/", "http://x").searchParams.get("t") || "";
  const streamWaitVisit = await openPublicPlayer(anon5, streamId, streamToken);
  check(
    streamWaitVisit.res.status === 200 &&
      streamWaitVisit.html.includes("/js/player.js") &&
      streamWaitVisit.html.includes("waitDetails") &&
      streamWaitVisit.play?.job === streamId &&
      ["queued", "processing"].includes(streamWaitVisit.play?.state) &&
      !streamWaitVisit.play?.token &&
      typeof streamWaitVisit.play?.statusPath === "string",
    "Lien player disponible dès la création d'un lien en traitement : écran d'attente au lieu d'une erreur"
  );
  let sawStreamingMidDownload = null;
  let sawPublicStreamStatus = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${streamId}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "converting" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < remoteVideoBytes.length &&
        Number(data.downloadTotal) === remoteVideoBytes.length &&
        remoteStats.slowStreamCompleted === 0
      ) {
        const pub = await anon5.request(
          "GET",
          `/api/public/status/${streamId}?t=${encodeURIComponent(streamToken)}`
        );
        if (
          pub.status === 200 &&
          pub.data?.status === "processing" &&
          pub.data?.stage === "converting" &&
          Number.isFinite(pub.data?.percent) &&
          pub.data.percent >= 10 &&
          pub.data.percent < 100 &&
          Number.isFinite(pub.data?.etaSeconds) &&
          pub.data.etaSeconds >= 0
        ) {
          sawPublicStreamStatus = pub.data;
          sawStreamingMidDownload = {
            received: data.downloadReceived,
            total: data.downloadTotal,
            percent: data.downloadPercent,
          };
          return true;
        }
      }
      return false;
    },
    10000,
    "progression et temps estimé du statut public pendant la conversion en flux"
  ).catch(() => null);
  const streamJob = await waitJob(admin5n, streamId, 60000);
  const workerLinkLogs = worker5.logs.join("");
  check(
    sawStreamingMidDownload !== null &&
      streamJob.status === "done" &&
      streamJob.segmentsTotal >= 1 &&
      remoteStats.slowStreamRangeRequests === 0,
    "Lien en flux : FFmpeg démarre avant la fin du téléchargement, octets et pourcentage suivis dans le job, conversion terminée"
  );
  check(
    /conversion en flux/.test(workerLinkLogs) && /-i pipe:0/.test(workerLinkLogs),
    "Worker : FFmpeg reçoit la source sur pipe:0 sans attendre la fin du téléchargement"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", streamId, "source")),
    "Lien en flux : aucune source stockée sur le disque du serveur"
  );
  check(
    sawPublicStreamStatus !== null &&
      sawPublicStreamStatus.stageLabel === "Conversion de la vidéo" &&
      sawPublicStreamStatus.ready === false &&
      sawPublicStreamStatus.message === null,
    "Statut public pendant le traitement : étape de conversion, pourcentage et temps restant estimé"
  );
  const streamReadyVisit = await openPublicPlayer(anon5, streamId, streamToken);
  check(
    streamReadyVisit.res.status === 200 &&
      streamReadyVisit.play?.job === streamId &&
      streamReadyVisit.play?.state === "ready" &&
      /^[A-Za-z0-9_-]{24,64}$/.test(streamReadyVisit.play?.token || "") &&
      streamReadyVisit.html.includes("/js/player.js"),
    "Le même lien player, stable, passe automatiquement de l'attente au lecteur prêt avec un jeton éphémère"
  );
  const streamReadyStatus = await anon5.request(
    "GET",
    `/api/public/status/${streamId}?t=${encodeURIComponent(streamToken)}`
  );
  check(
    streamReadyStatus.status === 200 &&
      streamReadyStatus.data?.status === "ready" &&
      streamReadyStatus.data?.stage === "done" &&
      streamReadyStatus.data?.stageLabel === "Prêt" &&
      streamReadyStatus.data?.percent === 100 &&
      streamReadyStatus.data?.etaSeconds === 0 &&
      streamReadyStatus.data?.ready === true,
    "Statut public après traitement : état prêt (100 %, temps 0)"
  );
  const streamStatusJson = JSON.stringify(streamReadyStatus.data || {});
  check(
    !streamStatusJson.includes(streamId) &&
      !streamStatusJson.includes(streamToken) &&
      !streamStatusJson.includes(remoteBase) &&
      !streamStatusJson.includes("slow-stream") &&
      !/sourceRemote|workerName|downloadReceived|segments|path/i.test(streamStatusJson),
    "Statut public d'un média prêt : aucune URL source, aucun jeton, aucun nom de fichier ni champ interne"
  );
  const streamMedia = await admin5n.request("GET", "/api/media?light=1");
  const streamMediaItem = (streamMedia.data?.items || []).find((item) => item.id === streamId);
  check(
    streamMediaItem?.publicPlayerUrl === streamLink &&
      streamMediaItem?.publicStatusUrl === `/status.html?job=${streamId}&t=${streamToken}`,
    "Même lien public stable dans la fiche média après la fin du traitement"
  );

  // 2c) Repli MP4 avec index moov à la fin, sans Range : téléchargement complet
  // sur le worker, progression « Téléchargement » visible, puis conversion.
  console.log("7n-2. Worker : repli MP4 avec index moov à la fin");
  const moovId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: moovId,
      seg: 2,
      url: `${remoteBase}/moov-end-slow.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === moovId,
    "MP4 à index final : accepté en 202"
  );
  let sawMoovDownloadProgress = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${moovId}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "downloading" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < remoteMoovEndBytes.length &&
        Number(data.downloadTotal) === remoteMoovEndBytes.length &&
        Number.isFinite(data.downloadPercent) &&
        data.downloadPercent < 100
      ) {
        sawMoovDownloadProgress = data.downloadPercent;
        return true;
      }
      return false;
    },
    10000,
    "progression du téléchargement complet du MP4 à index final"
  ).catch(() => null);
  const moovJob = await waitJob(admin5n, moovId, 60000);
  check(
    moovJob.status === "done" &&
      moovJob.segmentsTotal >= 1 &&
      remoteStats.moovEndRangeRequests === 0 &&
      sawMoovDownloadProgress !== null,
    "MP4 moov en fin de fichier : téléchargé en entier (une connexion si Range absent), progression suivie, puis converti"
  );
  check(
    /après téléchargement complet \(MP4 avec index à la fin\)/.test(worker5.logs.join("")),
    "Worker : repli MP4 à index final traité proprement après téléchargement complet"
  );

  // 2d) Téléchargement par plages parallèles (Accept-Ranges + HTTP 206) :
  // 4 connexions, FFmpeg lit la plage 0 pendant que les autres arrivent.
  console.log("7n-3. Worker : téléchargement par plages parallèles et replis");
  const rangesFastId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: rangesFastId,
      seg: 2,
      url: `${remoteBase}/ranges-fast.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === rangesFastId,
    "Lien compatible Range : accepté en 202"
  );
  let sawRangesFastMidDownload = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${rangesFastId}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "converting" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < remoteVideoBytes.length &&
        remoteStats.rangesFastRangeRequests >= 4 &&
        remoteStats.rangesFastMaxActive >= 2
      ) {
        sawRangesFastMidDownload = {
          received: data.downloadReceived,
          ranges: remoteStats.rangesFastRangeRequests,
          maxActive: remoteStats.rangesFastMaxActive,
        };
        return true;
      }
      return false;
    },
    10000,
    "plages parallèles pendant la conversion en flux"
  ).catch(() => null);
  const rangesFastJob = await waitJob(admin5n, rangesFastId, 60000);
  check(
    rangesFastJob.status === "done" &&
      rangesFastJob.segmentsTotal >= 1 &&
      remoteStats.rangesFastRangeRequests >= 5 &&
      remoteStats.rangesFastMaxActive >= 2,
    "Lien avec Accept-Ranges : téléchargé en morceaux ordonnés par plusieurs connexions Range, conversion terminée"
  );
  check(
    sawRangesFastMidDownload !== null,
    "Morceaux ordonnés : FFmpeg démarre sur le premier morceau avant la fin du téléchargement"
  );

  // 7n-3a. Gros lien distant : morceaux de petite taille téléchargés en
  // parallèle, FFmpeg démarre avant la fin du fichier, aucun morceau oublié.
  console.log("7n-3a. Worker : gros lien distant en morceaux ordonnés");
  const rangesBigId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: rangesBigId,
      seg: 2,
      url: `${remoteBase}/ranges-big.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === rangesBigId,
    "Gros lien compatible Range : accepté en 202"
  );
  let sawBigMidDownload = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${rangesBigId}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "converting" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < remoteBigBytes.length &&
        remoteStats.rangesBigMaxActive >= 2
      ) {
        sawBigMidDownload = {
          received: data.downloadReceived,
          requests: remoteStats.rangesBigRangeRequests,
          maxActive: remoteStats.rangesBigMaxActive,
        };
        return true;
      }
      return false;
    },
    15000,
    "gros lien : FFmpeg démarre avant la fin du téléchargement"
  ).catch(() => null);
  const rangesBigJob = await waitJob(admin5n, rangesBigId, 60000);
  check(
    rangesBigJob.status === "done" &&
      rangesBigJob.segmentsTotal >= 1 &&
      remoteStats.rangesBigRangeRequests >= 8 &&
      remoteStats.rangesBigMaxActive >= 2 &&
      remoteStats.rangesBigCompleted >= 8,
    `Gros lien distant : découpé en morceaux ordonnés (${remoteStats.rangesBigRangeRequests} requêtes Range, ${remoteStats.rangesBigMaxActive} connexions simultanées), conversion terminée`
  );
  check(
    sawBigMidDownload !== null,
    "Gros lien distant : FFmpeg démarre dès les premiers morceaux, sans attendre tout le fichier"
  );
  await waitFor(
    async () => !fs.existsSync(path.join(DIR5_WORKER, "outputs", rangesBigId)),
    10_000,
    "nettoyage des morceaux du gros lien sur le worker"
  ).catch(() => false);
  check(
    !fs.existsSync(path.join(DIR5_WORKER, "outputs", rangesBigId)),
    "Gros lien distant : morceaux source supprimés après lecture sur le worker"
  );

  // 7n-3a-bis. MP4 fragmenté (moov vide, sans durée d'en-tête) : progression
  // d'après les octets de la source, pas de faux total ni de temps restant à
  // 0 s, durée finale exacte lue dans la playlist.
  console.log("7n-3a-bis. Worker : MP4 fragmenté sans durée d'en-tête, progression d'après les octets");
  const fragmentedId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: fragmentedId,
      seg: 2,
      url: `${remoteBase}/fragmented-slow.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === fragmentedId,
    "MP4 fragmenté sans durée d'en-tête : accepté en 202"
  );
  let sawFragmentedProgress = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${fragmentedId}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "converting" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < remoteFragBytes.length &&
        data.duration == null &&
        Number(data.segmentsGenerated) >= 1 &&
        Number(data.segmentsUploaded) >= 1
      ) {
        sawFragmentedProgress = {
          percent: data.percent,
          etaSeconds: data.etaSeconds,
          segmentsTotal: data.segmentsTotal,
          segmentsEstimated: data.segmentsEstimated,
          segmentsGenerated: data.segmentsGenerated,
        };
        return true;
      }
      return false;
    },
    20_000,
    "progression d'un MP4 fragmenté pendant la conversion"
  ).catch(() => null);
  const fragmentedJob = await waitJob(admin5n, fragmentedId, 60_000);
  const fragmentedLogs = worker5.logs.join("");
  check(
    fragmentedJob.status === "done" &&
      fragmentedJob.segmentsTotal >= 2 &&
      Math.abs(Number(fragmentedJob.duration) - 20) < 1.5 &&
      remoteStats.fragRangeRequests >= 4 &&
      remoteStats.fragCompleted >= 4 &&
      /durée totale absente de l'en-tête \(MP4 fragmenté\)/.test(fragmentedLogs),
    "MP4 fragmenté lu en flux : durée du premier fragment ignorée par le worker, durée finale exacte (20 s) et conversion terminée"
  );
  check(
    sawFragmentedProgress !== null &&
      sawFragmentedProgress.percent > 10 &&
      sawFragmentedProgress.percent < 50 &&
      sawFragmentedProgress.segmentsTotal == null &&
      sawFragmentedProgress.segmentsEstimated == null &&
      sawFragmentedProgress.segmentsGenerated >= 1 &&
      Number.isFinite(sawFragmentedProgress.etaSeconds) &&
      sawFragmentedProgress.etaSeconds > 0,
    `MP4 fragmenté en cours : pourcentage d'après les octets (${sawFragmentedProgress?.percent ?? "?"} %), aucun faux total ${sawFragmentedProgress?.segmentsGenerated ?? "?"} / ${sawFragmentedProgress?.segmentsGenerated ?? "?"}, temps restant réel (${sawFragmentedProgress?.etaSeconds ?? "?"} s)`
  );

  const rangesMoovId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: rangesMoovId,
      seg: 2,
      url: `${remoteBase}/ranges-moov-end.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === rangesMoovId,
    "MP4 à index final compatible Range : accepté en 202"
  );
  const rangesMoovJob = await waitJob(admin5n, rangesMoovId, 60000);
  check(
    rangesMoovJob.status === "done" &&
      rangesMoovJob.segmentsTotal >= 1 &&
      remoteStats.rangesMoovRangeRequests >= 4 &&
      remoteStats.rangesMoovMaxActive >= 2,
    "Repli MP4 à index final : téléchargement complet par plages parallèles, taille vérifiée, conversion terminée"
  );

  const rangesIgnoredId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: rangesIgnoredId,
      seg: 2,
      url: `${remoteBase}/ranges-ignored.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === rangesIgnoredId,
    "Lien annonçant Range sans le respecter : accepté en 202"
  );
  const rangesIgnoredJob = await waitJob(admin5n, rangesIgnoredId, 60000);
  check(
    rangesIgnoredJob.status === "done" &&
      rangesIgnoredJob.segmentsTotal >= 1 &&
      remoteStats.badRangeRangeRequests >= 1 &&
      /repli sur une connexion/.test(worker5.logs.join("")),
    "Range annoncé mais ignoré (HTTP 200) : repli propre sur une seule connexion, conversion terminée"
  );

  // Plages parallèles coupées en plein milieu : le worker reprend chaque plage
  // à l'octet déjà reçu au lieu de tout relancer.
  console.log("7n-3b. Worker : plages parallèles reprises après coupure");
  const rangesFlakyId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: rangesFlakyId,
      seg: 2,
      url: `${remoteBase}/ranges-flaky.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === rangesFlakyId,
    "Lien à plages instables : accepté en 202"
  );
  const rangesFlakyJob = await waitJob(admin5n, rangesFlakyId, 60_000);
  check(
    rangesFlakyJob.status === "done" &&
      rangesFlakyJob.segmentsTotal >= 1 &&
      remoteStats.flakyCut >= 2 &&
      remoteStats.flakyRangeRequests >= 5 &&
      remoteStats.flakyCompleted >= 4,
    `Plages coupées puis reprises au bon octet : conversion terminée (${remoteStats.flakyCut} coupures, ${remoteStats.flakyRangeRequests} requêtes)`
  );
  await waitFor(
    async () => !fs.existsSync(path.join(DIR5_WORKER, "outputs", rangesFlakyId)),
    10_000,
    "nettoyage des plages sur le worker"
  ).catch(() => false);
  check(
    !fs.existsSync(path.join(DIR5_WORKER, "outputs", rangesFlakyId)),
    "Plages parallèles : fichiers de plages nettoyés sur le worker"
  );

  // 7n-3c. Referer et Origin sur toutes les requêtes du worker : HLS maître et
  // variante, redirection, plages Range, en-tête seul et valeurs recopiées.
  console.log("7n-3c. Worker : Referer et Origin sur toutes les requêtes HTTP");
  remoteAuthLog.length = 0;
  remoteAuthStats.missingHeaders = 0;
  const workerAuthHlsId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerAuthHlsId,
      seg: 2,
      url: `${remoteBase}/auth/hls/master.m3u8`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const workerAuthHlsJob = await waitJob(admin5n, workerAuthHlsId, 60_000);
  const workerAuthHlsEntries = remoteAuthLog.filter((entry) => entry.kind === "hls");
  const workerAuthHlsPaths = workerAuthHlsEntries.map((entry) => entry.path);
  const workerAuthHlsMediaRes = await admin5n.request("GET", "/api/media?light=1");
  const workerAuthHlsMediaItem = (workerAuthHlsMediaRes.data?.items || []).find(
    (item) => item.id === workerAuthHlsId
  );
  check(
    workerAuthHlsJob.size === remoteHlsMediaBytes &&
      workerAuthHlsMediaItem?.size === remoteHlsMediaBytes,
    `Worker + M3U8 (taille inconnue au départ) : taille totale de la source enregistrée à la fin (${workerAuthHlsJob.size} octets) et affichée dans Médias`
  );
  check(
    remoteRes.status === 202 &&
      workerAuthHlsJob.status === "done" &&
      workerAuthHlsJob.segmentsTotal >= 1 &&
      workerAuthHlsPaths.includes("/auth/hls/master.m3u8") &&
      workerAuthHlsPaths.includes("/auth/hls/low/index.m3u8") &&
      workerAuthHlsPaths.includes("/auth/hls/low/init.mp4") &&
      workerAuthHlsPaths.some((p) => /^\/auth\/hls\/low\/seg_\d+\.m4s$/.test(p)) &&
      workerAuthHlsEntries.every(
        (entry) =>
          entry.referer === remoteRequiredReferer &&
          entry.origin === remoteRequiredOrigin &&
          entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Worker + M3U8 (maître, variante, init, segments) : Referer et Origin présents à chaque requête HTTP"
  );

  // HLS en segments MPEG-TS : reproduit le cas master.m3u8 → variante → .ts qui
  // provoquait « FFmpeg a été arrêté (SIGSEGV) » avec le binaire ffmpeg-static.
  remoteAuthLog.length = 0;
  remoteAuthStats.missingHeaders = 0;
  const workerTsHlsId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerTsHlsId,
      seg: 2,
      url: `${remoteBase}/auth/hls-ts/master.m3u8`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const workerTsHlsJob = await waitJob(admin5n, workerTsHlsId, 60_000);
  const workerTsHlsEntries = remoteAuthLog.filter((entry) => entry.kind === "hls-ts");
  const workerTsHlsPaths = workerTsHlsEntries.map((entry) => entry.path);
  const workerTsHlsMediaRes = await admin5n.request("GET", "/api/media?light=1");
  const workerTsHlsMediaItem = (workerTsHlsMediaRes.data?.items || []).find(
    (item) => item.id === workerTsHlsId
  );
  check(
    workerTsHlsJob.size === remoteHlsTsMediaBytes &&
      workerTsHlsMediaItem?.size === remoteHlsTsMediaBytes,
    `Worker + HLS MPEG-TS (taille inconnue au départ) : taille totale de la source enregistrée (${workerTsHlsJob.size} octets) et reportée dans Médias`
  );
  check(
    remoteRes.status === 202 &&
      workerTsHlsJob.status === "done" &&
      workerTsHlsJob.segmentsTotal >= 1 &&
      workerTsHlsPaths.includes("/auth/hls-ts/master.m3u8") &&
      workerTsHlsPaths.includes("/auth/hls-ts/low/index.m3u8") &&
      workerTsHlsPaths.some((p) => /^\/auth\/hls-ts\/low\/seg_\d+\.ts$/.test(p)) &&
      workerTsHlsEntries.every(
        (entry) =>
          entry.referer === remoteRequiredReferer &&
          entry.origin === remoteRequiredOrigin &&
          entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0 &&
      !/FFmpeg a été arrêté \(SIGSEGV\)/.test(worker5.logs.join("")),
    "HLS MPEG-TS (.ts) maître → variante → segments : converti par le worker sans SIGSEGV, Referer et Origin sur chaque requête"
  );

  const workerAuthRedirectId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerAuthRedirectId,
      seg: 2,
      url: `${remoteBase}/auth/redirect.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const workerAuthRedirectJob = await waitJob(admin5n, workerAuthRedirectId, 60_000);
  const workerAuthRedirectEntries = remoteAuthLog.filter(
    (entry) => entry.kind === "redirect" || entry.kind === "redirect-target"
  );
  check(
    remoteRes.status === 202 &&
      workerAuthRedirectJob.status === "done" &&
      workerAuthRedirectEntries.some((entry) => entry.kind === "redirect" && entry.ok) &&
      workerAuthRedirectEntries.some((entry) => entry.kind === "redirect-target" && entry.ok) &&
      workerAuthRedirectEntries.some((entry) => Boolean(entry.range)) &&
      workerAuthRedirectEntries.every(
        (entry) =>
          entry.referer === remoteRequiredReferer &&
          entry.origin === remoteRequiredOrigin &&
          entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Worker + redirection + plages Range : Referer et Origin conservés sur la redirection et chaque plage"
  );

  const workerAuthRefererId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerAuthRefererId,
      seg: 2,
      url: `${remoteBase}/auth/referer-only.mp4`,
      referer: remoteRequiredReferer,
    },
  });
  const workerAuthRefererJob = await waitJob(admin5n, workerAuthRefererId, 60_000);
  const refererEntries = remoteAuthLog.filter((entry) => entry.kind === "referer-only");
  check(
    remoteRes.status === 202 &&
      workerAuthRefererJob.status === "done" &&
      refererEntries.length >= 1 &&
      refererEntries.every(
        (entry) => entry.referer === remoteRequiredReferer && entry.origin === null && entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Lien exigeant seulement Referer : Referer envoyé, aucun Origin inventé, conversion terminée par le worker"
  );

  const workerAuthOriginId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerAuthOriginId,
      seg: 2,
      url: `${remoteBase}/auth/origin-only.mp4`,
      origin: remoteRequiredOrigin,
    },
  });
  const workerAuthOriginJob = await waitJob(admin5n, workerAuthOriginId, 60_000);
  const originEntries = remoteAuthLog.filter((entry) => entry.kind === "origin-only");
  check(
    remoteRes.status === 202 &&
      workerAuthOriginJob.status === "done" &&
      originEntries.length >= 1 &&
      originEntries.every(
        (entry) => entry.origin === remoteRequiredOrigin && entry.referer === null && entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Lien exigeant seulement Origin : Origin envoyé, aucun Referer inventé, conversion terminée par le worker"
  );

  remoteAuthLog.length = 0;
  remoteAuthStats.missingHeaders = 0;
  const workerAuthNormId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: workerAuthNormId,
      seg: 2,
      url: `${remoteBase}/auth/file.mp4`,
      referer: "  Referer: source.example/watch#part  ",
      origin: "https://source.example/some/page/",
    },
  });
  const workerAuthNormJob = await waitJob(admin5n, workerAuthNormId, 60_000);
  const normEntries = remoteAuthLog.filter((entry) => entry.kind === "both");
  check(
    remoteRes.status === 202 &&
      workerAuthNormJob.status === "done" &&
      normEntries.length >= 2 &&
      normEntries.every(
        (entry) =>
          entry.referer === remoteRequiredReferer &&
          entry.origin === remoteRequiredOrigin &&
          entry.ok
      ) &&
      remoteAuthStats.missingHeaders === 0,
    "Referer/Origin recopiés (préfixe, espaces, fragment, chemin) : normalisés puis reçus exacts par la source par le worker"
  );

  // 2e) Envoi local relayé : FFmpeg démarre pendant que le navigateur envoie
  // encore la vidéo, sans stockage de la source sur Wispbyte.
  console.log("7n-4. Worker : FFmpeg démarre pendant un envoi local relayé");
  const slowUpload = startSlowUploadRequest(admin5n, server5.base, samplePath, "Relais lent.mp4", 2, {
    chunks: 14,
    delayMs: 120,
  });
  let sawRelayMidUpload = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${slowUpload.id}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "converting" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < slowUpload.fileBytes.length &&
        slowUpload.progress.finishedBody === false
      ) {
        sawRelayMidUpload = {
          received: data.downloadReceived,
          total: data.downloadTotal,
          sent: slowUpload.progress.sentFileBytes,
        };
        return true;
      }
      return false;
    },
    10000,
    "conversion en flux pendant un envoi local relayé"
  ).catch(() => null);
  const workerRelaySpoolPath = path.join(DIR5_WORKER, "outputs", slowUpload.id, "source");
  let sawWorkerRelaySpool = null;
  if (sawRelayMidUpload) {
    const spoolStat = fs.existsSync(workerRelaySpoolPath)
      ? fs.statSync(workerRelaySpoolPath)
      : null;
    if (spoolStat && spoolStat.size > 0) sawWorkerRelaySpool = spoolStat.size;
  }
  check(
    sawWorkerRelaySpool !== null,
    "Envoi local relayé : la source s'écrit sur le disque du worker pendant l'envoi (découplée de FFmpeg)"
  );
  const slowUploadResult = await slowUpload.promise;
  check(
    slowUploadResult.status === 202 && slowUploadResult.data?.jobId === slowUpload.id,
    "Envoi local lent relayé : accepté en 202 après la fin de l'envoi"
  );
  check(
    String(slowUploadResult.data?.publicPlayerUrl || "").startsWith(
      `/player.html?job=${slowUpload.id}&t=`
    ) &&
      String(slowUploadResult.data?.publicStatusUrl || "").startsWith(
        `/status.html?job=${slowUpload.id}&t=`
      ),
    "Envoi local relayé : le lien public du player et le lien de suivi sont renvoyés dès la réponse d'envoi"
  );
  const relayJob = await waitJob(admin5n, slowUpload.id, 60000);
  check(
    relayJob.status === "done" &&
      relayJob.segmentsTotal >= 1 &&
      sawRelayMidUpload !== null &&
      !fs.existsSync(path.join(DIR5, "outputs", slowUpload.id, "source")),
    "Envoi local relayé : FFmpeg démarre avant la fin de l'envoi, aucune source stockée sur le serveur"
  );
  await waitFor(
    async () => !fs.existsSync(workerRelaySpoolPath),
    10_000,
    "suppression de la source spoolée sur le worker"
  ).catch(() => false);
  check(
    !fs.existsSync(workerRelaySpoolPath),
    "Envoi local relayé : source retirée du disque du worker après réussite"
  );

  // 2e-bis) Gros envoi relayé (WORKER_FULL_SPOOL_MB=0 force le seuil pour le
  // test) : le worker attend la réception complète sur son disque avant de
  // lancer FFmpeg, puis termine. La source reste sur disque pendant l'attente.
  await stopProcess(worker5.child);
  workerLogs.push(...worker5.logs);
  worker5 = await startWorkerProcess(DIR5_WORKER, {
    WORKER_SERVER_URL: server5.base,
    WORKER_TOKEN: lienToken,
    WORKER_NAME: "Worker lien",
    WORKER_CONCURRENCY: "1",
    WORKER_POLL_MS: "150",
    WORKER_HEARTBEAT_MS: "400",
    WORKER_RANGE_CONNECTIONS: "4",
    REMOTE_ALLOW_PRIVATE_HOSTS: "1",
    REMOTE_IDLE_TIMEOUT_MS: "1500",
    WORKER_FULL_SPOOL_MB: "0",
  });
  const fullSpoolUpload = startSlowUploadRequest(
    admin5n,
    server5.base,
    samplePath,
    "Réception complète avant FFmpeg.mp4",
    2,
    { chunks: 14, delayMs: 120 }
  );
  let sawFullSpoolWait = null;
  await waitFor(
    async () => {
      const jobRes = await admin5n.request("GET", `/api/jobs/${fullSpoolUpload.id}`);
      const data = jobRes.data;
      if (
        data &&
        data.stage === "downloading" &&
        Number(data.downloadReceived) > 0 &&
        Number(data.downloadReceived) < fullSpoolUpload.fileBytes.length &&
        fullSpoolUpload.progress.finishedBody === false
      ) {
        sawFullSpoolWait = {
          received: data.downloadReceived,
          total: data.downloadTotal,
          hasSource: fs.existsSync(path.join(DIR5_WORKER, "outputs", fullSpoolUpload.id, "source")),
        };
        return true;
      }
      return false;
    },
    10000,
    "attente de la réception complète avant FFmpeg"
  ).catch(() => null);
  const fullSpoolResult = await fullSpoolUpload.promise;
  const fullSpoolJob = await waitJob(admin5n, fullSpoolUpload.id, 60000);
  const fullSpoolLogs = worker5.logs.join("");
  check(
    sawFullSpoolWait !== null &&
      sawFullSpoolWait.hasSource &&
      fullSpoolResult.status === 202 &&
      fullSpoolJob.status === "done" &&
      /après réception complète sur le disque du worker/.test(fullSpoolLogs) &&
      /thread\(s\) FFmpeg\/x264/.test(fullSpoolLogs) &&
      !fs.existsSync(path.join(DIR5, "outputs", fullSpoolUpload.id, "source")),
    "Gros envoi relayé : réception complète sur le disque du worker avant FFmpeg, ressources FFmpeg journalisées, puis conversion réussie sans source sur le Dashboard"
  );
  await stopProcess(worker5.child);
  workerLogs.push(...worker5.logs);
  worker5 = await startWorkerProcess(DIR5_WORKER, {
    WORKER_SERVER_URL: server5.base,
    WORKER_TOKEN: lienToken,
    WORKER_NAME: "Worker lien",
    WORKER_CONCURRENCY: "1",
    WORKER_POLL_MS: "150",
    WORKER_HEARTBEAT_MS: "400",
    WORKER_RANGE_CONNECTIONS: "4",
    REMOTE_ALLOW_PRIVATE_HOSTS: "1",
    REMOTE_IDLE_TIMEOUT_MS: "1500",
  });

  // 3) Lien tronqué : la vérification Content-Length se fait côté worker, le
  // serveur ne reçoit toujours rien et le job échoue avec un message clair.
  const truncId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: truncId,
      seg: 2,
      url: `${remoteBase}/truncated.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === truncId,
    "Lien tronqué : job créé et suivi en 202"
  );
  const truncJob = await waitJob(admin5n, truncId, 30_000);
  check(
    truncJob.status === "error" &&
      /interrompu|tronqu|incomplet|connexion/i.test(truncJob.error || "") &&
      !fs.existsSync(path.join(DIR5, "outputs", truncId, "source")),
    "Lien tronqué en distribué : échec clair côté worker (taille vérifiée), aucune source sur le serveur"
  );
  const truncLink = remoteRes.data?.publicPlayerUrl || "";
  const truncToken = new URL(truncLink || "http://x/", "http://x").searchParams.get("t") || "";
  const truncStatus = await anon5.request(
    "GET",
    `/api/public/status/${truncId}?t=${encodeURIComponent(truncToken)}`
  );
  check(
    truncStatus.status === 200 &&
      truncStatus.data?.status === "error" &&
      truncStatus.data?.stage === "error" &&
      truncStatus.data?.stageLabel === "Échec" &&
      truncStatus.data?.ready === false &&
      truncStatus.data?.message === PUBLIC_ERROR_MESSAGE &&
      !/http|worker|source|chemin|tiktok/i.test(truncStatus.data?.message || ""),
    "Statut public en échec : message clair et générique, sans détail interne du serveur ni URL source"
  );
  const truncWaitVisit = await openPublicPlayer(anon5, truncId, truncToken);
  check(
    truncWaitVisit.res.status === 200 &&
      truncWaitVisit.play?.job === truncId &&
      truncWaitVisit.play?.state === "error" &&
      truncWaitVisit.play?.errorMessage === PUBLIC_ERROR_MESSAGE &&
      !truncWaitVisit.play?.token,
    "Player public en échec : écran d'erreur clair dans le player, sans jeton de lecture"
  );

  // Player public en attente : mise à jour depuis le statut public puis
  // bascule automatique vers le lecteur dès que le média est prêt.
  {
    const playerRun = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import fs from "node:fs";
import vm from "node:vm";
const code = fs.readFileSync(process.env.PLAYER_JS, "utf8");
const makeEl = () => ({
  hidden: false,
  textContent: "",
  value: "",
  href: "",
  style: {},
  attrs: {},
  classList: {
    _s: new Set(),
    add(c) { this._s.add(c); },
    remove(c) { this._s.delete(c); },
    toggle(c, on) {
      if (on === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
      else if (on) this._s.add(c);
      else this._s.delete(c);
    },
    contains(c) { return this._s.has(c); },
  },
  setAttribute(k, v) { this.attrs[k] = String(v); },
});
const els = {
  video: makeEl(), overlay: makeEl(), overlayText: makeEl(),
  waitDetails: Object.assign(makeEl(), { hidden: true }),
  waitStage: makeEl(), waitProgress: makeEl(), waitProgressFill: makeEl(),
  waitPercent: makeEl(), waitEta: makeEl(),
};
els.overlayText.textContent = "Préparation du lecteur…";
const body = makeEl();
let reloaded = 0;
let calls = 0;
let mid = null;
const fetchMock = async (url) => {
  calls += 1;
  if (calls === 1) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, status: "processing", stage: "converting", stageLabel: "Conversion de la vidéo", percent: 42, etaSeconds: 65, ready: false, message: null }),
    };
  }
  mid = {
    overlayText: els.overlayText.textContent,
    stage: els.waitStage.textContent,
    percent: els.waitPercent.textContent,
    eta: els.waitEta.textContent,
    width: els.waitProgressFill.style.width,
    detailsHidden: els.waitDetails.hidden,
    waitingClass: body.classList.contains("is-waiting"),
    url,
  };
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, status: "ready", stage: "done", stageLabel: "Prêt", percent: 100, etaSeconds: 0, ready: true, message: null }),
  };
};
const sandbox = {
  console,
  URLSearchParams,
  fetch: fetchMock,
  setTimeout: (fn) => setTimeout(fn, 5),
  clearTimeout,
  document: {
    hidden: false,
    body,
    getElementById: (id) => els[id] || null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  },
  navigator: {},
  window: {
    location: {
      search: "?job=11111111-1111-4111-8111-111111111111&t=jetonstable12345678901234567890",
      reload() { reloaded += 1; },
    },
    TK_PUBLIC_PLAY: {
      job: "11111111-1111-4111-8111-111111111111",
      state: "processing",
      statusPath: "/api/public/status/11111111-1111-4111-8111-111111111111",
    },
  },
};
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);
await new Promise((resolve) => setTimeout(resolve, 250));
console.log(JSON.stringify({
  mid,
  reloaded,
  calls,
  finalPercent: els.waitPercent.textContent,
  finalOverlay: els.overlayText.textContent,
  detailsHidden: els.waitDetails.hidden,
}));
`,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, PLAYER_JS: path.join(ROOT, "public", "js", "player.js") },
        encoding: "utf8",
      }
    );
    let out = null;
    try {
      out = JSON.parse((playerRun.stdout || "").trim().split("\n").pop());
    } catch {
      out = null;
    }
    if (!out) console.log("  player-run sortie :", playerRun.stdout, playerRun.stderr);
    check(
      out?.mid?.overlayText === "Traitement de votre média en cours, merci de patienter" &&
        out?.mid?.stage === "Conversion de la vidéo" &&
        out?.mid?.percent === "42 %" &&
        out?.mid?.eta === "Temps estimé restant : ~1 min 05 s" &&
        out?.mid?.width === "42%" &&
        out?.mid?.detailsHidden === false &&
        out?.mid?.waitingClass === true &&
        out?.mid?.url === "/api/public/status/11111111-1111-4111-8111-111111111111?t=jetonstable12345678901234567890",
      "Player public en attente : texte, étape, pourcentage, temps estimé et barre mis à jour depuis le statut public"
    );
    check(
      out?.reloaded === 1 &&
        out?.finalOverlay === "Vidéo prête, ouverture du lecteur…" &&
        out?.finalPercent === "100 %",
      "Player public en attente : bascule automatique vers le lecteur (rechargement) dès que le média est prêt"
    );
  }

  // 4) Lien qui bloque après quelques octets : abandon côté worker selon le
  // délai sans données, job en erreur, connexion refermée.
  const stallId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: stallId,
      seg: 2,
      url: `${remoteBase}/stall.mp4?token=secret-remote-token-xyz`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === stallId,
    "Lien bloqué après quelques octets : job créé et suivi en 202"
  );
  const stallStartedAt = Date.now();
  const stallJob = await waitJob(admin5n, stallId, 30_000);
  const stallMs = Date.now() - stallStartedAt;
  check(
    stallJob.status === "error" &&
      /données|répond|délai/i.test(stallJob.error || "") &&
      stallMs >= 1000 &&
      stallMs < 15000 &&
      !fs.existsSync(path.join(DIR5, "outputs", stallId, "source")),
    "Lien qui n'envoie plus de données en distribué : abandon après le délai, job en erreur clair"
  );

  // Journaux du serveur : lien distribué mis en file, sans paramètres secrets.
  const server5LogText = (server5.logs || []).join("");
  check(
    /\[lien\] ouverture du lien : http:\/\/127\.0\.0\.1:4598\/video\.mp4/.test(server5LogText) &&
      /\[job [0-9a-f-]+\] lien mis en file pour un worker : http:\/\/127\.0\.0\.1:4598\/video\.mp4/.test(server5LogText) &&
      /aucun téléchargement sur le serveur/.test(server5LogText) &&
      /\[job [0-9a-f-]+\] lien mis en file pour un worker : http:\/\/127\.0\.0\.1:4598\/huge\.mp4/.test(server5LogText),
    "Journaux serveur : lien distribué mis en file pour un worker, aucun téléchargement serveur"
  );
  check(
    !server5LogText.includes("secret-remote-token-xyz") &&
      !server5LogText.includes("token="),
    "Journaux serveur : l'URL du lien est journalisée sans ses paramètres secrets"
  );
  check(
    /downloading/.test(fs.readFileSync(path.join(ROOT, "lib", "jobs.js"), "utf8")) &&
      /item\.stage === "downloading"/.test(statusJsDownload) &&
      /item\.downloadSpeed/.test(statusJsDownload) &&
      /formatRate\(item\.downloadSpeed\)/.test(statusJsDownload) &&
      /item\.downloadReceived/.test(statusJsDownload) &&
      /stage === "downloading"/.test(appJsSize) &&
      /job\.downloadSpeed/.test(appJsSize) &&
      /Téléchargement du lien/.test(readmeText) &&
      /REMOTE_IDLE_TIMEOUT_MS/.test(readmeText) &&
      /Flux vide ou tronqué/.test(readmeText),
    "Status et Convertir affichent la progression du téléchargement (mode direct) ; README mis à jour"
  );

  await stopProcess(worker5.child);
  workerLogs.push(...worker5.logs);
  worker5 = null;

  // Lien distribué en échec puis « Reprendre » : Referer et Origin conservés
  // dans job.json et renvoyés au worker suivant.
  await lienApi("/api/workers/heartbeat", {
    name: "Worker lien",
    concurrency: 1,
    hasTikTok: false,
  });
  const resumeAuthId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: resumeAuthId,
      seg: 2,
      url: `${remoteBase}/auth/file.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  const resumeAuthClaim = await lienApi("/api/workers/claim", {
    name: "Worker lien",
    concurrency: 1,
    hasTikTok: false,
  });
  const resumeAuthPayload =
    resumeAuthClaim.data?.job?.id === resumeAuthId ? resumeAuthClaim.data.job : null;
  check(
    remoteRes.status === 202 &&
      resumeAuthPayload?.sourceRemote?.referer === remoteRequiredReferer &&
      resumeAuthPayload?.sourceRemote?.origin === remoteRequiredOrigin,
    "Reprise d'un lien : le claim transmet Referer et Origin au worker"
  );
  const resumeAuthFail = await lienApi(`/api/workers/jobs/${resumeAuthId}/fail`, {
    leaseId: resumeAuthPayload?.leaseId || "",
    error: "Test : échec avant téléchargement du lien",
    retryable: false,
  });
  const resumeAuthAfterFail = await admin5n.request("GET", `/api/jobs/${resumeAuthId}`);
  const resumeAuthRequest = await admin5n.request("POST", `/api/contents/${resumeAuthId}/resume`);
  const resumeAuthDisk = JSON.parse(
    fs.readFileSync(path.join(DIR5, "outputs", resumeAuthId, "job.json"), "utf8")
  );
  const resumeAuthClaim2 = await lienApi("/api/workers/claim", {
    name: "Worker lien",
    concurrency: 1,
    hasTikTok: false,
  });
  const resumeAuthPayload2 =
    resumeAuthClaim2.data?.job?.id === resumeAuthId ? resumeAuthClaim2.data.job : null;
  check(
    resumeAuthFail.status === 200 &&
      resumeAuthAfterFail.data?.status === "error" &&
      resumeAuthRequest.status === 202 &&
      resumeAuthRequest.data?.mode === "queued" &&
      resumeAuthDisk.status === "queued" &&
      resumeAuthDisk.sourceRemote?.referer === remoteRequiredReferer &&
      resumeAuthDisk.sourceRemote?.origin === remoteRequiredOrigin &&
      resumeAuthPayload2?.sourceRemote?.referer === remoteRequiredReferer &&
      resumeAuthPayload2?.sourceRemote?.origin === remoteRequiredOrigin,
    "Lien en échec puis Reprendre : Referer et Origin conservés dans job.json et renvoyés au worker"
  );
  await lienApi(`/api/workers/jobs/${resumeAuthId}/fail`, {
    leaseId: resumeAuthPayload2?.leaseId || "",
    error: "Test : lien non traité après vérification de la reprise",
    retryable: false,
  });

  // 5) Lien toujours en file avant le redémarrage : la source distante reste
  // disponible, il doit rester en attente d'un worker (pas d'échec).
  const restartRemoteId = crypto.randomUUID();
  remoteRes = await admin5n.request("POST", "/upload-url", {
    json: {
      id: restartRemoteId,
      seg: 2,
      url: `${remoteBase}/video.mp4`,
      referer: remoteRequiredReferer,
      origin: remoteRequiredOrigin,
    },
  });
  check(
    remoteRes.status === 202 && remoteRes.data?.jobId === restartRemoteId,
    "Lien distribué en attente créé avant le redémarrage du serveur"
  );

  // 6) Jobs déjà bloqués (dont une vidéo de 2 Go type TBCxVF_h264.mp4 en
  // downloading avec source partielle) : au redémarrage ils échouent avec un
  // message clair et les sources partielles sont nettoyées.
  const writeStuckJob = (id, name, patch, { partial = false } = {}) => {
    const dir = path.join(DIR5, "outputs", id);
    fs.mkdirSync(dir, { recursive: true });
    if (partial) fs.writeFileSync(path.join(dir, "source"), Buffer.alloc(4096));
    fs.writeFileSync(
      path.join(dir, "job.json"),
      JSON.stringify({
        id,
        token: "abcdefghijklmnopqrstuv",
        name,
        segDuration: 2,
        owner: ADMIN_USER,
        queue: "distributed",
        execution: "worker",
        createdAt: Date.now() - 600_000,
        sourceReady: false,
        ...patch,
      })
    );
  };
  const stuckDownloadId = crypto.randomUUID();
  writeStuckJob(
    stuckDownloadId,
    "TBCxVF_h264.mp4",
    {
      status: "downloading",
      stage: "downloading",
      downloadStartedAt: Date.now() - 300_000,
      downloadReceived: 2048,
      downloadTotal: 2 * 1024 * 1024 * 1024,
    },
    { partial: true }
  );
  const stuckQueuedId = crypto.randomUUID();
  writeStuckJob(stuckQueuedId, "Envoi interrompu.mp4", { status: "queued", stage: "queued" });
  const stuckLegacyId = crypto.randomUUID();
  writeStuckJob(stuckLegacyId, "Source disparue.mp4", {
    status: "queued",
    stage: "queued",
    sourceReady: true,
  });

  await stopServer(server5);
  server5 = await startServer(DIR5, 3315, {
    WORKER_LOCAL: "0",
    WORKER_DISTRIBUTED: "on",
    UPLOAD_RELAY_WAIT_MS: "2000",
  });
  await admin5n.login(ADMIN_USER, ADMIN_PASS);
  const restartedDownload = await admin5n.request("GET", `/api/jobs/${stuckDownloadId}`);
  check(
    restartedDownload.data?.status === "error" &&
      /redémarrage/i.test(restartedDownload.data?.error || "") &&
      /lien/i.test(restartedDownload.data?.error || "") &&
      restartedDownload.data?.stageLabel === "Échec" &&
      restartedDownload.data?.active === false &&
      !fs.existsSync(path.join(DIR5, "outputs", stuckDownloadId, "source")),
    "Job bloqué en downloading (TBCxVF_h264.mp4) : échec clair au redémarrage (renvoie le lien), source partielle supprimée"
  );
  const restartedQueued = await admin5n.request("GET", `/api/jobs/${stuckQueuedId}`);
  check(
    restartedQueued.data?.status === "error" &&
      /redémarrage/i.test(restartedQueued.data?.error || "") &&
      /envoi.*vidéo/i.test(restartedQueued.data?.error || "") &&
      restartedQueued.data?.active === false,
    "Job bloqué en queued sans source : échec clair au redémarrage (renvoie la vidéo)"
  );
  const restartedLegacy = await admin5n.request("GET", `/api/jobs/${stuckLegacyId}`);
  check(
    restartedLegacy.data?.status === "error" &&
      /redémarrage/i.test(restartedLegacy.data?.error || "") &&
      /source.*introuvable/i.test(restartedLegacy.data?.error || "") &&
      restartedLegacy.data?.active === false,
    "Job en queued dont la source a disparu : échec clair au redémarrage, jamais coincé"
  );
  const restartedRemoteRes = await admin5n.request("GET", `/api/jobs/${restartRemoteId}`);
  const restartedRemoteDisk = JSON.parse(
    fs.readFileSync(path.join(DIR5, "outputs", restartRemoteId, "job.json"), "utf8")
  );
  check(
    restartedRemoteRes.data?.status === "queued" &&
      /En attente de traitement/i.test(restartedRemoteRes.data?.stageLabel || "") &&
      restartedRemoteRes.data?.active === true &&
      restartedRemoteDisk.sourceMode === "remote" &&
      String(restartedRemoteDisk.sourceRemote?.url || "").startsWith(`${remoteBase}/video.mp4`) &&
      !fs.existsSync(path.join(DIR5, "outputs", restartRemoteId, "source")),
    "Lien distribué encore en file après redémarrage : reste prêt pour un worker (URL conservée, rien sur le disque)"
  );

  // 7) Aucun worker joignable : l'envoi de fichier est refusé proprement avec
  // un message clair, sans créer de job ni de fichier sur le serveur.
  const upNoWorker = startUploadRequest(admin5n, server5.base, samplePath, "Sans worker.mp4", 2);
  const noWorkerRes = await upNoWorker.promise;
  check(
    noWorkerRes.status === 503 && /aucun worker/i.test(noWorkerRes.data?.error || ""),
    "Envoi distribué sans worker joignable : refusé proprement (503, message clair)"
  );
  check(
    !fs.existsSync(path.join(DIR5, "outputs", upNoWorker.id)),
    "Envoi refusé sans worker : aucun dossier ni fichier créé sur le serveur"
  );

  // 8) Worker en ligne mais qui ne récupère pas le flux : échec propre après
  // le délai, message clair, aucune source partielle.
  res = await admin5n.request("POST", "/api/workers", {
    json: { name: "Worker en veille", concurrency: 1 },
  });
  const veilleToken = res.data?.token || "";
  const veilleHeartbeat = await fetch(`${server5.base}/api/workers/heartbeat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${veilleToken}`,
      "X-Worker-Name": "Worker en veille",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Worker en veille", concurrency: 1, hasTikTok: false }),
  });
  check(veilleHeartbeat.status === 200, "Worker en veille connecté pour tester le délai du relais");
  const upRelayTimeout = startUploadRequest(admin5n, server5.base, samplePath, "Relais sans preneur.mp4", 2);
  const relayTimeoutStarted = Date.now();
  const relayTimeoutRes = await upRelayTimeout.promise;
  const relayTimeoutMs = Date.now() - relayTimeoutStarted;
  check(
    relayTimeoutRes.status === 503 &&
      /récupéré la vidéo à temps/i.test(relayTimeoutRes.data?.error || "") &&
      relayTimeoutMs >= 1500 &&
      relayTimeoutMs < 8000,
    "Envoi en flux sans worker qui le récupère : échec propre après le délai (503, message clair)"
  );
  const relayTimeoutJob = await admin5n.request("GET", `/api/jobs/${upRelayTimeout.id}`);
  check(
    relayTimeoutJob.data?.status === "error" &&
      /récupéré|worker/i.test(relayTimeoutJob.data?.error || "") &&
      relayTimeoutJob.data?.active === false &&
      !fs.existsSync(path.join(DIR5, "outputs", upRelayTimeout.id, "source")),
    "Job d'envoi sans worker : échec clair, aucune source partielle sur le disque"
  );

  // 9) Non-régression du mode local (serveur seul) : conversion en flux sans
  // fichier source sur le disque.
  const directLocalMedia = await uploadMedia(admin1, server1.base, samplePath, "Mode local en flux.mp4", 2);
  check(
    directLocalMedia.job.status === "done" &&
      directLocalMedia.job.queue === null &&
      !fs.existsSync(path.join(DIR1, "outputs", directLocalMedia.id, "source")),
    "Non-régression mode direct : conversion en flux, aucune source stockée sur le disque"
  );

  // ---------- Mémoire : caches bornés, lecture disque ciblée, ZIP progressif ----------
  console.log("7o. Mémoire du Dashboard : caches bornés et sauvegardes légères");
  {
    const memDir = path.join(FULL_DIR, "mem-test");
    fs.rmSync(memDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(memDir, "outputs"), { recursive: true });
    const memScript = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      const root = process.env.TEST_ROOT;
      const mod = (name) => import(pathToFileURL(path.join(root, "lib", name)).href);
      const outputs = path.join(process.env.DATA_DIR, "outputs");
      const ids = [];
      const now = Date.now();
      for (let i = 0; i < 70; i++) {
        const id = crypto.randomUUID();
        ids.push(id);
        const dir = path.join(outputs, id);
        fs.mkdirSync(dir, { recursive: true });
        const job = {
          id, status: "done", stage: "done", owner: "admin", name: "Job " + i,
          createdAt: now - (100 - i) * 1000, finishedAt: now - (100 - i) * 1000 + 10,
          segments: [{ segment: "seg_00001.ts", name: id + "-seg_00001", webUri: "uri" + i }],
        };
        fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job));
      }
      const activeId = crypto.randomUUID();
      const activeDir = path.join(outputs, activeId);
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, "job.json"), JSON.stringify({
        id: activeId, status: "converting", stage: "converting", queue: "distributed", name: "Actif", createdAt: now, segments: [],
      }));
      const jobs = await mod("jobs.js");
      const summaries = jobs.listJobSummaries();
      const summary0 = summaries.find((entry) => entry.id === ids[0]);
      for (const id of ids) jobs.getJob(id);
      jobs.getJob(activeId);
      const activeIds = jobs.listActiveJobs().map((job) => job.id);
      const firstPath = path.join(outputs, ids[0], "job.json");
      const rawFirst = JSON.parse(fs.readFileSync(firstPath, "utf8"));
      rawFirst.name = "Relu du disque";
      fs.writeFileSync(firstPath, JSON.stringify(rawFirst) + " ");
      const afterEvict = jobs.listJobs().find((job) => job.id === ids[0]);
      const activePath = path.join(outputs, activeId, "job.json");
      const rawActive = JSON.parse(fs.readFileSync(activePath, "utf8"));
      rawActive.name = "Disque ignoré";
      fs.writeFileSync(activePath, JSON.stringify(rawActive) + " ");
      const activeKept = jobs.listJobs().find((job) => job.id === activeId);
      const diskOnlyId = ids[1];
      jobs.removeJob(diskOnlyId);
      const updated = jobs.updateJob(diskOnlyId, { name: "Modifié" });

      const archive = await mod("archive.js");
      const state = await mod("state.js");
      const writer = archive.createZipWriter();
      writer.add("a.txt", "bonjour");
      writer.add("b.txt", Buffer.from("monde"));
      const written = writer.finish();
      const writtenEntries = archive.readZip(written).map((entry) => [entry.name, entry.data.toString("utf8")]);
      const coverA = crypto.randomUUID();
      const coverB = crypto.randomUUID();
      const workerId = crypto.randomUUID();
      const workersSnapshot = {
        version: 1,
        workers: [{ id: workerId, name: "Worker test", tokenHash: "a".repeat(64), concurrency: 1, createdAt: 1 }],
        priority: [],
      };
      const coverBytes = Buffer.alloc(300 * 1024, 9);
      const stateZip = archive.createZip([
        { name: "manifest.json", data: JSON.stringify({ format: "tkcdn-state", version: 1 }) },
        { name: "users.json", data: JSON.stringify({ users: [{ username: "admin" }] }) },
        { name: "media.json", data: JSON.stringify({ users: {} }) },
        { name: "workers.json", data: JSON.stringify(workersSnapshot) },
        { name: "covers/" + coverA + ".bin", data: coverBytes },
        { name: "covers/" + coverB + ".bin", data: coverBytes },
      ]);
      const workersOnly = state.parseStateWorkersOnly(stateZip);
      const coversOnly = state.extractStateCovers(stateZip, [coverA]);
      console.log(JSON.stringify({
        summaryOk: Boolean(summary0 && summary0.id === ids[0] && summary0.status === "done" && !("segments" in summary0)),
        activeOk: activeIds.includes(activeId) && !activeIds.includes(ids[0]),
        evicted: Boolean(afterEvict && afterEvict.name === "Relu du disque"),
        activeKept: Boolean(activeKept && activeKept.name === "Actif"),
        updateLoaded: Boolean(updated && updated.name === "Modifié"),
        zipOk: writtenEntries.length === 2 && writtenEntries[0][1] === "bonjour" && writtenEntries[1][1] === "monde" && writer.size() === written.length,
        workersOnlyOk: Boolean(workersOnly && workersOnly.workers.length === 1 && workersOnly.workers[0].id === workerId),
        coversOnlyOk: coversOnly.size === 1 && coversOnly.get(coverA)?.equals(coverBytes) && !coversOnly.has(coverB),
      }));
    `;
    const memRun = spawnSync(process.execPath, ["--input-type=module", "-e", memScript], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: memDir,
        TEST_ROOT: ROOT,
        ADMIN_USER: ADMIN_USER,
        ADMIN_PASSWORD: ADMIN_PASS,
        TIKTOK_ORG_ID: "",
        TIKTOK_COOKIE: "",
        DROPBOX_APP_KEY: "",
        DROPBOX_APP_SECRET: "",
        DROPBOX_REFRESH_TOKEN: "",
      },
      encoding: "utf8",
    });
    let memResult = null;
    try {
      memResult = JSON.parse((memRun.stdout || "").trim().split("\n").pop());
    } catch {
      memResult = null;
    }
    if (!memResult) console.log("  mem-test sortie :", memRun.stdout, memRun.stderr);
    check(memResult?.summaryOk === true, "Mémoire : résumés de jobs légers sans la liste des segments");
    check(memResult?.activeOk === true, "Mémoire : listActiveJobs ne garde que les jobs en cours");
    check(memResult?.evicted === true, "Mémoire : les jobs terminés au-delà du plafond sont relus depuis le disque");
    check(memResult?.activeKept === true, "Mémoire : un job actif n'est jamais retiré de la mémoire");
    check(memResult?.updateLoaded === true, "Mémoire : updateJob charge un job du disque s'il n'est pas en mémoire");
    check(memResult?.zipOk === true, "Mémoire : écriture ZIP progressive identique à la lecture (taille comprise)");
    check(memResult?.workersOnlyOk === true, "Mémoire : restauration des workers sans décompresser le reste de la sauvegarde");
    check(memResult?.coversOnlyOk === true, "Mémoire : reprise des couvertures ciblées sans décompresser toute la sauvegarde");
  }

  console.log("7p. Persistance du jeton public (rechargement, redémarrage, restauration)");
  {
    const tokenDir = path.join(FULL_DIR, "token-persist");
    fs.rmSync(tokenDir, { recursive: true, force: true });
    fs.mkdirSync(tokenDir, { recursive: true });
    const commonEnv = {
      ...process.env,
      DATA_DIR: tokenDir,
      TEST_ROOT: ROOT,
      ADMIN_USER: ADMIN_USER,
      ADMIN_PASSWORD: ADMIN_PASS,
      TIKTOK_ORG_ID: "",
      TIKTOK_COOKIE: "",
      DROPBOX_APP_KEY: "",
      DROPBOX_APP_SECRET: "",
      DROPBOX_REFRESH_TOKEN: "",
    };
    const phase1 = `
      import fs from "node:fs";
      import path from "node:path";
      import crypto from "node:crypto";
      const root = process.env.TEST_ROOT;
      const dataDir = process.env.DATA_DIR;
      const media = await import(path.join(root, "lib", "media.js"));
      const a = crypto.randomUUID();
      const b = crypto.randomUUID();
      fs.mkdirSync(path.join(dataDir, "outputs", a), { recursive: true });
      fs.mkdirSync(path.join(dataDir, "outputs", b), { recursive: true });
      const space = media.ensureUserSpace("Rafael");
      const film = space.user.folders[0];
      const folderShare = media.enableFolderPublicShare("Rafael", film.id);
      const tA = media.ensureItemPublicToken("Rafael", a);
      const fileA = fs.readFileSync(path.join(dataDir, "outputs", a, "public-token"), "utf8").trim();
      const stable = media.ensureItemPublicToken("Rafael", a) === tA;
      const tB = media.ensureItemPublicToken("Rafael", b);
      const tBob = media.ensureItemPublicToken("bob", a);
      const resetA = media.resetPublicShareToken("Rafael", a);
      const fileAfterReset = fs.readFileSync(path.join(dataDir, "outputs", a, "public-token"), "utf8").trim();
      const bobAfterReset = media.getMediaState("bob").items[a]?.publicToken || null;
      const play = media.createPublicPlayToken(a, "Rafael", "203.0.113.10");
      const mediaJson = fs.readFileSync(path.join(dataDir, "data", "media.json"), "utf8");
      const result = {
        a, b, folderId: film.id, folderToken: folderShare.token,
        tA, tB, resetA, fileA, fileAfterReset, stable,
        bobReused: tBob === tA, bobAfterReset,
        playToken: play?.token || null,
        mediaJsonHasPlay: Boolean(play?.token) && mediaJson.includes(play.token),
        tokenInMediaJson: mediaJson.includes(resetA),
      };
      fs.writeFileSync(path.join(dataDir, "phase1.json"), JSON.stringify(result));
      console.log(JSON.stringify(result));
    `;
    const run1 = spawnSync(process.execPath, ["--input-type=module", "-e", phase1], {
      cwd: ROOT,
      env: commonEnv,
      encoding: "utf8",
    });
    let p1 = null;
    try {
      p1 = JSON.parse((run1.stdout || "").trim().split("\n").pop());
    } catch {
      p1 = null;
    }
    if (!p1) console.log("  token-persist phase 1 :", run1.stdout, run1.stderr);
    check(Boolean(p1 && /^[A-Za-z0-9_-]{24,64}$/.test(p1.tA || "")), "Jeton public : créé et au bon format");
    check(p1?.stable === true && p1?.tB && p1.tB !== p1.tA, "Jeton public : stable pour un même média, unique par média");
    check(p1?.fileA === p1?.tA && p1?.fileAfterReset === p1?.resetA, "Jeton public : copié avec le contenu dans outputs/<id>/public-token");
    check(p1?.bobReused === true && p1?.bobAfterReset === p1?.resetA, "Jeton public : jamais régénéré quand un autre compte consulte la fiche ; réinitialisation propagée");
    check(p1?.tokenInMediaJson === true, "Jeton public : conservé dans media.json");
    check(p1?.mediaJsonHasPlay === false, "Jeton de lecture éphémère : jamais écrit dans media.json");

    const phase2 = `
      import fs from "node:fs";
      import path from "node:path";
      const root = process.env.TEST_ROOT;
      const dataDir = process.env.DATA_DIR;
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, "phase1.json"), "utf8"));
      const media = await import(path.join(root, "lib", "media.js"));
      // Rechargement du magasin dans un nouveau processus (redémarrage simulé).
      const sameAfterReload = media.ensureItemPublicToken("Rafael", state.a) === state.resetA;
      const tBReload = media.ensureItemPublicToken("Rafael", state.b) === state.tB;
      const folderAccess = media.findPublicFolderAccess(state.folderToken).status === "ok";
      // Jeton de lecture éphémère : mémoire vide dans le nouveau processus.
      const oldPlay = media.verifyPublicPlayToken(state.a, state.playToken, "203.0.113.10").status;
      const play2 = media.createPublicPlayToken(state.b, "Rafael", "203.0.113.10");
      const ephemeralOk = Boolean(play2) && play2.token !== state.tB && play2.token !== state.playToken;
      // Restauration d'une sauvegarde Dropbox antérieure à la création des jetons.
      const local = media.exportMediaStore();
      const backupOld = JSON.parse(JSON.stringify(local));
      for (const space of Object.values(backupOld.users || {})) {
        for (const folder of space.folders || []) delete folder.publicToken;
        for (const entry of Object.values(space.items || {})) delete entry.publicToken;
      }
      const prepared = media.prepareMediaStore(backupOld, local);
      const mergedItem = prepared.users.Rafael.items[state.b]?.publicToken === state.tB;
      const mergedFolder = prepared.users.Rafael.folders.find((f) => f.id === state.folderId)?.publicToken === state.folderToken;
      media.applyMediaStore(prepared);
      const afterRestoreOld = media.ensureItemPublicToken("Rafael", state.b) === state.tB;
      const folderAfterRestore = media.findPublicFolderAccess(state.folderToken).status === "ok";
      // Perte du magasin media.json : le contenu et sa copie de jeton restent.
      fs.rmSync(path.join(dataDir, "data", "media.json"), { force: true });
      const afterLoss = media.ensureItemPublicToken("Rafael", state.a);
      const storeAfterLoss = media.exportMediaStore();
      const result = {
        sameAfterReload, tBReload, folderAccess,
        oldPlay, ephemeralOk,
        mergedItem, mergedFolder, afterRestoreOld, folderAfterRestore,
        lossKeptToken: afterLoss === state.resetA,
        lossStored: storeAfterLoss.users?.Rafael?.items?.[state.a]?.publicToken === state.resetA,
        lossFile: fs.readFileSync(path.join(dataDir, "outputs", state.a, "public-token"), "utf8").trim() === state.resetA,
      };
      console.log(JSON.stringify(result));
    `;
    const run2 = spawnSync(process.execPath, ["--input-type=module", "-e", phase2], {
      cwd: ROOT,
      env: commonEnv,
      encoding: "utf8",
    });
    let p2 = null;
    try {
      p2 = JSON.parse((run2.stdout || "").trim().split("\n").pop());
    } catch {
      p2 = null;
    }
    if (!p2) console.log("  token-persist phase 2 :", run2.stdout, run2.stderr);
    check(p2?.sameAfterReload === true && p2?.tBReload === true, "Rechargement du magasin (nouveau processus) : jeton public identique");
    check(p2?.folderAccess === true, "Redémarrage : lien de dossier /partage/<token> identique");
    check(p2?.oldPlay === "denied" && p2?.ephemeralOk === true, "Jetons de lecture éphémères : en mémoire seulement, liés au processus et à l'IP");
    check(
      p2?.mergedItem === true && p2?.mergedFolder === true && p2?.afterRestoreOld === true && p2?.folderAfterRestore === true,
      "Restauration d'une sauvegarde antérieure aux jetons : jetons média et dossier conservés"
    );
    check(
      p2?.lossKeptToken === true && p2?.lossStored === true && p2?.lossFile === true,
      "Perte de media.json : jeton repris depuis outputs/<id>/public-token et réécrit dans le magasin"
    );
  }

  console.log("7q. Performance : compression, cache HTTP, cache TikTok et sondages");
  {
    const DIR13 = path.join(FULL_DIR, "run13");
    fs.rmSync(DIR13, { recursive: true, force: true });
    fs.mkdirSync(path.join(DIR13, "outputs"), { recursive: true });
    // Copie quelques contenus terminés de DIR1 pour avoir des réponses /api non vides.
    const sourceJobs = fs
      .readdirSync(path.join(DIR1, "outputs"))
      .filter((name) => fs.existsSync(path.join(DIR1, "outputs", name, "job.json")))
      .slice(0, 4);
    for (const id of sourceJobs) {
      const job = JSON.parse(fs.readFileSync(path.join(DIR1, "outputs", id, "job.json"), "utf8"));
      job.owner = ADMIN_USER;
      job.status = "done";
      job.stage = "done";
      const targetDir = path.join(DIR13, "outputs", id);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, "job.json"), JSON.stringify(job), { mode: 0o600 });
      for (const file of ["master.m3u8", "enc.key"]) {
        const src = path.join(DIR1, "outputs", id, file);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(targetDir, file));
      }
    }
    const server13 = await startServer(DIR13, 3323);
    try {
      const admin13 = makeClient(server13.base);
      eq((await admin13.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 13 (performance)");
      const rawHttp = (pathname, headers = {}) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { host: "127.0.0.1", port: 3323, path: pathname, method: "GET", headers },
            (res) => {
              const chunks = [];
              res.on("data", (chunk) => chunks.push(chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) })
              );
            }
          );
          req.on("error", reject);
          req.end();
        });

      // ---------- Fichiers statiques : versions, compression, cache ----------
      const htmlIdentity = await rawHttp("/", { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const htmlBr = await rawHttp("/", { cookie: admin13.cookie, "Accept-Encoding": "br" });
      const htmlText = htmlIdentity.body.toString("utf8");
      check(
        htmlIdentity.status === 200 && /\/style\.css\?v=[a-z0-9]+/.test(htmlText) && /\/js\/app\.js\?v=[a-z0-9]+/.test(htmlText),
        "Page HTML : assets référencés avec leur version (?v=)"
      );
      check(
        htmlBr.headers["content-encoding"] === "br" &&
          htmlBr.body.length < htmlIdentity.body.length * 0.4 &&
          /accept-encoding/i.test(String(htmlBr.headers.vary || "")),
        "Page HTML : compressée en brotli avec Vary: Accept-Encoding"
      );
      check(
        htmlIdentity.headers["cache-control"] === "no-store" && htmlBr.headers["cache-control"] === "no-store",
        "Page HTML : toujours servie sans cache (no-store)"
      );
      const cssVersion = (/\/style\.css\?v=([a-z0-9]+)/.exec(htmlText) || [])[1] || "";
      const cssIdentity = await rawHttp(`/style.css?v=${cssVersion}`, { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const cssGzip = await rawHttp(`/style.css?v=${cssVersion}`, { cookie: admin13.cookie, "Accept-Encoding": "gzip" });
      const cssBr = await rawHttp(`/style.css?v=${cssVersion}`, { cookie: admin13.cookie, "Accept-Encoding": "br" });
      check(
        cssGzip.headers["content-encoding"] === "gzip" &&
          cssBr.headers["content-encoding"] === "br" &&
          cssGzip.body.length < cssIdentity.body.length / 3 &&
          cssBr.body.length < cssGzip.body.length,
        "CSS : gzip et brotli nettement plus légers que l'identité"
      );
      check(
        /immutable/.test(String(cssBr.headers["cache-control"] || "")) &&
          /max-age=31536000/.test(String(cssBr.headers["cache-control"] || "")),
        "Asset versionné (?v=) : cache long immutable"
      );
      const cssQZero = await rawHttp(`/style.css?v=${cssVersion}`, {
        cookie: admin13.cookie,
        "Accept-Encoding": "br;q=0, gzip",
      });
      check(cssQZero.headers["content-encoding"] === "gzip", "Accept-Encoding avec q=0 : brotli refusé, gzip utilisé");
      const cssPlain = await rawHttp("/style.css", { cookie: admin13.cookie, "Accept-Encoding": "gzip" });
      check(
        /must-revalidate/.test(String(cssPlain.headers["cache-control"] || "")) &&
          !/immutable/.test(String(cssPlain.headers["cache-control"] || "")),
        "Asset sans version : revalidation obligatoire (pas d'immutable)"
      );
      const css304 = await rawHttp(`/style.css?v=${cssVersion}`, {
        cookie: admin13.cookie,
        "Accept-Encoding": "br",
        "If-None-Match": cssBr.headers.etag,
      });
      check(css304.status === 304 && css304.body.length === 0 && Boolean(cssBr.headers.etag), "Asset : ETag et réponse 304 sans corps");
      const swRes = await rawHttp("/sw.js", { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const jpegBlocksRes = await rawHttp("/js/jpeg-blocks.js", { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const playerSwSource = fs.readFileSync(path.join(ROOT, "public", "js", "player.js"), "utf8");
      check(
        swRes.status === 404 &&
          jpegBlocksRes.status === 404 &&
          !/serviceWorker/.test(playerSwSource) &&
          !/sw\.js/.test(playerSwSource),
        "Plus de service worker : sw.js et js/jpeg-blocks.js absents, le player ne les enregistre plus"
      );
      const hlsIdentity = await rawHttp("/vendor/hls.min.js", { "Accept-Encoding": "identity" });
      const hlsBr = await rawHttp("/vendor/hls.min.js", { "Accept-Encoding": "br" });
      check(
        hlsIdentity.status === 200 && hlsBr.headers["content-encoding"] === "br" && hlsBr.body.length < hlsIdentity.body.length / 2,
        "hls.js : compressé en brotli"
      );
      const hlsLightFile = fs.readFileSync(path.join(ROOT, "node_modules", "hls.js", "dist", "hls.light.min.js"));
      check(
        hlsIdentity.body.length === hlsLightFile.length && hlsIdentity.body.length < 500000,
        "Player : version allégée de hls.js servie (moins de 500 Ko avant compression)"
      );
      const fontInter = await rawHttp("/fonts/inter-latin.woff2", { "Accept-Encoding": "identity" });
      const fontSora = await rawHttp("/fonts/sora-latin.woff2", { "Accept-Encoding": "identity" });
      check(
        fontInter.status === 200 &&
          fontSora.status === 200 &&
          /font\/woff2/.test(String(fontInter.headers["content-type"] || "")) &&
          /max-age=2592000/.test(String(fontInter.headers["cache-control"] || "")) &&
          fontInter.body.length > 1000 &&
          fontSora.body.length > 1000,
        "Polices auto-hébergées : servies sans session, font/woff2 et cache long"
      );
      const playerHtmlRes = await rawHttp("/player.html", { "Accept-Encoding": "identity" });
      const playerHtmlText = playerHtmlRes.body.toString("utf8");
      check(
        playerHtmlRes.status === 200 &&
          /rel="preload"[^>]+hls\.min\.js/.test(playerHtmlText) &&
          /<script defer src="\/vendor\/hls\.min\.js\?v=[a-z0-9]+"/.test(playerHtmlText) &&
          /<script defer src="\/js\/player\.js\?v=[a-z0-9]+"/.test(playerHtmlText) &&
          /\/fonts\/sora-latin\.woff2/.test(playerHtmlText) &&
          !playerHtmlText.includes("fonts.googleapis"),
        "Player : polices locales, hls.js préchargé et scripts différés, aucun appel à Google Fonts"
      );
      const loginIdentity = await rawHttp("/login", { "Accept-Encoding": "identity" });
      const loginBr = await rawHttp("/login", { "Accept-Encoding": "br" });
      check(
        loginIdentity.status === 200 &&
          loginBr.headers["content-encoding"] === "br" &&
          loginBr.body.length < loginIdentity.body.length &&
          /\/style\.css\?v=[a-z0-9]+/.test(loginIdentity.body.toString("utf8")),
        "Page de connexion : compressée et assets versionnés"
      );

      // ---------- Réponses JSON : compression sans casser no-store ----------
      const statusIdentity = await rawHttp("/api/status", { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const statusBr = await rawHttp("/api/status", { cookie: admin13.cookie, "Accept-Encoding": "br" });
      const contentsIdentity = await rawHttp("/api/contents", { cookie: admin13.cookie, "Accept-Encoding": "identity" });
      const contentsBr = await rawHttp("/api/contents", { cookie: admin13.cookie, "Accept-Encoding": "br" });
      check(
        statusBr.headers["content-encoding"] === "br" &&
          statusBr.body.length < statusIdentity.body.length &&
          /accept-encoding/i.test(String(statusBr.headers.vary || "")) &&
          statusIdentity.headers["cache-control"] === "no-store" &&
          statusBr.headers["cache-control"] === "no-store",
        "JSON /api/status : compressé en brotli, toujours sans cache"
      );
      check(
        contentsBr.headers["content-encoding"] === "br" &&
          contentsBr.body.length < contentsIdentity.body.length / 3 &&
          contentsBr.headers["cache-control"] === "no-store",
        "JSON /api/contents : compressé en brotli, toujours sans cache"
      );
      let contentsJson = null;
      try {
        contentsJson = JSON.parse(contentsIdentity.body.toString("utf8"));
      } catch {
        contentsJson = null;
      }
      check(
        Array.isArray(contentsJson?.contents) && contentsJson.contents.length >= 1,
        "JSON /api/contents : contenu inchangé et lisible sans compression"
      );

      // ---------- Cache partagé de la bibliothèque TikTok ----------
      const countList = async () => Number((await mockState())?.hits?.materialList) || 0;
      const libWarm = await admin13.request("GET", "/api/library");
      const h1 = await countList();
      const libCached = await admin13.request("GET", "/api/library");
      const c1 = await admin13.request("GET", "/api/contents");
      const c2 = await admin13.request("GET", "/api/contents");
      const m2 = await admin13.request("GET", "/api/media");
      const h2 = await countList();
      check(
        libWarm.status === 200 && libCached.status === 200 && c1.status === 200 && c2.status === 200 && m2.status === 200 && h2 === h1,
        "Bibliothèque TikTok : lue une fois puis servie par le cache partagé (library + contents + media)"
      );
      check(
        typeof c1.data?.libraryPending === "boolean" &&
          typeof m2.data?.libraryPending === "boolean",
        "Listes /api/contents et /api/media : instantané mémoire et indicateur libraryPending (aucune attente TikTok)"
      );
      // ---------- Flux d'événements (SSE) : poussée sans sondage ----------
      const sseNoAuth = await rawHttp("/api/events", {});
      check(
        sseNoAuth.status === 401,
        "SSE /api/events : connexion refusée sans session (401)"
      );
      const openSse = () =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: 3323,
              path: "/api/events",
              method: "GET",
              headers: { cookie: admin13.cookie, "Accept-Encoding": "br" },
            },
            (res) => {
              const state = {
                status: res.statusCode || 0,
                headers: res.headers,
                events: [],
                raw: "",
                close: () => req.destroy(),
              };
              let buffer = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                state.raw += chunk;
                buffer += chunk;
                let index;
                while ((index = buffer.indexOf("\n\n")) >= 0) {
                  const frame = buffer.slice(0, index);
                  buffer = buffer.slice(index + 2);
                  if (frame.includes("event: library")) {
                    const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
                    try {
                      state.events.push(JSON.parse(dataLine.slice(5).trim()));
                    } catch {
                      // trame ignorée
                    }
                  }
                }
              });
              res.on("error", () => {});
              resolve(state);
            }
          );
          req.on("error", (err) => {
            if (err?.code !== "ECONNRESET") reject(err);
          });
          req.end();
        });
      const sse = await openSse();
      let sseInitialOk = false;
      try {
        await waitFor(() => sse.events.length > 0, 3000, "événement SSE initial");
        sseInitialOk = true;
      } catch {
        sseInitialOk = false;
      }
      check(
        sse.status === 200 &&
          sseInitialOk &&
          /text\/event-stream/.test(String(sse.headers["content-type"] || "")) &&
          /no-transform/.test(String(sse.headers["cache-control"] || "")) &&
          String(sse.headers["x-accel-buffering"] || "") === "no" &&
          !sse.headers["content-encoding"] &&
          /retry: 5000/.test(sse.raw) &&
          typeof sse.events[0]?.libraryPending === "boolean",
        "SSE /api/events : flux non compressé ni bufferisé, en-têtes proxy et événement initial"
      );

      const coverName = `${crypto.randomUUID()}-cover-bench`;
      await mockCall("/__mock/seed-images", { method: "POST", json: { images: [{ name: coverName }] } });
      const seededCover = (await mockState()).images.find((image) => image.name === coverName);
      const h5 = await countList();
      const delLib = await admin13.request("DELETE", "/api/library", { json: { ids: [seededCover?.fileId] } });
      const h6 = await countList();
      const libAfterDelete = await admin13.request("GET", "/api/library");
      const h7 = await countList();
      check(
        delLib.status === 200 &&
          h6 - h5 >= 1 &&
          h7 >= h6 &&
          !(libAfterDelete.data?.images || []).some((image) => image.name === coverName),
        "Suppression TikTok : cache invalidé et bibliothèque relue"
      );
      let ssePushed = false;
      try {
        await waitFor(() => sse.events.length >= 3, 3000, "événements SSE après suppression");
        ssePushed = true;
      } catch {
        ssePushed = false;
      }
      sse.close();
      check(
        ssePushed && sse.events.some((event) => event.libraryUpdatedAt !== null),
        "SSE /api/events : le serveur pousse les changements de bibliothèque sans sondage"
      );
      const mediaRaw = fs.readFileSync(path.join(DIR13, "data", "media.json"), "utf8");
      check(mediaRaw.length > 0 && !mediaRaw.includes('\n  "'), "media.json écrit en JSON compact");

      // ---------- Sondages, workers et cache mémoire (vérifications de code) ----------
      const statusUi = fs.readFileSync(path.join(ROOT, "public", "js", "status.js"), "utf8");
      const appUi = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
      const mediaUi = fs.readFileSync(path.join(ROOT, "public", "js", "media.js"), "utf8");
      const contentsUi = fs.readFileSync(path.join(ROOT, "public", "js", "contents.js"), "utf8");
      const syncUi = fs.readFileSync(path.join(ROOT, "public", "js", "sync.js"), "utf8");
      const workersLib = fs.readFileSync(path.join(ROOT, "lib", "workers.js"), "utf8");
      const pipelineLib = fs.readFileSync(path.join(ROOT, "lib", "pipeline.js"), "utf8");
      const runnerLib = fs.readFileSync(path.join(ROOT, "lib", "worker-runner.js"), "utf8");
      const serverSrc = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      const assetsLib = fs.readFileSync(path.join(ROOT, "lib", "assets.js"), "utf8");
      const coversLib = fs.readFileSync(path.join(ROOT, "lib", "covers.js"), "utf8");
      const stateLib = fs.readFileSync(path.join(ROOT, "lib", "state.js"), "utf8");
      const tiktokLib = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
      check(
        /if \(document\.hidden\) return;/.test(statusUi) &&
          /ACTIVE_POLL_MS = 1000/.test(statusUi) &&
          /ACTIVE_IDLE_POLL_MS = 3000/.test(statusUi) &&
          /BACKGROUND_POLL_MS = 10_000/.test(statusUi),
        "Status : cadence adaptative (1 s actif, 3 s repos, 10 s en arrière-plan) et pause page cachée"
      );
      check(
        !/window\.TkContents\?\.init\(\);/.test(appUi) &&
          /await sleep\(1000\);/.test(appUi) &&
          /state\.loadedAt/.test(mediaUi),
        "Dashboard : Contenus chargé à la demande, suivi toutes les 1 s, Médias relu seulement si nécessaire"
      );
      check(
        /LOCAL_TICK_MAX_MS = 5000/.test(workersLib) &&
          /export function wakeLocalWorker/.test(workersLib) &&
          /wakeLocalWorker\(\)/.test(pipelineLib) &&
          /MONITOR_INTERVAL_MS = 100/.test(pipelineLib) &&
          /SEGMENT_POLL_MS = 100/.test(pipelineLib) &&
          /\}, 100\);/.test(runnerLib) &&
          /await sleep\(100\);/.test(runnerLib),
        "Workers : boucle locale espacée au repos avec réveil immédiat, surveillance des segments à 100 ms"
      );
      check(
        /compressionMiddleware\(\)/.test(serverSrc) &&
          /assets\.middleware/.test(serverSrc) &&
          /listLibraryCached/.test(serverSrc) &&
          /createAssets/.test(assetsLib) &&
          /BROTLI_PARAM_QUALITY/.test(assetsLib),
        "Serveur : compression, assets en mémoire et cache TikTok partagé câblés"
      );
      check(
        /hls\.light\.min\.js/.test(serverSrc) &&
          /fetchCoverImage/.test(serverSrc) &&
          /COVER_CACHE_MAX_BYTES/.test(coversLib) &&
          /export async function fetchCoverImage/.test(coversLib) &&
          /assets\.rewriteHtml\(/.test(serverSrc) &&
          /\.woff2/.test(assetsLib),
        "Serveur : hls.js allégé, cache mémoire des couvertures (module partagé), polices et pages partagées versionnées"
      );
      check(
        /DELETE_BATCH_SIZE/.test(tiktokLib) &&
          /COVER_FETCH_CONCURRENCY/.test(stateLib) &&
          /lookupLibraryImages\(\{ webUris/.test(stateLib) &&
          /includeSegments/.test(serverSrc) &&
          /contentSegments/.test(serverSrc) &&
          /scheduleStateBackup\("archive de contenu envoyée"/.test(serverSrc) &&
          /getLibrarySnapshot/.test(serverSrc) &&
          /refreshLibraryInBackground/.test(serverSrc) &&
          /libraryPending/.test(mediaUi) &&
          /libraryPending/.test(contentsUi),
        "Perf : suppression TikTok par lots, couvertures d'état en parallèle, listes allégées, bibliothèque en arrière-plan (snapshot) et état envoyé en arrière-plan"
      );
      check(
        /export function subscribeLibrary/.test(tiktokLib) &&
          /app\.get\("\/api\/events"/.test(serverSrc) &&
          /subscribeLibrary\(sendLibrary\)/.test(serverSrc) &&
          /X-Accel-Buffering/.test(serverSrc) &&
          /SSE_HEARTBEAT_MS = 15_000/.test(serverSrc) &&
          /text\/event-stream/.test(assetsLib) &&
          /EventSource/.test(syncUi) &&
          /FALLBACK_POLL_MS = \[4000, 8000, 16000, 30000\]/.test(syncUi) &&
          /WATCHDOG_MS = 20000/.test(syncUi) &&
          /visibilitychange/.test(syncUi) &&
          /TkLibrarySync/.test(mediaUi) &&
          /TkLibrarySync/.test(contentsUi) &&
          /scheduleSilentReload/.test(mediaUi) &&
          /scheduleSilentReload/.test(contentsUi) &&
          !/libraryFollowUps/.test(mediaUi) &&
          !/libraryFollowUps/.test(contentsUi) &&
          !/libraryTimer/.test(mediaUi) &&
          !/libraryTimer/.test(contentsUi) &&
          /sync\.js\?v=[a-z0-9]+/.test(htmlText) &&
          !/statusArchiveCache|refreshStatusLibrary/.test(serverSrc),
        "Dashboard fluide : flux SSE avec battement de cœur, repli à délai croissant, pause onglet caché, un seul chargement à la fois et plus de sondage 1,2 s"
      );
      const playerUi = fs.readFileSync(path.join(ROOT, "public", "js", "player.js"), "utf8");
      check(
        /Traitement de votre média en cours, merci de patienter/.test(playerUi) &&
          /SCAN_PAGE_CONCURRENCY_MAX = 16/.test(tiktokLib) &&
          /async function scanLibraryPages/.test(tiktokLib) &&
          /url-cache\.json/.test(tiktokLib) &&
          /prefetchImageUrls/.test(tiktokLib) &&
          /resolveImageUrlsBounded/.test(tiktokLib) &&
          /cacheImageUrl\(image\)/.test(tiktokLib) &&
          /prefetchImageUrls\(remoteUris\(\)/.test(serverSrc) &&
          /warmJobPlayback\(link\.job\)/.test(serverSrc) &&
          /warmJobPlayback\(item\.job\)/.test(serverSrc) &&
          /resolveImageUrlsBounded\(remoteUris/.test(serverSrc) &&
          /PLAYLIST_PREPARE_WAIT_MS = 6000/.test(serverSrc) &&
          /sendPlaylistPreparing/.test(serverSrc) &&
          /Retry-After/.test(serverSrc) &&
          /segmentLookupPending/.test(serverSrc) &&
          /MANIFEST_RETRY_DELAYS_MS/.test(playerUi) &&
          /\[502, 503, 504\]\.includes\(response\.status\)/.test(playerUi),
        "Player public : cache d'URLs rempli par la bibliothèque et conservé sur disque, scan TikTok partagé en vagues, préchauffage à l'ouverture du player et manifeste borné à 6 s avec 503 réessayé"
      );
      const publicStatusHtml = fs.readFileSync(path.join(ROOT, "public", "status.html"), "utf8");
      const dashboardAppUi = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
      const dashboardIndexUi = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      const mediaDetailUi = fs.readFileSync(path.join(ROOT, "public", "js", "media.js"), "utf8");
      check(
        /Traitement de votre média en cours, merci de patienter/.test(playerUi) &&
          /statusPath/.test(playerUi) &&
          /WAIT_POLL_MS = 1500/.test(playerUi) &&
          /window\.location\.reload\(\)/.test(playerUi) &&
          /Traitement de votre média en cours, merci de patienter/.test(publicStatusHtml) &&
          /\/api\/public\/status\//.test(publicStatusHtml) &&
          /ACTIVE_POLL_MS = 1500/.test(publicStatusHtml) &&
          /document\.hidden/.test(publicStatusHtml) &&
          /showPublicLink\(payload\)/.test(dashboardAppUi) &&
          /showPublicLink\(job\)/.test(dashboardAppUi) &&
          /publicLinkBox/.test(dashboardIndexUi) &&
          /publicStatusUrl/.test(dashboardAppUi) &&
          /item\.publicPlayerUrl/.test(mediaDetailUi),
        "Lien public immédiat dans Convertir/Médias, player en attente (sondage léger, bascule auto) et page /status.html autonome"
      );
      const storageUi = fs.readFileSync(path.join(ROOT, "public", "js", "storage.js"), "utf8");
      const changelogText = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
      check(
        /id="tab-storage"/.test(dashboardIndexUi) &&
          /id="panel-storage"/.test(dashboardIndexUi) &&
          /Limites du serveur/.test(dashboardIndexUi) &&
          /1 Go de disque/.test(dashboardIndexUi) &&
          /512 Mo de RAM/.test(dashboardIndexUi) &&
          /storageCleanupDialog/.test(dashboardIndexUi) &&
          /storageTab/.test(dashboardAppUi) &&
          /TkStorage/.test(dashboardAppUi) &&
          /\/api\/storage\/cleanup/.test(storageUi) &&
          /storageCleanupDialog/.test(storageUi) &&
          /Récupérable/.test(storageUi) &&
          /formatBytes/.test(storageUi) &&
          /LIST_ACTIVE_POLL_MS = 2000/.test(publicStatusHtml) &&
          /LIST_IDLE_POLL_MS = 6000/.test(publicStatusHtml) &&
          /Suivi de tous les médias/.test(publicStatusHtml) &&
          /mediaCardHtml/.test(publicStatusHtml) &&
          /\/api\/public\/status/.test(readmeText) &&
          /Onglet Stockage/.test(readmeText) &&
          /Wispbyte/.test(readmeText) &&
          /Stockage/.test(workersDoc) &&
          /Stockage/.test(changelogText) &&
          /liste publique/i.test(changelogText),
        "Onglet Stockage (limites Wispbyte, détail, confirmation) et liste publique de tous les médias dans le Dashboard, la page /status.html et la documentation"
      );

      // ---------- Dashboard : rafraîchissement manuel avec liste identique ----------
      {
        const makeElement = () => {
          const listeners = new Map();
          const el = {
            hidden: false,
            innerHTML: "",
            textContent: "",
            className: "",
            title: "",
            value: "",
            checked: false,
            indeterminate: false,
            disabled: false,
            dataset: {},
            style: {},
            childElementCount: 0,
            classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
            addEventListener(type, fn) {
              if (!listeners.has(type)) listeners.set(type, []);
              listeners.get(type).push(fn);
            },
            removeEventListener() {},
            dispatch(type, event = {}) {
              for (const fn of listeners.get(type) || []) {
                fn({ target: el, preventDefault() {}, stopPropagation() {}, ...event });
              }
            },
            querySelector: () => makeElement(),
            querySelectorAll: () => [],
            closest: () => null,
            contains: () => false,
            appendChild() {},
            remove() {},
            insertAdjacentHTML() {},
            setAttribute() {},
            getAttribute: () => null,
            removeAttribute() {},
            focus() {},
            select() {},
            click() {},
            showModal() {},
            close() {},
            scrollIntoView() {},
            getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
          };
          return el;
        };
        const makeDashboardContext = (routes) => {
          const elements = new Map();
          const subscribers = [];
          const document = {
            hidden: false,
            body: makeElement(),
            documentElement: { style: { setProperty() {} } },
            getElementById(id) {
              if (!elements.has(id)) elements.set(id, makeElement());
              return elements.get(id);
            },
            querySelector: () => makeElement(),
            querySelectorAll: () => [],
            createElement: () => makeElement(),
            addEventListener() {},
          };
          const window = {
            location: { origin: "http://localhost" },
            innerWidth: 1200,
            innerHeight: 800,
            scrollY: 0,
            scrollTo() {},
            addEventListener() {},
            confirm: () => false,
            TkLibrarySync: {
              subscribe(fn) {
                subscribers.push(fn);
              },
              setWaiting() {},
              markFailure() {},
              getState: () => ({}),
            },
            TkToast() {},
          };
          const fetch = async (input) => {
            const payload = routes[String(input)] ?? {};
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify(payload),
              json: async () => payload,
            };
          };
          return {
            sandbox: {
              window,
              document,
              fetch,
              localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
              navigator: {},
              setTimeout,
              clearTimeout,
              requestAnimationFrame: (cb) => setTimeout(cb, 0),
              console,
            },
            elements,
            subscribers,
          };
        };
        const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
        const trackPaints = (el) => {
          let html = "";
          const counter = { paints: 0 };
          Object.defineProperty(el, "innerHTML", {
            get: () => html,
            set: (value) => {
              html = String(value);
              counter.paints += 1;
            },
          });
          return counter;
        };

        const contentsPayload = {
          contents: [
            {
              id: "c1",
              name: "Tombé du ciel",
              status: "done",
              origin: "local",
              archivable: true,
              createdAt: 1700000000000,
              playerUrl: "/player/c1",
              publicPlayerUrl: "/player/c1",
              segmentsTotal: 1,
            },
          ],
          user: { username: "Rafael", role: "admin" },
          backupConfigured: true,
          libraryUpdatedAt: 1,
        };
        const contentsCtx = makeDashboardContext({ "/api/contents?light=1": contentsPayload });
        vm.runInNewContext(contentsUi, contentsCtx.sandbox);
        const contentList = contentsCtx.elements.get("contentList");
        const contentSkeleton = contentsCtx.elements.get("contentSkeleton");
        const contentRefresh = contentsCtx.elements.get("contentRefresh");
        const contentPaints = trackPaints(contentList);
        contentsCtx.sandbox.window.TkContents.init();
        await flush();
        check(
          contentSkeleton.hidden === true &&
            contentList.innerHTML.includes("Tombé du ciel") &&
            contentPaints.paints > 0,
          "Contenus : chargement initial affiché (cartes visibles, squelette caché)"
        );
        const paintsBeforeRefresh = contentPaints.paints;
        contentRefresh.dispatch("click");
        const skeletonShownDuringRefresh = contentSkeleton.hidden === false && contentList.innerHTML === "";
        await flush();
        check(
          skeletonShownDuringRefresh &&
            contentSkeleton.hidden === true &&
            contentList.innerHTML.includes("Tombé du ciel") &&
            contentPaints.paints > paintsBeforeRefresh,
          "Contenus : rafraîchissement manuel avec réponse identique réaffiche les cartes et cache le squelette"
        );
        const paintsAfterRefresh = contentPaints.paints;
        for (const fn of contentsCtx.subscribers) {
          fn({ reason: "library", libraryUpdatedAt: 2, libraryPending: false });
        }
        await flush();
        check(
          contentSkeleton.hidden === true &&
            contentList.innerHTML.includes("Tombé du ciel") &&
            contentPaints.paints === paintsAfterRefresh,
          "Contenus : mise à jour silencieuse identique ne repeint pas la liste (pas de clignotement)"
        );

        const mediaPayload = {
          folders: [],
          items: [
            {
              id: "m1",
              name: "Film du ciel",
              status: "done",
              createdAt: 1700000000000,
              folderId: null,
              playerUrl: "/player/m1",
              segmentsTotal: 2,
            },
          ],
          user: { username: "Rafael", role: "admin" },
          backupConfigured: false,
          libraryUpdatedAt: 1,
        };
        const mediaCtx = makeDashboardContext({ "/api/media?light=1": mediaPayload });
        vm.runInNewContext(mediaUi, mediaCtx.sandbox);
        const mediaList = mediaCtx.elements.get("mediaList");
        const mediaSkeleton = mediaCtx.elements.get("mediaSkeleton");
        const mediaRefresh = mediaCtx.elements.get("mediaRefresh");
        const mediaPaints = trackPaints(mediaList);
        mediaCtx.sandbox.window.TkMedia.init();
        await flush();
        check(
          mediaSkeleton.hidden === true &&
            mediaList.innerHTML.includes("Film du ciel") &&
            mediaPaints.paints > 0,
          "Médias : chargement initial affiché (liste visible, squelette caché)"
        );
        const mediaPaintsBeforeRefresh = mediaPaints.paints;
        mediaRefresh.dispatch("click");
        const mediaSkeletonDuringRefresh = mediaSkeleton.hidden === false;
        await flush();
        check(
          mediaSkeletonDuringRefresh &&
            mediaSkeleton.hidden === true &&
            mediaList.innerHTML.includes("Film du ciel") &&
            mediaPaints.paints > mediaPaintsBeforeRefresh,
          "Médias : rafraîchissement manuel avec réponse identique réaffiche la liste et cache le squelette"
        );
        const mediaPaintsAfterRefresh = mediaPaints.paints;
        for (const fn of mediaCtx.subscribers) {
          fn({ reason: "library", libraryUpdatedAt: 2, libraryPending: false });
        }
        await flush();
        check(
          mediaSkeleton.hidden === true &&
            mediaList.innerHTML.includes("Film du ciel") &&
            mediaPaints.paints === mediaPaintsAfterRefresh,
          "Médias : mise à jour silencieuse identique ne repeint pas la liste (pas de clignotement)"
        );

        // Explorateur Médias : navigation par dossiers, sélection, filtre local.
        const explorerPayload = {
          folders: [
            { id: "f1", name: "Films", parentId: null, createdAt: 1700000000000 },
            { id: "f2", name: "Action", parentId: "f1", createdAt: 1700000100000 },
            { id: "f3", name: "Série", parentId: null, createdAt: 1700000200000 },
          ],
          items: [
            {
              id: "m1",
              name: "Racine vidéo",
              status: "done",
              origin: "local",
              createdAt: 1700000300000,
              folderId: null,
              folderPath: [],
              size: 1048576,
              playerUrl: "/player/m1",
              segmentsTotal: 2,
            },
            {
              id: "m2",
              name: "Film rangé",
              status: "done",
              origin: "local",
              createdAt: 1700000400000,
              folderId: "f1",
              folderPath: [{ id: "f1", name: "Films" }],
              size: 2097152,
              playerUrl: "/player/m2",
              segmentsTotal: 4,
            },
            {
              id: "m3",
              name: "Sous-action",
              status: "done",
              origin: "local",
              createdAt: 1700000500000,
              folderId: "f2",
              folderPath: [
                { id: "f1", name: "Films" },
                { id: "f2", name: "Action" },
              ],
              size: 3145728,
              playerUrl: "/player/m3",
              segmentsTotal: 6,
            },
            {
              id: "m4",
              name: "À la corbeille",
              status: "done",
              origin: "local",
              createdAt: 1700000600000,
              folderId: null,
              folderPath: [],
              trashedAt: 1700000700000,
              segmentsTotal: 1,
            },
          ],
          user: { username: "Rafael", role: "admin" },
          backupConfigured: false,
          libraryUpdatedAt: 1,
        };
        const explorerCtx = makeDashboardContext({ "/api/media?light=1": explorerPayload });
        vm.runInNewContext(mediaUi, explorerCtx.sandbox);
        const explorerPanel = explorerCtx.elements.get("panel-media");
        const explorerBrowser = explorerCtx.elements.get("mediaBrowser");
        const explorerDetail = explorerCtx.elements.get("mediaDetail");
        const explorerList = explorerCtx.elements.get("mediaList");
        const explorerHead = explorerCtx.elements.get("mediaListHead");
        const explorerCrumb = explorerCtx.elements.get("mediaBreadcrumb");
        const explorerUp = explorerCtx.elements.get("mediaUp");
        const explorerSelBar = explorerCtx.elements.get("mediaSelBar");
        const explorerSearch = explorerCtx.elements.get("mediaSearch");
        explorerPanel.contains = () => true;
        const clickExplorerAction = (dataset) => {
          const actionEl = { dataset, closest: () => null };
          explorerPanel.dispatch("click", {
            target: { closest: (sel) => (sel === "[data-action]" ? actionEl : null) },
          });
        };
        explorerCtx.sandbox.window.TkMedia.init();
        await flush();
        check(
          explorerCrumb.innerHTML.includes("Mon espace") &&
            explorerUp.disabled === true &&
            explorerHead.hidden === false &&
            explorerSelBar.hidden === false &&
            explorerSelBar.innerHTML.includes("Sélectionne un élément") &&
            explorerList.innerHTML.includes("Films") &&
            explorerList.innerHTML.includes("Série") &&
            explorerList.innerHTML.includes("Racine vidéo") &&
            explorerList.innerHTML.includes("Corbeille") &&
            !explorerList.innerHTML.includes("Film rangé") &&
            !explorerList.innerHTML.includes("Sous-action") &&
            !explorerList.innerHTML.includes("À la corbeille"),
          "Médias : explorateur à la racine — dossiers, médias sans dossier et corbeille seulement, pas les médias des sous-dossiers"
        );
        clickExplorerAction({ action: "select-entry", entryKind: "folder", entryId: "f1" });
        check(
          explorerSelBar.hidden === false &&
            explorerSelBar.innerHTML.includes("Films") &&
            explorerSelBar.innerHTML.includes("Ouvrir") &&
            explorerSelBar.innerHTML.includes("Renommer") &&
            explorerSelBar.innerHTML.includes("Partager") &&
            explorerSelBar.innerHTML.includes("Supprimer"),
          "Médias : sélection d'un dossier — barre d'actions (ouvrir, renommer, partager, supprimer)"
        );
        clickExplorerAction({ action: "open-folder", folderId: "f1" });
        check(
          explorerList.innerHTML.includes("Action") &&
            explorerList.innerHTML.includes("Film rangé") &&
            !explorerList.innerHTML.includes("Racine vidéo") &&
            !explorerList.innerHTML.includes("Série") &&
            explorerCrumb.innerHTML.includes("Mon espace") &&
            explorerCrumb.innerHTML.includes("Films") &&
            explorerUp.disabled === false &&
            explorerSelBar.hidden === false &&
            explorerSelBar.innerHTML.includes("Sélectionne un élément"),
          "Médias : ouverture d'un dossier — contenu du seul niveau courant, fil d'Ariane cliquable et bouton parent actif"
        );
        explorerSearch.value = "Action";
        explorerSearch.dispatch("input");
        check(
          explorerList.innerHTML.includes("Action") && !explorerList.innerHTML.includes("Film rangé"),
          "Médias : filtre limité au dossier courant (sous-dossier trouvé, média hors filtre masqué)"
        );
        clickExplorerAction({ action: "clear-search" });
        const explorerEntry = { dataset: { entryKind: "item", entryId: "m2" } };
        explorerList.dispatch("dblclick", {
          target: { closest: (sel) => (sel === ".media-entry" ? explorerEntry : null) },
        });
        await flush();
        check(
          explorerDetail.hidden === false &&
            explorerBrowser.hidden === true &&
            explorerDetail.innerHTML.includes("Film rangé") &&
            explorerDetail.innerHTML.includes("Fiche média"),
          "Médias : double-clic sur un média — ouverture de la fiche"
        );
        clickExplorerAction({ action: "go-root" });
        check(
          explorerDetail.hidden === true &&
            explorerBrowser.hidden === false &&
            explorerList.innerHTML.includes("Films") &&
            explorerList.innerHTML.includes("Racine vidéo") &&
            explorerUp.disabled === true,
          "Médias : retour à la racine depuis la fiche — liste et fil d'Ariane restaurés"
        );
        clickExplorerAction({ action: "open-folder", folderId: "f1" });
        clickExplorerAction({ action: "open-folder", folderId: "f2" });
        check(
          explorerCrumb.innerHTML.includes("Action") &&
            explorerList.innerHTML.includes("Sous-action") &&
            !explorerList.innerHTML.includes("Film rangé"),
          "Médias : navigation dans un sous-dossier — fil d'Ariane complet et contenu du niveau"
        );
        explorerUp.dispatch("click");
        check(
          explorerCrumb.innerHTML.includes("Films") &&
            !explorerCrumb.innerHTML.includes("Action") &&
            explorerList.innerHTML.includes("Film rangé"),
          "Médias : bouton dossier parent — remonte au dossier précédent"
        );
        const dashboardCssText = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
        check(
          /id="mediaUp"/.test(dashboardIndexUi) &&
            /id="mediaSelBar"/.test(dashboardIndexUi) &&
            /id="mediaListHead"[\s\S]*?Nom[\s\S]*?Type[\s\S]*?Taille[\s\S]*?Date[\s\S]*?Dossier/.test(dashboardIndexUi) &&
            /draggable="\$\{isTrash \? "false" : "true"\}"/.test(mediaUi) &&
            /data-drop-folder/.test(mediaUi) &&
            /addEventListener\("dblclick"/.test(mediaUi) &&
            /moveItemToFolder/.test(mediaUi) &&
            /select-entry/.test(mediaUi) &&
            /refreshSelectionUi/.test(mediaUi) &&
            /\.media-list-head,\s*\.media-row\s*\{\s*grid-template-columns/.test(dashboardCssText) &&
            /\.media-row\.is-selected/.test(dashboardCssText) &&
            /\.media-entry\.is-dragging/.test(dashboardCssText) &&
            /\.media-selbar-actions/.test(dashboardCssText),
          "Médias : explorateur — colonnes (nom, type, taille, date, dossier), sélection, double-clic et glisser-déposer câblés dans HTML, JS et CSS"
        );
      }
    } finally {
      await stopServer(server13);
    }
  }

  console.log("7r. Restauration : archives sans web_uri ou images absentes de la bibliothèque");
  {
    const DIR14 = path.join(FULL_DIR, "run14");
    const DIR15 = path.join(FULL_DIR, "run15");
    fs.rmSync(DIR14, { recursive: true, force: true });
    fs.rmSync(DIR15, { recursive: true, force: true });
    // Dropbox isolé pour ce scénario : on garde la sauvegarde d'état existante
    // (comptes, dossiers, médias, couvertures) et on ajoute deux archives
    // simulées avec les deux pannes signalées en production.
    const stateZip = await mockDownload("/tk-cdn/tkcdn-state.zip");
    const filesBefore = (await mockState()).files.map((f) => f.path);
    for (const pathName of filesBefore) {
      await mockCall("/__mock/delete-file", { method: "POST", json: { path: pathName } });
    }
    if (stateZip) await mockDropboxUpload("/tk-cdn/tkcdn-state.zip", stateZip);

    const masterFor = (id, token, count) => {
      let text = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="/key/${id}?k=${token}"\n`;
      for (let i = 0; i < count; i++) {
        text += `#EXTINF:2.000000,\nseg_${String(i).padStart(5, "0")}.ts\n`;
      }
      return `${text}#EXT-X-ENDLIST\n`;
    };
    const archiveIdA = crypto.randomUUID();
    const archiveIdB = crypto.randomUUID();
    const archiveTokenA = crypto.randomBytes(16).toString("base64url");
    const archiveTokenB = crypto.randomBytes(16).toString("base64url");
    const publicTokenA = "cHVibGljLXRva2VuLWFyY2hpdmUtYQ";
    const now = Date.now();
    const jobA = {
      id: archiveIdA,
      token: archiveTokenA,
      name: "Archive sans web_uri",
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: now - 60_000,
      finishedAt: now - 30_000,
      duration: 4,
      segments: [
        { segment: "seg_00000.ts", name: `${archiveIdA}-seg_00000` },
        { segment: "seg_00001.ts", name: `${archiveIdA}-seg_00001`, fileId: "888001" },
      ],
    };
    const segmentsDocA = {
      format: "tkcdn-segments",
      version: 1,
      contentId: archiveIdA,
      segments: [
        {
          segment: "seg_00000.ts",
          name: `${archiveIdA}-seg_00000`,
          fileId: null,
          webUri: null,
          // Lien signé expiré : seul le web_uri encodé dans le chemin sert de repli.
          url: "https://mockcdn.tiktok.test/legacyuriA0~tplv-mock.png?x-expires=1700000000",
        },
        {
          segment: "seg_00001.ts",
          name: `${archiveIdA}-seg_00001`,
          fileId: "888001",
          webUri: null,
          url: null,
        },
      ],
    };
    const zipA = createZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          format: "tkcdn-backup",
          version: 1,
          createdAt: new Date(now).toISOString(),
          // Compte TikTok différent : la restauration doit le signaler.
          tiktokOrgId: "org_autre_compte",
          contents: [{ id: archiveIdA, name: jobA.name }],
        }),
      },
      { name: `${archiveIdA}/job.json`, data: JSON.stringify(jobA) },
      { name: `${archiveIdA}/master.m3u8`, data: masterFor(archiveIdA, archiveTokenA, 2) },
      { name: `${archiveIdA}/enc.key`, data: Buffer.alloc(16, 0x41) },
      { name: `${archiveIdA}/segments.json`, data: JSON.stringify(segmentsDocA) },
      { name: `${archiveIdA}/public-token`, data: publicTokenA },
    ]);
    const jobB = {
      id: archiveIdB,
      token: archiveTokenB,
      name: "Archive images absentes",
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: now - 50_000,
      finishedAt: now - 20_000,
      duration: 2,
      segments: [
        {
          segment: "seg_00000.ts",
          name: `${archiveIdB}-seg_00000`,
          webUri: "archiveurib0",
          fileId: "999001",
        },
      ],
    };
    const zipB = createZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          format: "tkcdn-backup",
          version: 1,
          createdAt: new Date(now).toISOString(),
          tiktokOrgId: "org_test_integration",
          contents: [{ id: archiveIdB, name: jobB.name }],
        }),
      },
      { name: `${archiveIdB}/job.json`, data: JSON.stringify(jobB) },
      { name: `${archiveIdB}/master.m3u8`, data: masterFor(archiveIdB, archiveTokenB, 1) },
      { name: `${archiveIdB}/enc.key`, data: Buffer.alloc(16, 0x42) },
      {
        name: `${archiveIdB}/segments.json`,
        data: JSON.stringify({ format: "tkcdn-segments", version: 1, contentId: archiveIdB, segments: jobB.segments }),
      },
    ]);
    await mockDropboxUpload(`/tk-cdn/${archiveIdA}.zip`, zipA);
    await mockDropboxUpload(`/tk-cdn/${archiveIdB}.zip`, zipB);

    // --- Cas 1 et 2 : bibliothèque accessible mais images absentes ---
    const server14 = await startServer(DIR14, 3324);
    try {
      const admin14 = makeClient(server14.base);
      eq((await admin14.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 14 (archives sans images)");
      const restore14 = await admin14.request("POST", "/api/contents/backup/restore");
      check(restore14.status === 200 && restore14.data.ok, "Restauration Dropbox réussie malgré les images absentes de la bibliothèque");
      const rec14 = restore14.data.recovered || [];
      const fail14 = restore14.data.failed || [];
      const warn14 = restore14.data.warnings || [];
      eq(fail14.length, 0, "Aucune archive en échec quand les images TikTok manquent");
      check(
        rec14.length === 2 && rec14.some((r) => r.id === archiveIdA) && rec14.some((r) => r.id === archiveIdB),
        "Les deux archives (sans web_uri et avec web_uri) sont récupérées"
      );
      check(
        warn14.filter((w) => /données n'ont pas pu être traitées/i.test(w)).length >= 2 &&
          warn14.every((w) => !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|segment|web_uri/i.test(w)),
        "Avertissements génériques sans nom de service ni détail interne pendant la restauration"
      );
      check(
        warn14.every((w) => !/TikTok|org_id/i.test(w)),
        "Avertissement de restauration : aucun nom de service ni identifiant de compte exposé"
      );
      check(
        warn14.some((w) => /données n'ont pas pu être traitées/i.test(w)) &&
          warn14.every((w) => !/TIKTOK_ORG_ID|TIKTOK_COOKIE|bibliothèque/i.test(w)),
        "Avertissement générique : images absentes, aucune variable d'environnement exposée"
      );
      const jobA14 = JSON.parse(fs.readFileSync(path.join(DIR14, "outputs", archiveIdA, "job.json"), "utf8"));
      const jobB14 = JSON.parse(fs.readFileSync(path.join(DIR14, "outputs", archiveIdB, "job.json"), "utf8"));
      check(
        jobA14.status === "done" &&
          jobA14.segments[0].webUri === "legacyuriA0" &&
          jobA14.segments[1].webUri === null &&
          jobA14.segments[1].fileId === "888001" &&
          jobA14.restoreInfo?.segmentsWithoutUri === 1,
        "Archive sans web_uri : lien de segments.json réutilisé, file_id conservé pour la recherche ultérieure"
      );
      check(
        jobB14.status === "done" &&
          jobB14.segments[0].webUri === "archiveurib0" &&
          jobB14.segments[0].fileId === "999001" &&
          jobB14.restoreInfo?.archiveFallback === 1,
        "Archive avec web_uri : identifiant de l'archive conservé malgré l'image absente de la bibliothèque"
      );
      const media14 = (await admin14.request("GET", "/api/media")).data;
      const itemA14 = (media14.items || []).find((item) => item.id === archiveIdA);
      const itemB14 = (media14.items || []).find((item) => item.id === archiveIdB);
      check(
        Boolean(itemA14 && itemB14) && itemA14?.status === "done" && itemB14?.status === "done",
        "Les contenus restaurés ont aussi leur fiche dans Médias"
      );
      check(
        itemA14?.publicPlayerUrl === `/player.html?job=${archiveIdA}&t=${publicTokenA}`,
        "Archive sans web_uri : jeton public stable de l'archive conservé dans le lien Visionary"
      );

      // Les images arrivent ensuite dans la bibliothèque (au-delà des 1000
      // images récentes) : la lecture doit les retrouver et compléter le
      // segment qui n'avait aucun web_uri.
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { name: `${archiveIdA}-seg_00000`, webUri: "legacyuriA0", fileId: "777000" },
            { name: `${archiveIdA}-seg_00001`, fileId: "888001" },
            { name: `${archiveIdB}-seg_00000`, webUri: "archiveurib0", fileId: "999001" },
          ],
        },
      });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: { images: Array.from({ length: 1000 }, (_, i) => ({ name: `filler-perf-${i}` })) },
      });
      const playlistA14 = await admin14.request("GET", `/hls/${archiveIdA}/master.m3u8`);
      const playlistB14 = await admin14.request("GET", `/hls/${archiveIdB}/master.m3u8`);
      check(
        playlistA14.status === 200 &&
          String(playlistA14.data).includes("mockcdn.tiktok.test") &&
          (String(playlistA14.data).match(/mockcdn\.tiktok\.test/g) || []).length === 2,
        "Archive sans web_uri : lecture rétablie au-delà de 1000 images (web_uri et recherche par file_id)"
      );
      const jobA14After = JSON.parse(fs.readFileSync(path.join(DIR14, "outputs", archiveIdA, "job.json"), "utf8"));
      check(
        Boolean(jobA14After.segments[1].webUri) && jobA14After.segments[1].webUri !== null,
        "Segment sans web_uri : identifiant retrouvé par file_id et enregistré dans le job"
      );
      check(
        playlistB14.status === 200 && String(playlistB14.data).includes("mockcdn.tiktok.test"),
        "Archive avec web_uri : playlist lisible une fois l'image présente dans la bibliothèque"
      );
      const anon14 = makeClient(server14.base, IP_A);
      const visit14 = await openPublicPlayer(anon14, archiveIdA, publicTokenA);
      const publicPlaylist14 = visit14.play
        ? await anon14.request(
            "GET",
            `/api/public/player/${archiveIdA}/master.m3u8?t=${encodeURIComponent(visit14.play.token)}`
          )
        : { status: 0, data: "" };
      check(
        visit14.res.status === 200 &&
          Boolean(visit14.play?.token) &&
          publicPlaylist14.status === 200 &&
          String(publicPlaylist14.data).includes("mockcdn.tiktok.test"),
        "Player public (Visionary) : playlist lisible avec le lien stable restauré"
      );
    } finally {
      await stopServer(server14);
    }

    // --- Cas 3 : bibliothèque TikTok indisponible (cookie expiré / mauvais compte) ---
    await mockConfig({ tiktokListFail: true });
    const server15 = await startServer(DIR15, 3325);
    try {
      const admin15 = makeClient(server15.base);
      eq((await admin15.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 15 (bibliothèque indisponible)");
      const restore15 = await admin15.request("POST", "/api/contents/backup/restore");
      check(restore15.status === 200 && restore15.data.ok, "Bibliothèque TikTok indisponible : la restauration Dropbox continue et réussit");
      eq((restore15.data.failed || []).length, 0, "Bibliothèque TikTok indisponible : aucune archive en échec");
      eq((restore15.data.recovered || []).length, 2, "Bibliothèque TikTok indisponible : les deux archives sont restaurées");
      const warn15 = restore15.data.warnings || [];
      check(
        warn15.some((w) => /données n'ont pas pu être traitées/i.test(w)) &&
          warn15.every((w) => !/TikTok|TIKTOK_ORG_ID|TIKTOK_COOKIE|bibliothèque/i.test(w)),
        "Stockage indisponible : avertissement générique sans nom de service"
      );
      const jobA15 = JSON.parse(fs.readFileSync(path.join(DIR15, "outputs", archiveIdA, "job.json"), "utf8"));
      check(
        jobA15.status === "done" &&
          jobA15.segments[0].webUri === "legacyuriA0" &&
          jobA15.segments[1].webUri === null,
        "Bibliothèque indisponible : contenu restauré avec les références de l'archive"
      );
      await mockConfig({ tiktokListFail: false });
      const playlistA15 = await admin15.request("GET", `/hls/${archiveIdA}/master.m3u8`);
      check(
        playlistA15.status === 200 &&
          String(playlistA15.data).includes("mockcdn.tiktok.test") &&
          (String(playlistA15.data).match(/mockcdn\.tiktok\.test/g) || []).length === 2,
        "Cookie/compte corrigé : lecture rétablie sans réimporter l'archive"
      );
    } finally {
      await mockConfig({ tiktokListFail: false });
      await stopServer(server15);
    }
  }

  console.log("7s. Restauration : web_uri avec /, image sans lien, segments .ts dans l'archive");
  {
    const DIR16 = path.join(FULL_DIR, "run16");
    fs.rmSync(DIR16, { recursive: true, force: true });
    const stateZip = await mockDownload("/tk-cdn/tkcdn-state.zip");
    const filesBefore = (await mockState()).files.map((f) => f.path);
    for (const pathName of filesBefore) {
      await mockCall("/__mock/delete-file", { method: "POST", json: { path: pathName } });
    }
    if (stateZip) await mockDropboxUpload("/tk-cdn/tkcdn-state.zip", stateZip);

    const master16 = (id, token, count) => {
      let text = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="/key/${id}?k=${token}"\n`;
      for (let i = 0; i < count; i++) {
        text += `#EXTINF:2.000000,\nseg_${String(i).padStart(5, "0")}.ts\n`;
      }
      return `${text}#EXT-X-ENDLIST\n`;
    };
    const now = Date.now();
    const idC = crypto.randomUUID();
    const idD = crypto.randomUUID();
    const idE = crypto.randomUUID();
    const tokenC = crypto.randomBytes(16).toString("base64url");
    const tokenD = crypto.randomBytes(16).toString("base64url");
    const tokenE = crypto.randomBytes(16).toString("base64url");
    const publicTokenE = crypto.randomBytes(24).toString("base64url");
    const localBytes0 = Buffer.alloc(188, 0x53);
    const localBytes1 = Buffer.alloc(188, 0x54);

    // Bibliothèque réelle simulée : C a des web_uri avec « / » et « . » (dont
    // une image_url sans « ~tplv »), D a une image sans URL d'image.
    await mockCall("/__mock/seed-images", {
      method: "POST",
      json: {
        images: [
          { name: `${idC}-seg_00000`, webUri: "tos-cn-i-0813/uriC0.test", fileId: "910001" },
          {
            name: `${idC}-seg_00001`,
            webUri: "tos-cn-i-0813/uriC1",
            fileId: "910002",
            imageUrl: "https://mockcdn.tiktok.test/tos-cn-i-0813/uriC1",
          },
          { name: `${idD}-seg_00000`, webUri: "imgD_no_url", fileId: "920001", noImageUrl: true },
        ],
      },
    });

    const jobC = {
      id: idC,
      token: tokenC,
      name: "Archive web_uri avec slash",
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: now - 40_000,
      finishedAt: now - 30_000,
      duration: 4,
      segments: [
        { segment: "seg_00000.ts", name: `${idC}-seg_00000` },
        // Ancien nom sans rapport : la recherche doit utiliser <id>-seg_00001.
        { segment: "seg_00001.ts", name: "ancien-nom-seg_00001" },
      ],
    };
    const zipC = createZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          format: "tkcdn-backup",
          version: 1,
          createdAt: new Date(now).toISOString(),
          tiktokOrgId: "org_test_integration",
          contents: [{ id: idC, name: jobC.name }],
        }),
      },
      { name: `${idC}/job.json`, data: JSON.stringify(jobC) },
      { name: `${idC}/master.m3u8`, data: master16(idC, tokenC, 2) },
      { name: `${idC}/enc.key`, data: Buffer.alloc(16, 0x43) },
    ]);

    const jobD = {
      id: idD,
      token: tokenD,
      name: "Archive image sans lien",
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: now - 30_000,
      finishedAt: now - 20_000,
      duration: 2,
      segments: [{ segment: "seg_00000.ts", name: `${idD}-seg_00000` }],
    };
    const zipD = createZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          format: "tkcdn-backup",
          version: 1,
          createdAt: new Date(now).toISOString(),
          tiktokOrgId: "org_test_integration",
          contents: [{ id: idD, name: jobD.name }],
        }),
      },
      { name: `${idD}/job.json`, data: JSON.stringify(jobD) },
      { name: `${idD}/master.m3u8`, data: master16(idD, tokenD, 1) },
      { name: `${idD}/enc.key`, data: Buffer.alloc(16, 0x44) },
    ]);

    const jobE = {
      id: idE,
      token: tokenE,
      name: "Archive avec parties locales",
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: now - 20_000,
      finishedAt: now - 10_000,
      duration: 4,
      segments: [
        { segment: "seg_00000.ts", name: `${idE}-seg_00000` },
        { segment: "seg_00001.ts", name: `${idE}-seg_00001` },
      ],
    };
    const zipE = createZip([
      {
        name: "manifest.json",
        data: JSON.stringify({
          format: "tkcdn-backup",
          version: 1,
          createdAt: new Date(now).toISOString(),
          tiktokOrgId: "org_test_integration",
          contents: [{ id: idE, name: jobE.name }],
        }),
      },
      { name: `${idE}/job.json`, data: JSON.stringify(jobE) },
      { name: `${idE}/master.m3u8`, data: master16(idE, tokenE, 2) },
      { name: `${idE}/enc.key`, data: Buffer.alloc(16, 0x45) },
      { name: `${idE}/seg_00000.ts`, data: localBytes0 },
      { name: `${idE}/segments/seg_00001.ts`, data: localBytes1 },
      { name: `${idE}/public-token`, data: Buffer.from(publicTokenE) },
    ]);
    await mockDropboxUpload(`/tk-cdn/${idC}.zip`, zipC);
    await mockDropboxUpload(`/tk-cdn/${idD}.zip`, zipD);
    await mockDropboxUpload(`/tk-cdn/${idE}.zip`, zipE);

    const server16 = await startServer(DIR16, 3326);
    try {
      const admin16 = makeClient(server16.base);
      eq((await admin16.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 16 (web_uri, segments locaux)");
      const restore16 = await admin16.request("POST", "/api/contents/backup/restore");
      check(restore16.status === 200 && restore16.data.ok, "Restauration Dropbox 7s réussie");
      const rec16 = restore16.data.recovered || [];
      const warn16 = restore16.data.warnings || [];
      eq((restore16.data.failed || []).length, 0, "7s : aucune archive en échec");
      check(rec16.length === 3, "7s : les trois archives (web_uri, image sans lien, segments .ts) sont récupérées");
      const recC = rec16.find((r) => r.id === idC);
      check(
        recC?.libraryFound === 2 && recC?.libraryMatched === 2 && recC?.matchedWithoutUri === 0 && recC?.segmentsWithoutUri === 0,
        "web_uri avec / et . (image_url avec ou sans ~tplv) : les 2 images sont rattachées"
      );
      const jobC16 = JSON.parse(fs.readFileSync(path.join(DIR16, "outputs", idC, "job.json"), "utf8"));
      check(
        jobC16.segments[0].webUri === "tos-cn-i-0813/uriC0.test" &&
          jobC16.segments[1].webUri === "tos-cn-i-0813/uriC1" &&
          jobC16.segments[1].name === `${idC}-seg_00001` &&
          jobC16.restoreInfo?.libraryMatched === 2,
        "web_uri avec / conservé au lieu d'être rejeté ; ancien nom ignoré, nom attendu <id>-seg_XXXXX retrouvé"
      );
      check(
        warn16.some((w) => /données n'ont pas pu être traitées/i.test(w)) &&
          warn16.every((w) => !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|web_uri|segment/i.test(w)),
        "Restaurations avec images sans lien : avertissements génériques sans détail interne"
      );
      check(
        warn16.some((w) => /données n'ont pas pu être traitées/i.test(w)) &&
          warn16.every((w) => !/TikTok|fichiers? \.ts|segment/i.test(w)),
        "Archive avec fichiers locaux : avertissement générique sans nom de service"
      );

      const mediaFile16 = JSON.parse(fs.readFileSync(path.join(DIR16, "data", "media.json"), "utf8"));
      const mediaItemIds = Object.values(mediaFile16.users || {}).flatMap((space) => Object.keys(space.items || {}));
      check(
        [idC, idD, idE].every((id) => mediaItemIds.includes(id)),
        "media.json après restauration : les 3 fiches Média des archives sont présentes"
      );
      const state16 = restore16.data.stateRestored;
      check(
        Boolean(state16) && state16.items === mediaItemIds.length && state16.items >= 3,
        "Résumé de restauration : le compteur médias correspond aux fiches réelles de media.json (pas 0)"
      );
      const media16 = (await admin16.request("GET", "/api/media")).data;
      const mediaView16 = Array.isArray(media16.items) ? media16.items : [];
      check(
        [idC, idD, idE].every((id) => mediaView16.some((item) => item.id === id)),
        "Onglet Médias : les 3 contenus restaurés ont leur fiche"
      );
      const contents16 = (await admin16.request("GET", "/api/contents")).data.contents || [];
      const contentC = contents16.find((item) => item.id === idC);
      const contentD = contents16.find((item) => item.id === idD);
      const contentE = contents16.find((item) => item.id === idE);
      check(
        contentC?.segmentsWithoutImage === 0 &&
          contentD?.segmentsWithoutImage === 1 &&
          contentE?.localSegments === 2,
        "Contenus : segments sans image et segments locaux signalés (0, 1, 2)"
      );

      const playlistC16 = await admin16.request("GET", `/hls/${idC}/master.m3u8`);
      check(
        playlistC16.status === 200 &&
          (String(playlistC16.data).match(/mockcdn\.tiktok\.test/g) || []).length === 2,
        "Lecture privée C : playlist avec les 2 URLs TikTok (web_uri avec / résolu)"
      );

      const playlistD16 = await admin16.request("GET", `/hls/${idD}/master.m3u8`);
      const playlistD16Error = String(playlistD16.data?.error || "");
      check(
        playlistD16.status === 422 &&
          /application\/json/i.test(playlistD16.headers.get("content-type") || "") &&
          playlistD16.data?.code === "SEGMENTS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(playlistD16Error) &&
          !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|web_uri|segment|seg_00000/i.test(playlistD16Error) &&
          playlistD16Error.length < 400,
        "Lecture D : erreur 422 JSON générique sans nom de service ni détail interne, moins de 400 caractères"
      );

      const playlistE16 = await admin16.request("GET", `/hls/${idE}/master.m3u8`);
      const playlistEText = String(playlistE16.data);
      check(
        playlistE16.status === 200 &&
          playlistEText.includes(`/hls/${idE}/seg_00000.ts`) &&
          playlistEText.includes(`/hls/${idE}/seg_00001.ts`) &&
          !playlistEText.includes("mockcdn.tiktok.test"),
        "Lecture E : playlist privée sert les segments .ts locaux sans TikTok"
      );
      const segE16 = await admin16.request("GET", `/hls/${idE}/seg_00000.ts`);
      check(
        segE16.status === 200 &&
          String(segE16.headers.get("content-type") || "").includes("video/mp2t") &&
          Buffer.isBuffer(segE16.data) &&
          segE16.data.equals(localBytes0),
        "Segment local E : octets servis à l'identique par /hls"
      );
      const directE16 = await admin16.request("GET", `/api/contents/${idE}/direct-link`);
      const noCookie16 = makeClient(server16.base);
      const directPlaylistE = directE16.data?.url
        ? await noCookie16.request("GET", directE16.data.url)
        : { status: 0, data: "" };
      const directSegMatch = /\/hls-direct\/[^\s]+\.ts\?t=[^\s]+/.exec(String(directPlaylistE.data));
      const directSegE = directSegMatch
        ? await noCookie16.request("GET", directSegMatch[0])
        : { status: 0, data: null };
      check(
        directPlaylistE.status === 200 &&
          Boolean(directSegMatch) &&
          directSegE.status === 200 &&
          Buffer.isBuffer(directSegE.data) &&
          directSegE.data.equals(localBytes0),
        "Lien m3u8 direct E : segment .ts local servi sans TikTok ni cookie"
      );

      const anon16 = makeClient(server16.base, IP_A);
      const visit16 = await openPublicPlayer(anon16, idE, publicTokenE);
      const publicPlaylistE = visit16.play
        ? await anon16.request(
            "GET",
            `/api/public/player/${idE}/master.m3u8?t=${encodeURIComponent(visit16.play.token)}`
          )
        : { status: 0, data: "" };
      const publicSegLine = /\/api\/public\/player\/[^\s]+\.ts\?t=[^\s]+/.exec(String(publicPlaylistE.data));
      const publicSeg0 = publicSegLine ? await anon16.request("GET", publicSegLine[0]) : { status: 0, data: null };
      const publicSegNoToken = await anon16.request("GET", `/api/public/player/${idE}/seg_00001.ts`);
      check(
        visit16.res.status === 200 &&
          Boolean(visit16.play?.token) &&
          publicPlaylistE.status === 200 &&
          Boolean(publicSegLine) &&
          !String(publicPlaylistE.data).includes("mockcdn.tiktok.test") &&
          publicSeg0.status === 200 &&
          Buffer.isBuffer(publicSeg0.data) &&
          publicSeg0.data.equals(localBytes0),
        "Player public (Visionary) E : segments .ts locaux lus sans TikTok"
      );
      check(
        publicSegNoToken.status === 401,
        "Segment local public : refusé sans jeton de lecture éphémère (401)"
      );
    } finally {
      await stopServer(server16);
    }
  }

  console.log("7t. Page d'accueil publique (landing) et intégration de la connexion");
  {
    const DIR17 = path.join(FULL_DIR, "run17");
    fs.rmSync(DIR17, { recursive: true, force: true });
    const server17 = await startServer(DIR17, 3327);
    try {
      const landingRes = await fetch(`${server17.base}/`, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      const landingHtml = await landingRes.text();
      check(
        landingRes.status === 200 &&
          (landingRes.headers.get("content-type") || "").includes("text/html") &&
          landingHtml.includes('class="home-page"') &&
          landingHtml.includes('href="/login"') &&
          landingHtml.includes('id="etapes"') &&
          landingHtml.includes('id="fonctionnalites"') &&
          landingHtml.includes('id="faq"') &&
          landingHtml.includes('id="demoFile"') &&
          !landingHtml.includes('class="topbar"') &&
          !landingHtml.includes("/js/app.js"),
        "Landing publique : servie sur / sans session, sans le Dashboard"
      );
      check(
        String(landingRes.headers.get("cache-control") || "").includes("no-store") &&
          landingRes.headers.get("x-content-type-options") === "nosniff" &&
          landingRes.headers.get("x-frame-options") === "SAMEORIGIN" &&
          landingRes.headers.get("referrer-policy") === "no-referrer" &&
          !landingRes.headers.get("x-powered-by"),
        "Landing publique : no-store et en-têtes de sécurité"
      );
      check(
        !/<script[^>]+src=/.test(landingHtml) && !/<img\b/.test(landingHtml) && !/<link[^>]+stylesheet[^>]+href="\/(?!\/)/.test(landingHtml),
        "Landing publique : autonome (style et script intégrés, aucune image, aucun fichier local)"
      );
      check(
        landingHtml.includes("/fonts/inter-latin.woff2") &&
          landingHtml.includes("/fonts/sora-latin.woff2") &&
          !landingHtml.includes("fonts.googleapis"),
        "Landing publique : polices auto-hébergées, aucun appel à Google Fonts"
      );
      const landingHead = await fetch(`${server17.base}/`, {
        method: "HEAD",
        headers: { Accept: "text/html" },
      });
      eq(landingHead.status, 200, "Landing publique : HEAD / répond 200");
      const landingBr = await new Promise((resolve, reject) => {
        http
          .get(
            {
              host: "127.0.0.1",
              port: 3327,
              path: "/",
              headers: { Accept: "text/html", "Accept-Encoding": "br" },
            },
            (res) => {
              const chunks = [];
              res.on("data", (chunk) => chunks.push(chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode || 0,
                  headers: res.headers,
                  length: Buffer.concat(chunks).length,
                })
              );
            }
          )
          .on("error", reject);
      });
      check(
        landingBr.status === 200 &&
          landingBr.headers["content-encoding"] === "br" &&
          landingBr.length > 0 &&
          landingBr.length < Buffer.byteLength(landingHtml) * 0.5,
        "Landing publique : compressée en brotli"
      );
      const loginHtml = await (await fetch(`${server17.base}/login`)).text();
      check(
        loginHtml.includes('href="/"') &&
          loginHtml.includes('class="login-back"') &&
          /\/style\.css\?v=[a-z0-9]+/.test(loginHtml),
        "Page de connexion : retour vers la landing et style.css versionné"
      );
      const visitor17 = makeClient(server17.base);
      eq(
        (await visitor17.login(ADMIN_USER, ADMIN_PASS)).status,
        200,
        "Connexion depuis la landing"
      );
      const dashboardRes = await visitor17.request("GET", "/");
      const dashboardHtml = String(dashboardRes.data || "");
      check(
        dashboardRes.status === 200 &&
          dashboardHtml.includes('class="topbar"') &&
          dashboardHtml.includes("/js/app.js") &&
          !dashboardHtml.includes('class="home-page"') &&
          /\/style\.css\?v=[a-z0-9]+/.test(dashboardHtml),
        "Session ouverte : / sert toujours le Dashboard avec style.css versionné"
      );
      const loginWithSession = await fetch(`${server17.base}/login`, {
        headers: { cookie: visitor17.cookie },
        redirect: "manual",
      });
      check(
        loginWithSession.status === 302 && loginWithSession.headers.get("location") === "/",
        "Session ouverte : /login redirige vers le Dashboard"
      );
      eq(
        (await visitor17.request("POST", "/api/auth/logout")).status,
        200,
        "Déconnexion après la landing"
      );
      const afterLogout = await fetch(`${server17.base}/`, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      const afterLogoutHtml = await afterLogout.text();
      check(
        afterLogout.status === 200 && afterLogoutHtml.includes('class="home-page"'),
        "Après déconnexion : / redevient la landing publique"
      );
      const unknownPage = await fetch(`${server17.base}/page-inconnue`, {
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      check(
        unknownPage.status === 302 && unknownPage.headers.get("location") === "/login",
        "Page privée sans session : toujours redirigée vers /login"
      );
      const landingApi = await visitor17.request("GET", "/api/media");
      eq(landingApi.status, 401, "API privée toujours refusée sans session (401)");
      const staticCss = await fetch(`${server17.base}/style.css?v=test`);
      check(
        staticCss.status === 200 && (staticCss.headers.get("content-type") || "").includes("text/css"),
        "Feuille publique /style.css toujours servie sans session"
      );
    } finally {
      await stopServer(server17);
    }
  }

  console.log("7u. File d'envoi multi-fichiers : plusieurs vidéos sans attendre, position et pages publiques");
  {
    const DIR18 = path.join(FULL_DIR, "run18");
    const DIR18_WORKER = path.join(FULL_DIR, "worker18-data");
    fs.rmSync(DIR18, { recursive: true, force: true });
    fs.rmSync(DIR18_WORKER, { recursive: true, force: true });
    fs.mkdirSync(DIR18_WORKER, { recursive: true });
    const server18 = await startServer(DIR18, 3328, {
      WORKER_LOCAL: "0",
      WORKER_DISTRIBUTED: "on",
      WORKER_LEASE_SECONDS: "20",
    });
    let worker18 = null;
    try {
      const admin18 = makeClient(server18.base);
      const anon18 = makeClient(server18.base);
      eq((await admin18.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 18 (file d'envoi)");

      const w18Res = await admin18.request("POST", "/api/workers", { json: { name: "Worker file", concurrency: 1 } });
      const token18 = w18Res.data?.token || "";
      const workerId18 = w18Res.data?.worker?.id || "";
      check(w18Res.status === 201 && Boolean(token18), "Worker créé pour la file d'envoi");
      worker18 = await startWorkerProcess(DIR18_WORKER, {
        WORKER_SERVER_URL: server18.base,
        WORKER_TOKEN: token18,
        WORKER_NAME: "Worker file",
        WORKER_CONCURRENCY: "1",
        WORKER_POLL_MS: "150",
        WORKER_HEARTBEAT_MS: "400",
      });
      await waitFor(
        async () => {
          const view = (await admin18.request("GET", "/api/workers")).data?.workers?.find((w) => w.id === workerId18);
          return view?.online;
        },
        10_000,
        "connexion du worker de la file"
      );

      eq(
        (await anon18.request("POST", "/api/upload-queue", { json: { files: [{ name: "a.mp4", size: 1000 }] } })).status,
        401,
        "File d'envoi sans session refusée (401)"
      );
      eq(
        (await admin18.request("POST", "/api/upload-queue", { json: { files: [] } })).status,
        400,
        "File d'envoi vide refusée (400)"
      );
      eq(
        (await admin18.request("POST", "/api/upload-queue", { json: { files: [{ name: "", size: 1000 }] } })).status,
        400,
        "Fichier sans nom refusé (400)"
      );
      eq(
        (await admin18.request("POST", "/api/upload-queue", { json: { files: [{ name: "trop.mp4", size: 9 * 1024 * 1024 * 1024 }] } })).status,
        400,
        "Fichier de plus de 8 Go refusé dans la file (400)"
      );

      const queueRes = await admin18.request("POST", "/api/upload-queue", {
        json: {
          seg: 2,
          files: [
            { name: "Film 1.mp4", size: 1200 },
            { name: "Film 2.mp4", size: 2400 },
            { name: "Film 3.mp4", size: 3600 },
          ],
        },
      });
      const queued18 = queueRes.data?.jobs || [];
      const [q1, q2, q3] = queued18;
      check(
        queueRes.status === 202 &&
          queued18.length === 3 &&
          queued18.every((j) => UUID_RE_TEST(j.jobId) && j.name && j.publicPlayerUrl && j.publicStatusUrl),
        "Trois vidéos enregistrées en file avec leur lien public, sans attendre l'envoi"
      );
      check(
        queued18.map((j) => j.name).join("|") === "Film 1.mp4|Film 2.mp4|Film 3.mp4" &&
          queued18.every((j) => !fs.existsSync(path.join(DIR18, "outputs", j.jobId, "source"))) &&
          queued18.every((j) => fs.existsSync(path.join(DIR18, "outputs", j.jobId, "job.json"))),
        "File d'envoi : ordre conservé, aucun fichier vidéo source écrit sur le serveur"
      );
      const jobQ2 = await admin18.request("GET", `/api/jobs/${q2.jobId}`);
      check(
        jobQ2.status === 200 &&
          jobQ2.data?.status === "queued" &&
          jobQ2.data?.stage === "queued" &&
          jobQ2.data?.stageLabel === "En attente d'envoi" &&
          /attente|part automatiquement/i.test(jobQ2.data?.stageHint || "") &&
          jobQ2.data?.queuePosition === 2 &&
          jobQ2.data?.queueTotal === 3 &&
          jobQ2.data?.active === true,
        "Job en attente d'envoi : statut clair et position n° 2 sur 3 dans /api/jobs"
      );
      const status18 = await admin18.request("GET", "/api/status");
      const statusQ1 = status18.data?.jobs?.find((j) => j.id === q1.jobId);
      const statusQ3 = status18.data?.jobs?.find((j) => j.id === q3.jobId);
      check(
        statusQ1?.queuePosition === 1 &&
          statusQ3?.queuePosition === 3 &&
          statusQ3?.queueTotal === 3 &&
          statusQ1?.stageLabel === "En attente d'envoi" &&
          status18.data?.activeCount >= 3,
        "Onglet Status : les trois vidéos en attente sont actives avec leur position dans la file"
      );
      const contents18 = await admin18.request("GET", "/api/contents");
      const contentQ2 = contents18.data?.contents?.find((c) => c.id === q2.jobId);
      const contentQ3 = contents18.data?.contents?.find((c) => c.id === q3.jobId);
      check(
        contentQ2?.stage === "queued" &&
          contentQ2?.queuePosition === 2 &&
          contentQ2?.queueTotal === 3 &&
          contentQ3?.queuePosition === 3 &&
          contentQ2?.status === "processing" &&
          !contentQ2?.error,
        "Onglet Contenus : vidéos en attente visibles avec leur position dans la file"
      );

      const tokenQ3 = new URL(q3.publicStatusUrl, server18.base).searchParams.get("t") || "";
      const pubQ3 = await anon18.request("GET", `/api/public/status/${q3.jobId}?t=${encodeURIComponent(tokenQ3)}`);
      check(
        pubQ3.status === 200 &&
          pubQ3.data?.status === "queued" &&
          pubQ3.data?.stage === "queued" &&
          pubQ3.data?.stageLabel === "En file d'attente" &&
          pubQ3.data?.ready === false,
        "Suivi public d'une vidéo en attente : statut « En file d'attente », pas d'erreur"
      );
      const openQ3 = await openPublicPlayer(anon18, q3.jobId, tokenQ3);
      check(
        openQ3.res.status === 200 && openQ3.play?.state === "queued",
        "Lecteur public d'une vidéo en attente : écran d'attente « En file d'attente » puis bascule automatique"
      );
      const statusPage18 = await anon18.request("GET", "/status.html");
      check(
        String(statusPage18.data).includes("En file d'attente") &&
          String(statusPage18.data).includes("Votre média est en file d'attente"),
        "Page publique /status.html : libellé « En file d'attente » présent"
      );

      const beat18 = await admin18.request("POST", "/api/upload-queue/heartbeat", {
        json: { ids: [q1.jobId, q2.jobId, q3.jobId] },
      });
      check(beat18.status === 200 && beat18.data?.touched === 3, "Heartbeat de la file : les 3 jobs en attente restent vivants");
      const beatAnon = await anon18.request("POST", "/api/upload-queue/heartbeat", {
        json: { ids: [q1.jobId] },
      });
      eq(beatAnon.status, 401, "Heartbeat de la file sans session refusé (401)");

      const claimPending = await fetch(`${server18.base}/api/workers/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token18}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Worker file", concurrency: 1 }),
      });
      const claimPendingData = await claimPending.json().catch(() => null);
      check(
        claimPending.status === 200 && claimPendingData?.job === null,
        "Un job en attente d'envoi n'est jamais réclamé par un worker avant l'arrivée de la vidéo"
      );

      const cancelQ2 = await admin18.request("POST", `/api/upload-queue/${q2.jobId}/cancel`, {
        json: { error: "Envoi de la vidéo impossible : test réseau." },
      });
      const jobQ2After = await admin18.request("GET", `/api/jobs/${q2.jobId}`);
      check(
        cancelQ2.status === 200 &&
          jobQ2After.data?.status === "error" &&
          /test réseau/.test(jobQ2After.data?.error || ""),
        "Fichier de la file annulé : échec visible avec la raison"
      );
      const statusAfterCancel = await admin18.request("GET", "/api/status");
      const sQ3 = statusAfterCancel.data?.jobs?.find((j) => j.id === q3.jobId);
      check(
        sQ3?.queuePosition === 2 && sQ3?.queueTotal === 2,
        "Après annulation, la position des vidéos restantes est recalculée (n° 2 sur 2)"
      );

      const uploadForm18 = new FormData();
      uploadForm18.append("seg", "2");
      uploadForm18.append("video", new Blob([fs.readFileSync(samplePath)], { type: "video/mp4" }), "Film 1.mp4");
      const upload18 = await fetch(`${server18.base}/upload?id=${encodeURIComponent(q1.jobId)}&seg=2`, {
        method: "POST",
        headers: {
          cookie: admin18.cookie,
          "x-upload-size": String(fs.statSync(samplePath).size),
        },
        body: uploadForm18,
      });
      const upload18Data = await upload18.json().catch(() => null);
      check(
        upload18.status === 202 && upload18Data?.jobId === q1.jobId,
        "L'envoi reprend le job en attente avec le même identifiant et le même lien public"
      );
      const jobQ1Done = await waitJob(admin18, q1.jobId, 30_000);
      check(
        jobQ1Done.status === "done" && jobQ1Done.segmentsTotal >= 1,
        "La vidéo de la file est convertie par le worker sans stockage source sur le serveur"
      );
      check(
        !fs.existsSync(path.join(DIR18, "outputs", q1.jobId, "source")),
        "Après conversion depuis la file : toujours aucun fichier source sur le disque du serveur"
      );
      const statusFinal = await admin18.request("GET", "/api/status");
      const q3Final = statusFinal.data?.jobs?.find((j) => j.id === q3.jobId);
      check(
        q3Final?.status === "queued" &&
          q3Final?.queuePosition === 1 &&
          q3Final?.queueTotal === 1 &&
          q3Final?.stageLabel === "En attente d'envoi",
        "Après la première vidéo, la suivante passe n° 1 sur 1 et reste prête à partir"
      );
      const q3Disk = JSON.parse(fs.readFileSync(path.join(DIR18, "outputs", q3.jobId, "job.json"), "utf8"));
      check(
        q3Disk.sourceMode === "pending-upload" &&
          q3Disk.sourceReady === false &&
          !fs.existsSync(path.join(DIR18, "outputs", q3.jobId, "source")),
        "Job suivant : petit suivi en attente, aucune source ni gros fichier stocké"
      );

      const appQueueJs = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
      const indexQueueHtml = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      const queueCss = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
      const statusQueueJs = fs.readFileSync(path.join(ROOT, "public", "js", "status.js"), "utf8");
      const contentsQueueJs = fs.readFileSync(path.join(ROOT, "public", "js", "contents.js"), "utf8");
      check(
        /id="videoInput"[^>]*multiple/.test(indexQueueHtml) &&
          /id="queueBox"/.test(indexQueueHtml) &&
          /id="queueList"/.test(indexQueueHtml) &&
          /plusieurs vidéos possibles/.test(indexQueueHtml) &&
          /espace l'une après l'autre|l'une après l'autre automatiquement/i.test(indexQueueHtml),
        "Interface Convertir : sélection multiple et panneau de file d'envoi présents"
      );
      check(
        /async function startFileQueue/.test(appQueueJs) &&
          /\/api\/upload-queue/.test(appQueueJs) &&
          /\/api\/upload-queue\/heartbeat/.test(appQueueJs) &&
          /for \(let index = 0; index < uploadQueueItems\.length; index\+\+\)/.test(appQueueJs) &&
          /await uploadVideo\(item\.file, seg, item\.jobId/.test(appQueueJs) &&
          /\/cancel/.test(appQueueJs) &&
          /position n° \$\{pos\}/.test(appQueueJs),
        "Interface : envoi automatique l'un après l'autre, heartbeat, annulation si échec et position affichée"
      );
      check(
        /item\.queuePosition/.test(statusQueueJs) &&
          /Position dans la file/.test(statusQueueJs) &&
          /item\.queuePosition/.test(contentsQueueJs) &&
          /Vidéo en attente d'envoi dans la file/.test(contentsQueueJs),
        "Interface Status et Contenus : position dans la file affichée sur les cartes"
      );
      check(
        /\.upload-queue\s*\{/.test(queueCss) &&
          /\.upload-queue-list\s*\{[^}]*max-height/.test(queueCss) &&
          /\.queue-name\s*\{[^}]*text-overflow:\s*ellipsis/.test(queueCss) &&
          /\.upload-queue\s*\{[^}]*padding:\s*0\.75rem/.test(queueCss),
        "File d'envoi : liste bornée en hauteur, noms longs tronqués, mise en page compacte sur mobile"
      );
    } finally {
      await stopProcess(worker18?.child);
      await stopServer(server18);
    }
  }

  console.log("7v. Notifications Telegram : test admin, vidéo prête, erreur, cookie TikTok, anti-doublon, rafales et bot absent");
  {
    const id5bNotif = telegramDeliveries.filter(
      (d) => d.body?.chat_id === "-100555000" && /Échec/.test(d.body?.text || "") && /Reprise worker\.mp4/.test(d.body?.text || "")
    );
    check(
      id5bNotif.length === 1 && id5bNotif[0].body.message_thread_id === 9,
      "Worker : échec non temporaire notifié une seule fois sur Telegram (sujet du chat demandé)"
    );
    const lost5 = telegramDeliveries.filter(
      (d) => d.body?.chat_id === "-100555000" && /Worker perdu/.test(d.body?.text || "") && /Worker test/.test(d.body?.text || "")
    );
    const lostIds5 = lost5
      .map((d) => (/ID : ([0-9a-f-]+)/.exec(d.body.text || "") || [])[1])
      .filter(Boolean);
    check(
      lost5.length >= 1 &&
        lostIds5.length === lost5.length &&
        new Set(lostIds5).size === lostIds5.length &&
        /ID :/.test(lost5[0].body.text),
      "Worker perdu (bail dépassé) notifié sur Telegram avec anti-doublon par job"
    );

    const DIR19 = path.join(FULL_DIR, "run19");
    fs.mkdirSync(DIR19, { recursive: true });
    const server19 = await startServer(DIR19, 3329, {
      TELEGRAM_BOT_TOKEN: TG_TOKEN,
      TELEGRAM_CHAT_ID: "-1001234567890:42",
      TELEGRAM_API_BASE: TELEGRAM_BASE,
      TELEGRAM_MIN_INTERVAL_MS: "5",
      TELEGRAM_MAX_MESSAGES_PER_MINUTE: "100",
    });
    try {
      createUserInDir(DIR19, BOB_USER, BOB_PASS);
      const admin19 = makeClient(server19.base);
      const bob19 = makeClient(server19.base);
      const anon19 = makeClient(server19.base);
      eq((await admin19.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 19 (Telegram)");
      eq((await bob19.login(BOB_USER, BOB_PASS)).status, 200, "Connexion de bob sur le serveur 19 (Telegram)");
      const CHAT19 = "-1001234567890";
      const forChat19 = () => telegramDeliveries.filter((d) => d.body?.chat_id === CHAT19);

      const cfg19 = await admin19.request("GET", "/api/config");
      check(
        cfg19.status === 200 && cfg19.data?.telegramConfigured === true && !JSON.stringify(cfg19.data).includes(TG_TOKEN),
        "GET /api/config signale Telegram configuré sans jamais exposer le jeton"
      );

      eq((await anon19.request("POST", "/api/settings/test-telegram")).status, 401, "POST /api/settings/test-telegram sans session refusé (401)");
      eq((await bob19.request("POST", "/api/settings/test-telegram")).status, 403, "POST /api/settings/test-telegram refusé à un compte non-admin (403)");

      let res19 = await admin19.request("POST", "/api/settings/test-telegram");
      check(res19.status === 200 && res19.data?.ok === true, "POST /api/settings/test-telegram envoie un message de test (admin)");
      const testMsg = await waitForTelegram(
        (d) => d.body?.chat_id === CHAT19 && /Test tk-cdn/.test(d.body?.text || ""),
        "message de test Telegram"
      );
      check(
        testMsg.body.message_thread_id === 42 && testMsg.method === "POST" && /\/bot123456:TEST-telegram-token-0123456789\/sendMessage$/.test(testMsg.url),
        "Message Telegram envoyé à l'API Bot avec le chat, le sujet (topic) et le jeton du bot"
      );

      // Panne Telegram : réponse d'erreur claire, le serveur reste disponible.
      telegramFailMode = true;
      res19 = await admin19.request("POST", "/api/settings/test-telegram");
      check(
        res19.status === 502 && /Envoi Telegram impossible/.test(res19.data?.error || "") && !JSON.stringify(res19.data).includes(TG_TOKEN),
        "Échec d'envoi Telegram : réponse 502 claire, jeton absent de la réponse"
      );
      telegramFailMode = false;
      eq((await admin19.request("GET", "/api/config")).status, 200, "Après un échec Telegram, le serveur répond toujours normalement");

      // Vidéo prête : un seul message pour ce média.
      const readyMedia = await uploadMedia(admin19, server19.base, samplePath, "Telegram prête.mp4", 2);
      const readyMsg = await waitForTelegram(
        (d) => d.body?.chat_id === CHAT19 && /Vidéo prête/.test(d.body?.text || "") && (d.body?.text || "").includes(readyMedia.id),
        "notification vidéo prête Telegram"
      );
      check(
        readyMsg.body.text.includes("Telegram prête.mp4") && /Durée :/.test(readyMsg.body.text),
        "Vidéo prête : message Telegram avec le nom du média, la durée et l'identifiant"
      );
      await sleep(200);
      eq(
        forChat19().filter((d) => /Vidéo prête/.test(d.body?.text || "") && (d.body?.text || "").includes(readyMedia.id)).length,
        1,
        "Vidéo prête : un seul message Telegram pour ce média (anti-doublon)"
      );

      // Job en échec : un seul message pour ce job.
      const badId = crypto.randomUUID();
      const badForm = new FormData();
      badForm.append("seg", "2");
      badForm.append("video", new Blob([Buffer.from("ceci n'est pas une vidéo")], { type: "video/mp4" }), "Telegram échec.mp4");
      const badRes = await fetch(`${server19.base}/upload?id=${encodeURIComponent(badId)}&seg=2`, {
        method: "POST",
        headers: { cookie: admin19.cookie },
        body: badForm,
      });
      check(badRes.status === 202, "Vidéo invalide acceptée puis traitée (202)");
      const badJob = await waitJob(admin19, badId);
      eq(badJob?.status, "error", "Vidéo invalide : job en échec");
      const errMsg = await waitForTelegram(
        (d) => d.body?.chat_id === CHAT19 && /Échec/.test(d.body?.text || "") && (d.body?.text || "").includes(badId),
        "notification d'échec Telegram"
      );
      check(
        errMsg.body.text.includes("Telegram échec.mp4") && /ID :/.test(errMsg.body.text),
        "Job en échec : message Telegram avec le nom du média, la raison et l'identifiant"
      );
      await sleep(200);
      eq(
        forChat19().filter((d) => /Échec/.test(d.body?.text || "") && (d.body?.text || "").includes(badId)).length,
        1,
        "Job en échec : un seul message Telegram pour ce job (anti-doublon)"
      );

      // Cookie TikTok expiré : une seule alerte malgré deux échecs, puis retour à la normale.
      await mockConfig({ tiktokSessionExpired: true });
      const libFail1 = await admin19.request("DELETE", "/api/library", { json: { ids: ["999999999"] } });
      const libFail2 = await admin19.request("DELETE", "/api/library", { json: { ids: ["999999999"] } });
      check(libFail1.status === 502 && libFail2.status === 502, "Bibliothèque TikTok en erreur de session : deux réponses 502");
      const tkMsg = await waitForTelegram(
        (d) => d.body?.chat_id === CHAT19 && /Cookie TikTok expiré/.test(d.body?.text || ""),
        "alerte cookie TikTok Telegram"
      );
      check(/TIKTOK_COOKIE/.test(tkMsg.body.text), "Cookie TikTok expiré : message Telegram clair avec TIKTOK_COOKIE");
      await sleep(250);
      eq(
        forChat19().filter((d) => /Cookie TikTok expiré/.test(d.body?.text || "")).length,
        1,
        "Cookie TikTok expiré : une seule alerte malgré deux échecs successifs"
      );
      await mockConfig({ tiktokSessionExpired: false });
      const libOk = await admin19.request("DELETE", "/api/library", { json: { ids: ["999999999"] } });
      const tkOkMsg = await waitForTelegram(
        (d) => d.body?.chat_id === CHAT19 && /TikTok répond de nouveau/.test(d.body?.text || ""),
        "retour à la normale TikTok Telegram"
      );
      check(
        libOk.status !== 502 && /valide/.test(tkOkMsg.body.text),
        "Cookie TikTok rétabli : notification de retour à la normale"
      );
      await admin19.request("DELETE", "/api/library", { json: { ids: ["999999999"] } });
      await sleep(200);
      eq(
        forChat19().filter((d) => /TikTok répond de nouveau/.test(d.body?.text || "")).length,
        1,
        "Retour TikTok : un seul message de rétablissement"
      );

      // Bot non configuré : rien n'est envoyé, le serveur répond proprement.
      const adminNoTg = makeClient(server1.base);
      eq((await adminNoTg.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 1 sans Telegram");
      const cfgNoTg = await adminNoTg.request("GET", "/api/config");
      check(cfgNoTg.data?.telegramConfigured === false, "Serveur sans variables Telegram : configuré = false");
      const noTgTest = await adminNoTg.request("POST", "/api/settings/test-telegram");
      check(
        noTgTest.status === 503 && /TELEGRAM_BOT_TOKEN/.test(noTgTest.data?.error || ""),
        "Bot non configuré : test Telegram refusé proprement (503) sans rien envoyer"
      );

      // Interface : bouton de test dans l'onglet Workers.
      const tgUiHtml = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      const tgUiJs = fs.readFileSync(path.join(ROOT, "public", "js", "workers.js"), "utf8");
      check(
        /id="workersTelegramTest"/.test(tgUiHtml) && /Envoyer un test/.test(tgUiHtml) && /\/api\/settings\/test-telegram/.test(tgUiJs),
        "Dashboard : bouton « Envoyer un test » Telegram dans l'onglet Workers"
      );

      // Module Telegram seul (processus séparé) : anti-doublon, rafales,
      // options on/off, échec d'envoi sans plantage et jeton jamais journalisé.
      const telegramModuleUrl = `file://${path.join(ROOT, "lib", "telegram.js")}`;
      const telegramProbe = (env, body) =>
        runCommand(
          process.execPath,
          ["--input-type=module", "-e", `const tg = await import(${JSON.stringify(telegramModuleUrl)});\n${body}`],
          { cwd: ROOT, env: { ...process.env, TELEGRAM_API_BASE: TELEGRAM_BASE, ...env }, timeoutMs: 20_000 }
        );
      const probeJson = (probeResult) => {
        const match = /PROBE_JSON=(\{.*\})/.exec(probeResult.output || "");
        try {
          return match ? JSON.parse(match[1]) : null;
        } catch {
          return null;
        }
      };

      const probeBasic = await telegramProbe(
        {
          TELEGRAM_BOT_TOKEN: TG_TOKEN,
          TELEGRAM_CHAT_ID: "42:7",
          TELEGRAM_MIN_INTERVAL_MS: "0",
          TELEGRAM_MAX_MESSAGES_PER_MINUTE: "20",
        },
        `
const out = {};
const readyJob = { id: "u-ready-1", name: "Vidéo unitaire", duration: 75 };
out.ready1 = tg.notifyJobReady(readyJob);
out.ready2 = tg.notifyJobReady(readyJob);
out.err1 = tg.notifyJobError({ id: "u-err-1", name: "Échec unitaire" }, "Panne simulée");
out.err2 = tg.notifyJobError({ id: "u-err-1", name: "Échec unitaire" }, "Panne simulée");
out.lost1 = tg.notifyWorkerLost({ id: "u-lost-1", name: "Perdu unitaire", workerName: "Worker A" }, "bail dépassé");
out.lost2 = tg.notifyWorkerLost({ id: "u-lost-1", name: "Perdu unitaire", workerName: "Worker A" }, "bail dépassé");
out.tk1 = tg.notifyTikTokSessionError("HTTP 401");
out.tk2 = tg.notifyTikTokSessionError("HTTP 401");
await tg.flushTelegram();
out.tkOk1 = tg.notifyTikTokSuccess();
out.tkOk2 = tg.notifyTikTokSuccess();
await tg.flushTelegram();
out.status = tg.telegramStatus();
console.log("PROBE_JSON=" + JSON.stringify(out));`
      );
      const basic = probeJson(probeBasic);
      check(
        probeBasic.status === 0 && basic &&
          basic.ready1 === true && basic.ready2 === false &&
          basic.err1 === true && basic.err2 === false &&
          basic.lost1 === true && basic.lost2 === false &&
          basic.tk1 === true && basic.tk2 === false &&
          basic.tkOk1 === true && basic.tkOk2 === false &&
          basic.status?.configured === true && basic.status?.ready === true,
        "Module Telegram : anti-doublon prêt / erreur / worker / TikTok et retour à la normale une seule fois"
      );
      const unitMsgs = telegramDeliveries.filter((d) => d.body?.chat_id === "42");
      check(
        unitMsgs.length === 5 &&
          unitMsgs.every((d) => d.body.message_thread_id === 7) &&
          /Vidéo prête : Vidéo unitaire/.test(unitMsgs[0]?.body?.text || "") &&
          /1 min 15 s/.test(unitMsgs[0]?.body?.text || "") &&
          /Échec : Échec unitaire/.test(unitMsgs[1]?.body?.text || "") &&
          /Worker perdu : Worker A/.test(unitMsgs[2]?.body?.text || "") &&
          /Cookie TikTok expiré/.test(unitMsgs[3]?.body?.text || "") &&
          /TikTok répond de nouveau/.test(unitMsgs[4]?.body?.text || "") &&
          !unitMsgs.some((d) => d.raw.includes(TG_TOKEN)),
        "Module Telegram : cinq messages exactement (prêt, erreur, worker, alerte TikTok, rétablissement), sans le jeton"
      );

      const probeBurst = await telegramProbe(
        {
          TELEGRAM_BOT_TOKEN: TG_TOKEN,
          TELEGRAM_CHAT_ID: "43",
          TELEGRAM_MIN_INTERVAL_MS: "0",
          TELEGRAM_MAX_MESSAGES_PER_MINUTE: "2",
        },
        `
const out = {};
for (let i = 0; i < 4; i++) out["e" + i] = tg.notifyJobError({ id: "burst-" + i, name: "Rafale " + i }, "Panne " + i);
await tg.flushTelegram();
console.log("PROBE_JSON=" + JSON.stringify(out));`
      );
      await sleep(100);
      eq(
        telegramDeliveries.filter((d) => d.body?.chat_id === "43").length,
        2,
        "Module Telegram : rafale de 4 messages limitée à 2 par minute (anti-spam)"
      );
      check(probeBurst.status === 0 && probeJson(probeBurst)?.e3 === true, "Module Telegram : la limite de rafale ne bloque jamais l'appelant");

      const probeFail = await telegramProbe(
        {
          TELEGRAM_BOT_TOKEN: TG_TOKEN,
          TELEGRAM_CHAT_ID: "44",
          TELEGRAM_API_BASE: "http://127.0.0.1:1",
          TELEGRAM_MIN_INTERVAL_MS: "0",
          TELEGRAM_MAX_MESSAGES_PER_MINUTE: "10",
        },
        `
const out = {};
out.first = tg.notifyJobReady({ id: "fail-job-1", name: "Hors ligne" });
await tg.flushTelegram();
out.second = tg.notifyJobError({ id: "fail-job-2", name: "Après échec" }, "Toujours là");
await tg.flushTelegram();
out.status = tg.telegramStatus();
console.log("PROBE_JSON=" + JSON.stringify(out));`
      );
      const failed = probeJson(probeFail);
      check(
        probeFail.status === 0 && failed?.first === true && failed?.second === true &&
          failed?.status?.configured === true &&
          /\[telegram\] envoi impossible/.test(probeFail.output || "") &&
          !probeFail.output.includes(TG_TOKEN) &&
          !/Unhandled|ERR_UNHANDLED/i.test(probeFail.output || ""),
        "Module Telegram : échec d'envoi journalisé sans plantage, jeton jamais journalisé"
      );

      const deliveriesBeforeDisabled = telegramDeliveries.length;
      const probeDisabled = await telegramProbe(
        { TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" },
        `
const out = {};
out.ready = tg.notifyJobReady({ id: "off-1", name: "Off" });
out.err = tg.notifyJobError({ id: "off-1" }, "Panne");
out.lost = tg.notifyWorkerLost({ id: "off-1" }, "bail");
out.tk = tg.notifyTikTokSessionError("401");
out.tkOk = tg.notifyTikTokSuccess();
out.test = await tg.sendTelegramTest();
await tg.flushTelegram();
out.status = tg.telegramStatus();
console.log("PROBE_JSON=" + JSON.stringify(out));`
      );
      const disabledProbe = probeJson(probeDisabled);
      check(
        probeDisabled.status === 0 && disabledProbe &&
          disabledProbe.ready === false && disabledProbe.err === false &&
          disabledProbe.lost === false && disabledProbe.tk === false &&
          disabledProbe.test?.ok === false && /pas configuré/.test(disabledProbe.test?.error || "") &&
          disabledProbe.status?.configured === false &&
          telegramDeliveries.length === deliveriesBeforeDisabled,
        "Module Telegram : bot non configuré = tout désactivé, aucun message envoyé, aucune erreur"
      );

      const probeFlags = await telegramProbe(
        {
          TELEGRAM_BOT_TOKEN: TG_TOKEN,
          TELEGRAM_CHAT_ID: "46",
          TELEGRAM_NOTIFY_READY: "off",
          TELEGRAM_NOTIFY_ERRORS: "off",
          TELEGRAM_NOTIFY_TIKTOK: "off",
          TELEGRAM_NOTIFY_WORKER: "off",
          TELEGRAM_MIN_INTERVAL_MS: "0",
        },
        `
const out = {};
out.ready = tg.notifyJobReady({ id: "flag-1", name: "Flag" });
out.err = tg.notifyJobError({ id: "flag-2" }, "Panne");
out.lost = tg.notifyWorkerLost({ id: "flag-3" }, "bail");
out.tk = tg.notifyTikTokSessionError("401");
out.test = await tg.sendTelegramTest();
await tg.flushTelegram();
out.status = tg.telegramStatus();
console.log("PROBE_JSON=" + JSON.stringify(out));`
      );
      const flagsProbe = probeJson(probeFlags);
      check(
        probeFlags.status === 0 && flagsProbe &&
          flagsProbe.ready === false && flagsProbe.err === false &&
          flagsProbe.lost === false && flagsProbe.tk === false &&
          flagsProbe.test?.ok === true &&
          flagsProbe.status?.ready === false && flagsProbe.status?.errors === false &&
          flagsProbe.status?.tiktok === false && flagsProbe.status?.worker === false,
        "Module Telegram : TELEGRAM_NOTIFY_*=off coupe chaque alerte mais le test manuel fonctionne"
      );
      await sleep(100);
      const flagMsgs = telegramDeliveries.filter((d) => d.body?.chat_id === "46");
      check(
        flagMsgs.length === 1 && /Test tk-cdn/.test(flagMsgs[0]?.body?.text || ""),
        "Module Telegram : alertes coupées par variable = seul le message de test part"
      );

      const logs19 = (server19.logs || []).join("");
      check(!logs19.includes(TG_TOKEN), "Journaux du serveur Telegram : le jeton du bot n'apparaît jamais");
    } finally {
      await mockConfig({ tiktokSessionExpired: false }).catch(() => {});
      telegramFailMode = false;
      await stopServer(server19);
    }
  }

  console.log("7w. Lecture publique : recherche TikTok bornée, cooldown et messages clairs");
  {
    const DIR20 = path.join(FULL_DIR, "run20");
    fs.mkdirSync(DIR20, { recursive: true });
    const seedImages20 = Array.from({ length: 600 }, (_, index) => ({
      webUri: `seed20_${index}`,
      name: `seed20-${index}`,
    }));
    await mockCall("/__mock/seed-images", { method: "POST", json: { images: seedImages20 } });
    await mockConfig({ tiktokListDelayMs: 500 });
    let server20 = null;
    try {
      server20 = await startServer(DIR20, 3330, { TIKTOK_SCAN_TIMEOUT_MS: "800" });
      const admin20 = makeClient(server20.base);
      const anon20 = makeClient(server20.base);
      eq((await admin20.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 20 (lecture bornée)");
      // Envoi rapide : la lenteur simulée ne concerne que les scans de lecture.
      await mockConfig({ tiktokListDelayMs: 0 });
      const stuckMedia20 = await uploadMedia(admin20, server20.base, samplePath, "Ancien média sans web_uri.mp4", 2);
      const media20 = await admin20.request("GET", "/api/media");
      const item20 = media20.data?.items?.find((item) => item.id === stuckMedia20.id);
      const shareToken20 = new URL(item20?.publicPlayerUrl || "http://x/", "http://x").searchParams.get("t") || "";
      check(Boolean(shareToken20), "Serveur 20 : lien public stable du média prêt");
      // Le serveur garde le job terminé en mémoire : on l'arrête pour relire le
      // job.json réécrit (ancien format sans web_uri) au démarrage suivant.
      await stopServer(server20);
      const jobDir20 = path.join(DIR20, "outputs", stuckMedia20.id);
      const jobFile20 = path.join(jobDir20, "job.json");
      const jobDisk20 = JSON.parse(fs.readFileSync(jobFile20, "utf8"));
      // Les images du média sont retirées de la bibliothèque simulée : la
      // recherche par nom/file_id ne pourra rien retrouver (cas d'un vieux
      // média dont les images TikTok ont disparu).
      for (const entry of jobDisk20.segments) {
        if (entry.webUri) {
          await mockCall("/__mock/delete-image", { method: "POST", json: { webUri: entry.webUri } });
        }
      }
      jobDisk20.segments = jobDisk20.segments.map((entry) => ({ segment: entry.segment, name: entry.name }));
      fs.writeFileSync(jobFile20, JSON.stringify(jobDisk20));
      await mockConfig({ tiktokListDelayMs: 500 });
      server20 = await startServer(DIR20, 3330, { TIKTOK_SCAN_TIMEOUT_MS: "800" });
      eq((await admin20.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Reconnexion admin après redémarrage du serveur 20");
      const visit20 = await openPublicPlayer(anon20, stuckMedia20.id, shareToken20);
      check(
        visit20.res.status === 200 && Boolean(visit20.play?.token),
        "Serveur 20 : player public ouvert pour un média aux segments sans web_uri"
      );
      const startedFirst20 = Date.now();
      const playlist20 = await anon20.request(
        "GET",
        `/api/public/player/${stuckMedia20.id}/master.m3u8?t=${encodeURIComponent(visit20.play?.token || "")}`
      );
      const elapsedFirst20 = Date.now() - startedFirst20;
      const text20 = String(playlist20.data?.error || "");
      check(
        playlist20.status === 422 &&
          /application\/json/i.test(playlist20.headers.get("content-type") || "") &&
          playlist20.data?.code === "SEGMENTS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(text20) &&
          !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque/i.test(text20) &&
          elapsedFirst20 < 4000,
        `Serveur 20 : recherche bornée (422 JSON générique en ${elapsedFirst20} ms, pas de 503 en boucle)`
      );
      await mockConfig({ tiktokListDelayMs: 0 });
      // Le serveur lit la bibliothèque en arrière-plan au démarrage : attendre
      // que cette lecture initiale soit finie avant de compter les appels.
      const lastHits20 = { value: -1, since: 0 };
      await waitFor(
        async () => {
          const value = (await mockState()).hits.materialList;
          const now = Date.now();
          if (value !== lastHits20.value) {
            lastHits20.value = value;
            lastHits20.since = now;
            return false;
          }
          // Laisse finir les pages déjà en vol (délai simulé de 500 ms) avant
          // de compter les appels de la seconde lecture.
          return now - lastHits20.since >= 1200;
        },
        8000,
        "fin de la lecture initiale de la bibliothèque du serveur 20"
      );
      const hitsBeforeSecond20 = (await mockState()).hits.materialList;
      const startedSecond20 = Date.now();
      const again20 = await anon20.request(
        "GET",
        `/api/public/player/${stuckMedia20.id}/master.m3u8?t=${encodeURIComponent(visit20.play?.token || "")}`
      );
      const elapsedSecond20 = Date.now() - startedSecond20;
      const hitsAfterSecond20 = (await mockState()).hits.materialList;
      check(
        again20.status === 422 &&
          again20.data?.code === "SEGMENTS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(String(again20.data?.error || "")) &&
          !/TikTok|bibliothèque/i.test(String(again20.data?.error || "")) &&
          elapsedSecond20 < 1500 &&
          hitsAfterSecond20 === hitsBeforeSecond20,
        "Serveur 20 : aucun nouveau scan pendant le délai de reprise (422 immédiat)"
      );
      const serverLogs20 = (server20.logs || []).join("");
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(serverLogs20),
        "Serveur 20 : aucun rejet non géré après l'arrêt du scan"
      );

      // Sonde module : résolution d'URLs bornée, échec mémorisé puis nouvelle tentative différée.
      const tiktokModuleUrl20 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
      const probeDir20 = path.join(DIR20, "probe");
      fs.mkdirSync(probeDir20, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 500 });
      const urlProbe20 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl20)});\nconst out = {};\nconst t0 = Date.now();\nconst first = await tk.resolveImageUrlsBounded(["missing-uri-20a", "missing-uri-20b"], { waitMs: 5000 });\nout.firstMs = Date.now() - t0;\nout.firstMissing = first.missing.length;\nout.firstResolving = first.resolving;\nconst t1 = Date.now();\nconst second = await tk.resolveImageUrlsBounded(["missing-uri-20a", "missing-uri-20b"], { waitMs: 5000 });\nout.secondMs = Date.now() - t1;\nout.secondMissing = second.missing.length;\nout.secondResolving = second.resolving;\nout.stateTimedOut = tk.getUrlResolutionState().timedOut === true;\nlet threw = false;\ntry { await tk.resolveImageUrls(["missing-uri-20a", "missing-uri-20b"], { timeoutMs: 1000 }); } catch (err) { threw = /URLs TikTok introuvables/.test(err.message); }\nout.threw = threw;\nconsole.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir20,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            TIKTOK_SCAN_TIMEOUT_MS: "600",
            MOCK_BASE,
          },
          timeoutMs: 20_000,
        }
      );
      const urlMatch20 = /PROBE_JSON=(\{.*\})/.exec(urlProbe20.output || "");
      let urlOut20 = null;
      try {
        urlOut20 = urlMatch20 ? JSON.parse(urlMatch20[1]) : null;
      } catch {
        urlOut20 = null;
      }
      check(
        urlProbe20.status === 0 && urlOut20 &&
          urlOut20.firstMissing === 2 && urlOut20.firstResolving === false &&
          urlOut20.firstMs < 3000 &&
          urlOut20.secondMissing === 2 && urlOut20.secondResolving === false &&
          urlOut20.secondMs < 500 &&
          urlOut20.stateTimedOut === true &&
          urlOut20.threw === true &&
          !/Unhandled|ERR_UNHANDLED/i.test(urlProbe20.output || ""),
        "Module TikTok : résolution d'URLs bornée dans le temps, échec mémorisé et nouvel essai différé"
      );

      const playerUi20 = fs.readFileSync(path.join(ROOT, "public", "js", "player.js"), "utf8");
      const tiktokLib20 = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
      const serverSrc20 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      const configSrc20 = fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8");
      check(
        /timeoutMs = config\.tiktokScanTimeoutMs/.test(tiktokLib20) &&
          /controller\.abort\(\)/.test(tiktokLib20) &&
          /URL_SCAN_FAILED_COOLDOWN_MS = 30_000/.test(tiktokLib20) &&
          /timedOut/.test(tiktokLib20) &&
          /TIKTOK_SCAN_TIMEOUT_MS/.test(configSrc20) &&
          /SEGMENT_LOOKUP_FAILED_COOLDOWN_MS = 60_000/.test(serverSrc20) &&
          /previousLookup\?\.at/.test(serverSrc20) &&
          /sendPlaylistJsonError\(res, 422/.test(serverSrc20) &&
          /getUrlResolutionState/.test(tiktokLib20) &&
          /pas encore prête sur le serveur \(HTTP 503\)/.test(playerUi20) &&
          /Le serveur n'a pas pu préparer la vidéo \(HTTP \$\{check\.status\}\)/.test(playerUi20),
        "Lecture : scans TikTok bornés dans le temps, délais de reprise, 422 JSON clair et message 503 lisible dans le player"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
      await stopServer(server20);
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7x. Recherche des segments : pages en parallèle et arrêt précoce");
  {
    const DIR21 = path.join(FULL_DIR, "run21");
    fs.mkdirSync(DIR21, { recursive: true });
    const tiktokModuleUrl21 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    const probeDir21 = path.join(DIR21, "probe");
    fs.mkdirSync(probeDir21, { recursive: true });
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    try {
      const probe21 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl21)});\nconst mock = process.env.MOCK_BASE;\nconst post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());\nconst state = () => fetch(mock + "/__mock/state").then((r) => r.json());\nconst out = {};\n// 1) Cible en page 30 sur 1600 images : scan parallèle (8 par défaut) puis séquentiel (1).\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 1600 }, (_, i) => ({ webUri: "p21_" + i, name: "p21-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 80 });\nlet t0 = Date.now();\nlet res = await tk.lookupLibraryImages({ names: ["p21-120"], concurrency: 8, timeoutMs: 20000 });\nout.parMs = Date.now() - t0;\nout.parFound = res.byName.has("p21-120") && res.byName.get("p21-120").webUri === "p21_120";\nout.parScanned = res.scannedPages;\nout.parTruncated = res.truncated;\nout.parTimedOut = res.timedOut;\nlet st = await state();\nout.parHits = st.hits.materialList;\nout.parMaxConcurrent = st.hits.materialListMaxConcurrent;\nout.parMaxPage = Math.max(...st.hits.materialListPages);\nout.parHasPage250 = st.hits.materialListPages.includes(250);\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 1600 }, (_, i) => ({ webUri: "p21_" + i, name: "p21-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 80 });\nt0 = Date.now();\nres = await tk.lookupLibraryImages({ names: ["p21-120"], concurrency: 1, timeoutMs: 20000 });\nout.seqMs = Date.now() - t0;\nout.seqFound = res.byName.has("p21-120");\nout.seqScanned = res.scannedPages;\nst = await state();\nout.seqHits = st.hits.materialList;\n// 2) Fin de bibliothèque : 120 images = 3 pages (la 3e incomplète), cible trouvée.\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 120 }, (_, i) => ({ webUri: "e21_" + i, name: "e21-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 20 });\nres = await tk.lookupLibraryImages({ names: ["e21-5", "absente-21"], timeoutMs: 10000 });\nout.endFound = res.byName.has("e21-5");\nout.endScanned = res.scannedPages;\nout.endTruncated = res.truncated;\nout.endTimedOut = res.timedOut;\nst = await state();\nout.endHits = st.hits.materialList;\nout.endMaxPage = Math.max(...st.hits.materialListPages);\n// 3) Délai global respecté avec le scan parallèle (pages lentes, cible introuvable).\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 600 }, (_, i) => ({ webUri: "t21_" + i, name: "t21-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 300 });\nt0 = Date.now();\nres = await tk.lookupLibraryImages({ names: ["introuvable-21"], concurrency: 8, timeoutMs: 600 });\nout.toMs = Date.now() - t0;\nout.toTimedOut = res.timedOut;\nout.toScanned = res.scannedPages;\nout.toMaxConcurrent = (await state()).hits.materialListMaxConcurrent;\nconsole.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir21,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            MOCK_BASE,
          },
          timeoutMs: 30_000,
        }
      );
      const match21 = /PROBE_JSON=(\{.*\})/.exec(probe21.output || "");
      let out21 = null;
      try {
        out21 = match21 ? JSON.parse(match21[1]) : null;
      } catch {
        out21 = null;
      }
      check(
        probe21.status === 0 && out21 && out21.parFound && out21.parMaxConcurrent >= 4 &&
          out21.parScanned === 30 && out21.parTruncated === false && out21.parTimedOut === false &&
          out21.parHits >= 30 && out21.parHits <= 55 && out21.parMaxPage <= 45 &&
          out21.parHasPage250 === false,
        "Recherche TikTok : pages lues en parallèle (plusieurs requêtes simultanées) et arrêt précoce dès que le segment est trouvé"
      );
      check(
        out21 && out21.seqFound && out21.seqScanned === 30 && out21.seqHits === 30 &&
          out21.parMs < 1600 && out21.parMs * 1.5 < out21.seqMs,
        `Recherche TikTok : le scan parallèle est plus rapide que le scan séquentiel (${out21?.parMs} ms contre ${out21?.seqMs} ms)`
      );
      check(
        out21 && out21.endFound && out21.endScanned === 3 && out21.endTruncated === false &&
          out21.endTimedOut === false && out21.endHits >= 3 && out21.endHits <= 12 &&
          out21.endMaxPage <= 11,
        "Recherche TikTok : une page incomplète termine la bibliothèque sans continuer jusqu'à la page 250"
      );
      check(
        out21 && out21.toTimedOut === true && out21.toMs < 1500 &&
          out21.toScanned <= 8 && out21.toMaxConcurrent >= 4,
        `Recherche TikTok : délai global respecté avec les pages parallèles (${out21?.toMs} ms, ${out21?.toScanned} page(s))`
      );
      const tiktokLib21 = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
      const configSrc21 = fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8");
      check(
        /async function scanLibraryPages/.test(tiktokLib21) &&
          /shouldStop/.test(tiktokLib21) &&
          /endOfLibrary/.test(tiktokLib21) &&
          /TIKTOK_SCAN_PAGE_CONCURRENCY/.test(configSrc21) &&
          /tiktokScanPageConcurrency: intEnv\("TIKTOK_SCAN_PAGE_CONCURRENCY", 1, 1, 16\)/.test(configSrc21) &&
          /tiktokScanPageDelayMs: intEnv\("TIKTOK_SCAN_PAGE_DELAY_MS", 600, 0, 5000\)/.test(configSrc21) &&
          /tiktokScanRateLimitMs: intEnv\("TIKTOK_SCAN_RATE_LIMIT_MS", 60_000, 50, 600_000\)/.test(configSrc21),
        "Recherche TikTok : parcours parallèle partagé (recherche par nom et résolution des URLs), concurrence bornée configurable"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7y. Bibliothèque TikTok : pages lues en parallèle (même ordre)");
  {
    const DIR22 = path.join(FULL_DIR, "run22");
    fs.mkdirSync(DIR22, { recursive: true });
    const tiktokModuleUrl22 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    const probeDir22 = path.join(DIR22, "probe");
    fs.mkdirSync(probeDir22, { recursive: true });
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    try {
      const probe22 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl22)});\nconst mock = process.env.MOCK_BASE;\nconst post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());\nconst state = () => fetch(mock + "/__mock/state").then((r) => r.json());\nconst out = {};\n// 1) 600 images = 12 pages pleines : lecture parallèle, ordre des pages respecté.\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 600 }, (_, i) => ({ webUri: "p22_" + i, name: "p22-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 60 });\nlet t0 = Date.now();\nlet images = await tk.listLibrary();\nout.parMs = Date.now() - t0;\nout.parCount = images.length;\nout.parOrdered = images.every((image, i) => image.webUri === "p22_" + (599 - i));\nout.parFirst = images[0]?.webUri || null;\nout.parLast = images[images.length - 1]?.webUri || null;\nlet st = await state();\nout.parHits = st.hits.materialList;\nout.parMaxConcurrent = st.hits.materialListMaxConcurrent;\nout.parMaxPage = Math.max(...st.hits.materialListPages);\n// 2) Petite bibliothèque : 120 images = 3 pages, la dernière incomplète.\nawait post("/__mock/reset", {});\nawait post("/__mock/seed-images", { images: Array.from({ length: 120 }, (_, i) => ({ webUri: "s22_" + i, name: "s22-" + i })) });\nawait post("/__mock/config", { tiktokListDelayMs: 20 });\nimages = await tk.listLibrary();\nout.smallCount = images.length;\nout.smallOrdered = images.every((image, i) => image.webUri === "s22_" + (119 - i));\nst = await state();\nout.smallHits = st.hits.materialList;\nout.smallMaxConcurrent = st.hits.materialListMaxConcurrent;\nconsole.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir22,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            TIKTOK_SCAN_PAGE_CONCURRENCY: "8",
            MOCK_BASE,
          },
          timeoutMs: 30_000,
        }
      );
      const match22 = /PROBE_JSON=(\{.*\})/.exec(probe22.output || "");
      let out22 = null;
      try {
        out22 = match22 ? JSON.parse(match22[1]) : null;
      } catch {
        out22 = null;
      }
      check(
        probe22.status === 0 && out22 && out22.parCount === 600 && out22.parOrdered &&
          out22.parFirst === "p22_599" && out22.parLast === "p22_0" &&
          out22.parMaxConcurrent >= 4 && out22.parHits >= 12 && out22.parHits <= 20 &&
          out22.parMaxPage <= 20,
        "Bibliothèque TikTok : 12 pages lues en parallèle, contenu identique à une lecture séquentielle"
      );
      check(
        out22 && out22.parMs < 450 && out22.smallCount === 120 && out22.smallOrdered &&
          out22.smallMaxConcurrent >= 2 && out22.smallHits <= 20,
        `Bibliothèque TikTok : lecture parallèle plus rapide (${out22?.parMs} ms pour 12 pages à 60 ms) et fin de bibliothèque sur page incomplète`
      );
      const tiktokLib22 = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
      const runnerLib22 = fs.readFileSync(path.join(ROOT, "lib", "worker-runner.js"), "utf8");
      const pipelineLib22 = fs.readFileSync(path.join(ROOT, "lib", "pipeline.js"), "utf8");
      const serverLib22 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      check(
        /export async function listLibrary[\s\S]{0,700}scanLibraryPages\(\{/.test(tiktokLib22) &&
          /scheduleReport\(false\);/.test(runnerLib22) &&
          !/await sendContentToDropbox/.test(pipelineLib22) &&
          /void sendContentToDropbox\(job\.id, \{ automatic: true \}\)/.test(pipelineLib22) &&
          /function localSegmentSet/.test(serverLib22) &&
          /job\.status === "queued" \? queuePositions\(listJobs\(\)\)/.test(serverLib22),
        "Perf : bibliothèque lue en parallèle, progression worker regroupée, sauvegarde Dropbox non bloquante, segments locaux listés une fois et file calculée seulement pour les jobs en attente"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7y2. Résolution des URLs : filtre par date d'envoi et diagnostics clairs");
  {
    const DIR24 = path.join(FULL_DIR, "run24");
    const probeDir24 = path.join(DIR24, "probe");
    fs.rmSync(DIR24, { recursive: true, force: true });
    fs.mkdirSync(probeDir24, { recursive: true });
    const tiktokModuleUrl24 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    await mockCall("/__mock/reset", { method: "POST", json: {} });
    const oldDay24 = Date.parse("2026-12-22T12:00:00Z");
    const seed24 = [
      ...Array.from({ length: 10 }, (_, i) => ({
        webUri: `old24_${i}`,
        name: `old24-seg_${String(i).padStart(5, "0")}`,
        fileId: `2400${i}`,
        createdAt: oldDay24,
      })),
      ...Array.from({ length: 1200 }, (_, i) => ({
        webUri: `new24_${i}`,
        name: `new24-${i}`,
        fileId: `2500${i}`,
        createdAt: Date.now(),
      })),
    ];
    await mockCall("/__mock/seed-images", { method: "POST", json: { images: seed24 } });
    try {
      const probe24 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl24)});\nconst mock = process.env.MOCK_BASE;\nconst post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());\nconst conf = (c) => post("/__mock/config", c);\nconst state = () => fetch(mock + "/__mock/state").then((r) => r.json());\nconst waitState = async (pred, ms = 2000) => { const start = Date.now(); for (;;) { const s = tk.getUrlResolutionState(); if (pred(s) || Date.now() - start > ms) return s; await new Promise((r) => setTimeout(r, 20)); } };\nconst out = {};\n// 1) Ancien média : filtre par date, cible trouvée sans balayer 1200 images récentes.\nawait conf({ tiktokListDelayMs: 300, tiktokListIgnoreDates: false });\nlet t0 = Date.now();\nlet res = await tk.resolveImageUrlsBounded(["old24_0", "old24_1"], { waitMs: 5000, scope: { st: "2026-12-21", et: "2026-12-23" } });\nout.scopeMs = Date.now() - t0;\nout.scopeFound = res.urls.has("old24_0") && res.urls.has("old24_1") && res.missing.length === 0;\nout.scopeState = await waitState((s) => s.at > 0 && s.matched === 2 && s.scopeSt === "2026-12-21");\nlet st = await state();\nout.scopeHits = st.hits.materialList;\nout.scopeMaxPage = st.hits.materialListPages.length ? Math.max(...st.hits.materialListPages) : 0;\n// 2) Filtre de date ignoré par l'API : bascule sur le balayage général.\nawait conf({ tiktokListDelayMs: 0, tiktokListIgnoreDates: true });\nconst prevAt = tk.getUrlResolutionState().at;\nt0 = Date.now();\nres = await tk.resolveImageUrlsBounded(["new24_600"], { waitMs: 5000, scope: { st: "2026-12-21", et: "2026-12-23" } });\nout.ignoreMs = Date.now() - t0;\nout.ignoreFound = res.urls.has("new24_600") && res.missing.length === 0;\nout.ignoreState = await waitState((s) => s.at > prevAt && s.matched >= 1);\n// 3) Bibliothèque vide : arrêt immédiat et raison claire.\nawait post("/__mock/reset", {});\nawait conf({ tiktokListDelayMs: 0, tiktokListIgnoreDates: false });\nt0 = Date.now();\nres = await tk.resolveImageUrlsBounded(["absent-empty-24"], { waitMs: 3000 });\nout.emptyMs = Date.now() - t0;\nout.emptyMissing = res.missing.length;\nout.emptyState = tk.getUrlResolutionState();\n// 4) Pagination bloquée : toutes les pages renvoient les mêmes images.\nawait post("/__mock/seed-images", { images: Array.from({ length: 300 }, (_, i) => ({ webUri: "dup24_" + i, name: "dup24-" + i })) });\nawait conf({ tiktokListDuplicate: true });\nt0 = Date.now();\nres = await tk.resolveImageUrlsBounded(["absent-dup-24"], { waitMs: 3000 });\nout.dupMs = Date.now() - t0;\nout.dupMissing = res.missing.length;\nout.dupState = tk.getUrlResolutionState();\nawait conf({ tiktokListDuplicate: false });\n// 5) Réponse TikTok incomplète : 50 éléments sans base_info exploitable.\nawait conf({ tiktokListShapeBroken: true });\nt0 = Date.now();\nres = await tk.resolveImageUrlsBounded(["absent-shape-24"], { waitMs: 3000 });\nout.shapeMs = Date.now() - t0;\nout.shapeMissing = res.missing.length;\nout.shapeState = tk.getUrlResolutionState();\nawait conf({ tiktokListShapeBroken: false });\n// 6) Session TikTok refusée (401 / code 11001) : erreur réelle immédiate.\nawait conf({ tiktokSessionExpired: true });\nt0 = Date.now();\nres = await tk.resolveImageUrlsBounded(["absent-auth-24"], { waitMs: 3000 });\nout.authMs = Date.now() - t0;\nout.authMissing = res.missing.length;\nout.authState = tk.getUrlResolutionState();\nawait conf({ tiktokSessionExpired: false });\nconsole.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir24,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            TIKTOK_SCAN_TIMEOUT_MS: "800",
            MOCK_BASE,
          },
          timeoutMs: 30_000,
        }
      );
      const match24 = /PROBE_JSON=(\{.*\})/.exec(probe24.output || "");
      let out24 = null;
      try {
        out24 = match24 ? JSON.parse(match24[1]) : null;
      } catch {
        out24 = null;
      }
      check(
        probe24.status === 0 && out24 && out24.scopeFound === true &&
          out24.scopeHits <= 12 &&
          out24.scopeState?.scannedPages === 1 && out24.scopeState?.matched === 2 &&
          out24.scopeState?.scopeSt === "2026-12-21" && out24.scopeState?.scopeEt === "2026-12-23" &&
          out24.scopeState?.scopeIgnored === false && out24.scopeState?.timedOut === false,
        `Résolution des URLs : média ancien retrouvé par filtre de date (${out24?.scopeMs} ms, ${out24?.scopeHits} requêtes, ${out24?.scopeState?.scannedPages} page utile) sans parcourir les 1200 images récentes`
      );
      check(
        probe24.status === 0 && out24 && out24.ignoreFound === true &&
          out24.ignoreState?.scopeIgnored === true && out24.ignoreState?.timedOut === false,
        "Résolution des URLs : filtre de date ignoré par l'API -> bascule sur le balayage général et réponse trouvée"
      );
      check(
        probe24.status === 0 && out24 && out24.emptyMs < 1500 && out24.emptyMissing === 1 &&
          out24.emptyState?.emptyLibrary === true && out24.emptyState?.timedOut === false &&
          out24.emptyState?.missing === 1,
        `Bibliothèque TikTok vide : arrêt immédiat (${out24?.emptyMs} ms), sans attendre le délai de 15 s`
      );
      check(
        probe24.status === 0 && out24 && out24.dupMs < 1500 && out24.dupMissing === 1 &&
          out24.dupState?.duplicatePage === 2 && out24.dupState?.duplicateOfPage === 1 &&
          out24.dupState?.timedOut === false,
        `Pagination TikTok bloquée : arrêt dès la page 2 identique à la page 1 (${out24?.dupMs} ms)`
      );
      check(
        probe24.status === 0 && out24 && out24.shapeMs < 1500 && out24.shapeMissing === 1 &&
          /réponse TikTok incomplète/.test(out24.shapeState?.shapeIssue || "") &&
          out24.shapeState?.timedOut === false,
        `Réponse TikTok incomplète : 50 éléments sans image exploitable signalés immédiatement (${out24?.shapeMs} ms)`
      );
      check(
        probe24.status === 0 && out24 && out24.authMs < 1500 && out24.authMissing === 1 &&
          /Session TikTok expirée|HTTP 401/.test(out24.authState?.error || "") &&
          out24.authState?.timedOut === false,
        `Session TikTok refusée (401) : erreur réelle immédiate (${out24?.authMs} ms) au lieu d'un délai dépassé`
      );
      const serverSrc24 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      check(
        /function jobLibraryDateScope/.test(serverSrc24) &&
          /scope: jobLibraryDateScope\(job\)/.test(serverSrc24) &&
          /dateRange: jobLibraryDateScope\(job\)/.test(serverSrc24) &&
          /Bibliothèque TikTok vide : la page 1 ne contient aucune image/.test(serverSrc24) &&
          /Pagination TikTok bloquée : la page/.test(serverSrc24) &&
          /Aucune image avec web_uri exploitable/.test(serverSrc24) &&
          /filtre date ignoré par TikTok/.test(serverSrc24),
        "Diagnostic 422 : filtre par date d'envoi du média et messages explicites (bibliothèque vide, pagination bloquée, réponse incomplète, web_uri absent, 401)"
      );
      const logs24 = (probe24.output || "").replace(/PROBE_JSON=.*/g, "");
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(logs24) &&
          /\[tiktok\] résolution des URLs de segments : .*introuvable/.test(logs24) &&
          /bibliothèque vide/.test(logs24) &&
          /pagination identique/.test(logs24) &&
          /réponse TikTok incomplète/.test(logs24),
        "Journaux [tiktok] : raison exacte à chaque échec (bibliothèque vide, pagination identique, réponse incomplète)"
      );
    } finally {
      await mockConfig({
        tiktokListDelayMs: 0,
        tiktokListEmpty: false,
        tiktokListDuplicate: false,
        tiktokListShapeBroken: false,
        tiktokListIgnoreDates: false,
        tiktokSessionExpired: false,
      }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7y3. Battement de cœur des liens TikTok : rotation, plafond, non-prêts, passage unique, arrêt propre");
  {
    const DIR25 = path.join(FULL_DIR, "run25");
    const probeDir25 = path.join(DIR25, "probe");
    fs.rmSync(DIR25, { recursive: true, force: true });
    fs.mkdirSync(probeDir25, { recursive: true });
    const urlRefresh25 = await import("../../lib/url-refresh.js");

    const jobs25 = [
      {
        id: "aaaaaaaa-0000-4000-8000-000000000001",
        status: "done",
        segments: [
          { segment: "seg_00000.ts", webUri: "u-a1" },
          { segment: "seg_00001.ts", webUri: "u-a2" },
          { segment: "seg_00002.ts" },
        ],
      },
      { id: "bbbbbbbb-0000-4000-8000-000000000002", status: "converting", segments: [{ segment: "seg_00000.ts", webUri: "u-b" }] },
      { id: "cccccccc-0000-4000-8000-000000000003", status: "queued", segments: [{ segment: "seg_00000.ts", webUri: "u-c" }] },
      { id: "dddddddd-0000-4000-8000-000000000004", status: "uploading", segments: [{ segment: "seg_00000.ts", webUri: "u-d" }] },
      { id: "eeeeeeee-0000-4000-8000-000000000005", status: "error", segments: [{ segment: "seg_00000.ts", webUri: "u-e" }] },
      { id: "ffffffff-0000-4000-8000-000000000006", status: "recovered", segments: [{ segment: "seg_00000.ts", webUri: "u-f" }] },
      { id: "11111111-0000-4000-8000-000000000007", status: "done", segments: [{ segment: "seg_00000.ts", webUri: "u-trash" }] },
      { id: "22222222-0000-4000-8000-000000000008", status: "done", segments: [{ segment: "seg_00002.ts", webUri: "u-local" }] },
      { id: "33333333-0000-4000-8000-000000000009", status: "done", segments: [{ segment: "seg_00000.ts" }] },
      {
        id: "44444444-0000-4000-8000-000000000010",
        status: "done",
        segments: [
          { segment: "seg_00000.ts", webUri: "u-mix1" },
          { segment: "seg_00001.ts", webUri: "u-mix2" },
          { segment: "seg_00002.ts", webUri: "u-local" },
          { segment: "seg_00003.ts", webUri: "u-mix1" },
        ],
      },
    ];
    const snapshot25 = (uris) => {
      const map = new Map();
      for (const uri of uris) {
        if (uri === "u-a1") map.set(uri, { url: "https://cdn/a1", expiresAt: 5_000_000 });
        else if (uri === "u-a2") map.set(uri, { url: "https://cdn/a2", expiresAt: 3_000_000 });
        else if (uri === "u-mix2") map.set(uri, { url: "https://cdn/mix2", expiresAt: 4_000_000 });
        else if (uri === "u-trash") map.set(uri, { url: "https://cdn/trash", expiresAt: 1_000_000 });
      }
      return map;
    };
    const candidates25 = urlRefresh25.collectMediaUrlRefreshCandidates(jobs25, {
      snapshotUrls: snapshot25,
      isTrashed: (id) => id === "11111111-0000-4000-8000-000000000007",
      isLocalSegment: (_id, filename) => filename === "seg_00002.ts",
    });
    const byId25 = new Map(candidates25.map((candidate) => [candidate.id, candidate]));
    check(
      candidates25.length === 2 &&
        byId25.has("aaaaaaaa-0000-4000-8000-000000000001") &&
        byId25.get("aaaaaaaa-0000-4000-8000-000000000001").earliestExpiresAt === 3_000_000 &&
        byId25.get("aaaaaaaa-0000-4000-8000-000000000001").uris.length === 2 &&
        byId25.has("44444444-0000-4000-8000-000000000010") &&
        byId25.get("44444444-0000-4000-8000-000000000010").earliestExpiresAt === 0 &&
        byId25.get("44444444-0000-4000-8000-000000000010").uris.join(",") === "u-mix1,u-mix2" &&
        !byId25.has("11111111-0000-4000-8000-000000000007") &&
        !byId25.has("22222222-0000-4000-8000-000000000008") &&
        !byId25.has("33333333-0000-4000-8000-000000000009") &&
        !byId25.has("bbbbbbbb-0000-4000-8000-000000000002") &&
        !byId25.has("cccccccc-0000-4000-8000-000000000003") &&
        !byId25.has("dddddddd-0000-4000-8000-000000000004") &&
        !byId25.has("eeeeeeee-0000-4000-8000-000000000005") &&
        !byId25.has("ffffffff-0000-4000-8000-000000000006"),
      "Battement de cœur : seuls les médias prêts, non en corbeille, avec segments distants sont candidats (conversion, file, envoi, erreur, récupéré, corbeille et local ignorés)"
    );
    const sorted25 = urlRefresh25.selectRefreshCandidates(
      [
        { id: "c300", uris: ["u"], earliestExpiresAt: 300 },
        { id: "c100", uris: ["u"], earliestExpiresAt: 100 },
        { id: "c200", uris: ["u"], earliestExpiresAt: 200 },
      ],
      { batchSize: 2, lastAttemptAt: new Map() }
    );
    check(
      sorted25.map((candidate) => candidate.id).join(",") === "c100,c200",
      "Battement de cœur : choix des liens qui expirent le plus tôt (URL inconnue = priorité 0), plafonné au lot demandé"
    );

    const makeMany25 = () =>
      Array.from({ length: 15 }, (_, i) => ({
        id: `m${String(i).padStart(2, "0")}`,
        uris: [`u${i}`],
        earliestExpiresAt: (i + 1) * 1000,
      }));
    let clock25 = 1_000_000;
    const refreshed25 = [];
    const logs25 = [];
    const warns25 = [];
    const scheduler25 = urlRefresh25.createMediaUrlRefreshScheduler({
      intervalMs: 3_600_000,
      batchSize: 10,
      initialDelayMs: 3_600_000,
      getCandidates: async () => makeMany25(),
      refresh: async (candidate) => {
        refreshed25.push(candidate.id);
        if (candidate.id === "m03") return { ok: false, reason: "délai TikTok dépassé" };
        return { ok: true };
      },
      now: () => (clock25 += 1000),
      log: (line) => logs25.push(line),
      warn: (line) => warns25.push(line),
    });
    const firstPass25 = await scheduler25.runOnce("essai 1");
    const firstIds25 = [...refreshed25];
    const secondPass25 = await scheduler25.runOnce("essai 2");
    const secondIds25 = refreshed25.slice(firstIds25.length);
    check(
      firstPass25.processed === 10 && firstPass25.succeeded === 9 && firstPass25.failed === 1 &&
        firstPass25.failures[0]?.id === "m03" &&
        /délai TikTok dépassé/.test(firstPass25.failures[0]?.reason || "") &&
        firstIds25.length === 10 && new Set(firstIds25).size === 10 &&
        firstIds25.join(",") === "m00,m01,m02,m03,m04,m05,m06,m07,m08,m09" &&
        logs25.some((line) =>
          /\[urls\] rafraîchissement des liens \(essai 1\) : 10 média\(s\) traité\(s\), 9 réussi\(s\), 1 échec\(s\)/.test(line) &&
            /m03 \(délai TikTok dépassé\)/.test(line)
        ),
      "Battement de cœur : plafond de 10 médias par passage, bilan journalisé (10 traités, 9 réussis, 1 échec avec la raison)"
    );
    check(
      secondPass25.processed === 10 && secondPass25.succeeded === 9 && secondPass25.failed === 1 &&
        secondPass25.failures[0]?.id === "m03" &&
        secondIds25.length === 10 && new Set(secondIds25).size === 10 &&
        ["m10", "m11", "m12", "m13", "m14"].every((id) => secondIds25.includes(id)) &&
        secondIds25.includes("m00") && secondIds25.includes("m04") &&
        new Set(refreshed25).size === 15 &&
        logs25.some((line) => /rafraîchissement des liens \(essai 2\) : 10 média\(s\) traité\(s\), 9 réussi\(s\), 1 échec\(s\)/.test(line)),
      "Battement de cœur : rotation — le 2e passage prend les 5 médias jamais tentés puis les 5 les plus anciennement tentés, les 15 médias sont rafraîchis"
    );

    const emptyLogs25 = [];
    const emptyScheduler25 = urlRefresh25.createMediaUrlRefreshScheduler({
      intervalMs: 3_600_000,
      batchSize: 10,
      initialDelayMs: 3_600_000,
      getCandidates: async () => [],
      refresh: async () => ({ ok: true }),
      log: (line) => emptyLogs25.push(line),
    });
    const emptyResult25 = await emptyScheduler25.runOnce("vide");
    check(
      emptyResult25.processed === 0 &&
        /\[urls\] rafraîchissement des liens \(vide\) : aucun média prêt à rafraîchir/.test(emptyLogs25[0] || ""),
      "Battement de cœur : aucun média prêt -> un seul journal court, aucun appel TikTok"
    );

    const startedLong25 = [];
    let releaseLong25;
    const gateLong25 = new Promise((resolve) => {
      releaseLong25 = resolve;
    });
    let activeLong25 = 0;
    let maxActiveLong25 = 0;
    const warnsBusy25 = [];
    const schedulerBusy25 = urlRefresh25.createMediaUrlRefreshScheduler({
      intervalMs: 3_600_000,
      batchSize: 2,
      initialDelayMs: 3_600_000,
      getCandidates: async () => makeMany25().slice(0, 3),
      refresh: async (candidate) => {
        activeLong25 += 1;
        maxActiveLong25 = Math.max(maxActiveLong25, activeLong25);
        startedLong25.push(candidate.id);
        await gateLong25;
        activeLong25 -= 1;
        return { ok: true };
      },
      log: () => {},
      warn: (line) => warnsBusy25.push(line),
    });
    const longPass25 = schedulerBusy25.runOnce("long");
    await waitFor(() => startedLong25.length === 1, 1000, "premier média du passage long");
    const stacked25 = await schedulerBusy25.runOnce("pendant");
    releaseLong25();
    const longResult25 = await longPass25;
    check(
      stacked25.skipped === true && stacked25.reason === "en cours" &&
        longResult25.processed === 2 && longResult25.succeeded === 2 &&
        maxActiveLong25 === 1 && startedLong25.length === 2 &&
        warnsBusy25.some((line) => /passage ignoré \(un passage est déjà en cours\)/.test(line)),
      "Battement de cœur : passage empilé évité — un déclenchement pendant un passage est ignoré, un seul passage actif"
    );

    const startedStop25 = [];
    let releaseStop25;
    const gateStop25 = new Promise((resolve) => {
      releaseStop25 = resolve;
    });
    const schedulerStop25 = urlRefresh25.createMediaUrlRefreshScheduler({
      intervalMs: 3_600_000,
      batchSize: 3,
      initialDelayMs: 3_600_000,
      getCandidates: async () => makeMany25().slice(0, 3),
      refresh: async (candidate) => {
        startedStop25.push(candidate.id);
        await gateStop25;
        return { ok: true };
      },
      log: () => {},
      warn: () => {},
    });
    const stopPass25 = schedulerStop25.runOnce("lent");
    await waitFor(() => startedStop25.length === 1, 1000, "premier média avant arrêt");
    const stopDone25 = schedulerStop25.stop();
    releaseStop25();
    const stopResult25 = await stopPass25;
    await stopDone25;
    const afterStop25 = await schedulerStop25.runOnce("après");
    check(
      stopResult25.stopped === true && stopResult25.processed === 1 && stopResult25.succeeded === 1 &&
        startedStop25.length === 1 && afterStop25.skipped === true && afterStop25.reason === "arrêté" &&
        schedulerStop25.getState().stopped === true,
      "Battement de cœur : arrêt propre — le passage en cours s'arrête entre deux médias et aucun nouveau passage ne démarre"
    );

    const autoIds25 = [];
    const autoLogs25 = [];
    const schedulerAuto25 = urlRefresh25.createMediaUrlRefreshScheduler({
      intervalMs: 30,
      batchSize: 1,
      initialDelayMs: 20,
      getCandidates: async () => makeMany25().slice(0, 3),
      refresh: async (candidate) => {
        autoIds25.push(candidate.id);
        return { ok: true };
      },
      log: (line) => autoLogs25.push(line),
    });
    schedulerAuto25.start();
    const beforeFirstAuto25 = autoIds25.length;
    await waitFor(() => autoIds25.length >= 3, 2500, "3 passages planifiés");
    const stopAuto25 = schedulerAuto25.stop();
    await stopAuto25;
    const parkedAuto25 = autoIds25.length;
    await sleep(140);
    const stateAuto25 = schedulerAuto25.getState();
    check(
      beforeFirstAuto25 === 0 && autoIds25.slice(0, 3).join(",") === "m00,m01,m02" &&
        autoIds25.length === parkedAuto25 && stateAuto25.stopped === true &&
        stateAuto25.stats.passes >= 3 &&
        autoLogs25.filter((line) =>
          /\[urls\] rafraîchissement des liens \(planifiée\) : 1 média\(s\) traité\(s\), 1 réussi\(s\), 0 échec\(s\)/.test(line)
        ).length >= 3,
      "Battement de cœur : démarrage différé, passages périodiques avec rotation (1 média par passage) et arrêt du minuteur sans passage suivant"
    );

    const tiktokModuleUrl25 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    await mockCall("/__mock/reset", { method: "POST", json: {} });
    await mockCall("/__mock/seed-images", {
      method: "POST",
      json: {
        images: [
          { name: "ref25-seg_00000", webUri: "uri25_0", fileId: "250000" },
          { name: "ref25-seg_00001", webUri: "uri25_1", fileId: "250001" },
        ],
      },
    });
    try {
      const probe25 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl25)});\nconst mock = process.env.MOCK_BASE;\nconst post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());\nconst day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);\nconst scope = { st: day(-1), et: day(1) };\nconst out = {};\nconst first = await tk.resolveImageUrls(["uri25_0", "uri25_1"], { timeoutMs: 3000, scope });\nout.firstFound = first.size === 2 && Boolean(first.get("uri25_0")) && Boolean(first.get("uri25_1"));\nout.firstUrl = first.get("uri25_0");\nconst snap = tk.snapshotCachedUrls(["uri25_0", "uri25_1", "uri25_absent"]);\nconst entry0 = snap.get("uri25_0");\nout.snapCount = snap.size;\nout.snapExpiry = Number.isFinite(entry0?.expiresAt) && entry0.expiresAt > Date.now();\nout.snapNoAbsent = !snap.has("uri25_absent");\ntk.invalidateImageUrls(["uri25_0", "uri25_1"]);\nout.afterInvalidate = tk.snapshotCachedUrls(["uri25_0", "uri25_1"]).size;\ntk.restoreCachedUrls(snap);\nconst restored = tk.snapshotCachedUrls(["uri25_0", "uri25_1"]);\nout.restored = restored.size === 2 && restored.get("uri25_0").url === out.firstUrl;\ntk.invalidateImageUrls(["uri25_0", "uri25_1"]);\nconst second = await tk.resolveImageUrls(["uri25_0", "uri25_1"], { timeoutMs: 3000, scope });\nout.secondFound = second.size === 2 && Boolean(second.get("uri25_0"));\nout.secondUrl = second.get("uri25_0");\nconst afterSecond = tk.snapshotCachedUrls(["uri25_0", "uri25_1"]);\nout.cachedAgain = afterSecond.size === 2;\ntk.restoreCachedUrls(new Map([["uri25_0", { url: "https://old-kept.test/x", expiresAt: Date.now() + 60000 }]]));\nout.keptFresh = tk.snapshotCachedUrls(["uri25_0"]).get("uri25_0")?.url === out.secondUrl && out.secondUrl !== "https://old-kept.test/x";\nconsole.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir25,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            TIKTOK_SCAN_TIMEOUT_MS: "800",
            MOCK_BASE,
          },
          timeoutMs: 30_000,
        }
      );
      const match25 = /PROBE_JSON=(\{.*\})/.exec(probe25.output || "");
      let out25 = null;
      try {
        out25 = match25 ? JSON.parse(match25[1]) : null;
      } catch {
        out25 = null;
      }
      check(
        probe25.status === 0 && out25 && out25.firstFound === true && out25.snapCount === 2 &&
          out25.snapExpiry === true && out25.snapNoAbsent === true &&
          out25.afterInvalidate === 0 && out25.restored === true &&
          out25.secondFound === true && out25.cachedAgain === true && out25.keptFresh === true,
        "Battement de cœur : le cache d'URLs peut être snapshoté, invalidé puis rerésolu par resolveImageUrls (rafraîchissement réel), et les anciennes URLs sont restaurées sans écraser une URL fraîche"
      );
    } finally {
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }

    const serverSrc25 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
    const configSrc25 = fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8");
    const refreshSrc25 = fs.readFileSync(path.join(ROOT, "lib", "url-refresh.js"), "utf8");
    const tiktokSrc25 = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
    check(
      /collectMediaUrlRefreshCandidates/.test(serverSrc25) &&
        /createMediaUrlRefreshScheduler/.test(serverSrc25) &&
        /startMediaUrlRefresh\(\)/.test(serverSrc25) &&
        /snapshotCachedUrls/.test(serverSrc25) &&
        /invalidateImageUrls/.test(serverSrc25) &&
        /restoreCachedUrls/.test(serverSrc25) &&
        /await resolveImageUrls\(uris, \{/.test(serverSrc25) &&
        /scope: jobLibraryDateScope\(job\)/.test(serverSrc25) &&
        /status !== "done"/.test(refreshSrc25) &&
        /\[urls\] rafraîchissement des liens/.test(refreshSrc25) &&
        /export function snapshotCachedUrls/.test(tiktokSrc25) &&
        /export function invalidateImageUrls/.test(tiktokSrc25) &&
        /export function restoreCachedUrls/.test(tiktokSrc25) &&
        /TIKTOK_URL_REFRESH_INTERVAL_MINUTES",\s*30,/.test(configSrc25) &&
        /TIKTOK_URL_REFRESH_BATCH_SIZE",\s*10,/.test(configSrc25) &&
        /TIKTOK_URL_REFRESH_INITIAL_DELAY_SECONDS",\s*120,/.test(configSrc25),
      "Battement de cœur : planificateur démarré au boot, réutilise resolveImageUrls et jobLibraryDateScope (aucun téléchargement de segment), variables TIKTOK_URL_REFRESH_* (30 min, 10 médias, 120 s)"
    );
  }

  console.log("7y4. Journaux du Dashboard : tampon borné, contenu, secrets masqués, filtres et onglet admin");
  {
    const serverLog25 = await import("../../lib/server-log.js");
    const fixedAt = 1_700_000_000_000;
    const buffer25 = serverLog25.createLogBuffer({ maxLines: 5, now: () => fixedAt });
    for (let i = 1; i <= 7; i++) {
      buffer25.record(i % 3 === 0 ? "error" : i % 2 === 0 ? "warn" : "info", [`message ${i}`]);
    }
    const all25 = buffer25.query();
    const texts25 = all25.logs.map((entry) => entry.text);
    const seqs25 = all25.logs.map((entry) => entry.seq);
    check(
      all25.logs.length === 5 && all25.size === 5 && all25.maxLines === 5 &&
        all25.latestSeq === 7 && seqs25.join(",") === "7,6,5,4,3" &&
        texts25.join(",") === "message 7,message 6,message 5,message 4,message 3" &&
        all25.logs.every((entry) => entry.at === fixedAt && ["info", "warn", "error"].includes(entry.level)),
      "Journaux : tampon circulaire borné (5 lignes), numéro croissant, horodatage et niveau, les plus récents d'abord"
    );
    const after25 = buffer25.query({ after: 5 });
    const afterEmpty25 = buffer25.query({ after: 7 });
    check(
      after25.logs.length === 2 && after25.logs.every((entry) => entry.seq > 5) &&
        after25.logs[0].seq === 7 && afterEmpty25.logs.length === 0 && afterEmpty25.latestSeq === 7,
      "Journaux : curseur after=X ne renvoie que les lignes plus récentes que X (et rien après la dernière)"
    );
    const bufferFilters25 = serverLog25.createLogBuffer({ maxLines: 20, now: () => fixedAt });
    bufferFilters25.record("info", ["Recherche des URLs TikTok terminée"]);
    bufferFilters25.record("warn", ["[public player abc] Bibliothèque TikTok vide"]);
    bufferFilters25.record("error", ["Session TikTok expirée"]);
    bufferFilters25.record("info", ["[urls] rafraîchissement des liens (planifiée) : 10 média(s) traité(s)"]);
    const byLevel25 = bufferFilters25.query({ level: "warn" });
    const byError25 = bufferFilters25.query({ level: "error" });
    const byText25 = bufferFilters25.query({ q: "BIBLIOTHÈQUE tiktok" });
    const byBoth25 = bufferFilters25.query({ level: "info", q: "[urls]" });
    check(
      byLevel25.logs.length === 1 && byLevel25.logs[0].level === "warn" &&
        /Bibliothèque TikTok vide/.test(byLevel25.logs[0].text) &&
        byError25.logs.length === 1 && /Session TikTok expirée/.test(byError25.logs[0].text) &&
        byText25.logs.length === 1 && /Bibliothèque TikTok vide/.test(byText25.logs[0].text) &&
        byBoth25.logs.length === 1 && /\[urls\] rafraîchissement des liens/.test(byBoth25.logs[0].text),
      "Journaux : filtre par niveau (info/avertissement/erreur) et par texte (insensible à la casse), combinables"
    );

    const bufferSecrets25 = serverLog25.createLogBuffer({ maxLines: 20, now: () => fixedAt });
    const heartbeatLine25 =
      "[urls] rafraîchissement des liens (planifiée) : 10 média(s) traité(s), 9 réussi(s), 1 échec(s) — échec(s) : 4b83b8cc (délai TikTok dépassé).";
    bufferSecrets25.record("info", [heartbeatLine25]);
    bufferSecrets25.record("info", ["Cookie: sessionid=cookie-secret-25; csrftoken=csrf-secret-25"]);
    bufferSecrets25.record("warn", ["TIKTOK_COOKIE=csrftoken=env-csrf-25; sessionid=env-session-25"]);
    bufferSecrets25.record("info", ["URL https://tk.example/player.html?job=abc&t=play-token-secret-25&k=key-secret-25"]);
    bufferSecrets25.record("error", ["Authorization: Bearer bearer-secret-25"]);
    bufferSecrets25.record("warn", ["password: hunter2-secret-25"]);
    bufferSecrets25.record("info", ['{"password":"json-pass-25","token":"json-token-25"}']);
    bufferSecrets25.record("warn", ["req headers = { cookie: 'sessionid=obj-secret-25; csrftoken=obj-csrf-25', authorization: 'Bearer obj-bearer-25' }"]);
    bufferSecrets25.record("info", ["x".repeat(2500)]);
    const secretsText25 = bufferSecrets25.query().logs.map((entry) => entry.text).join("\n");
    const secretValues25 = [
      "cookie-secret-25",
      "csrf-secret-25",
      "env-csrf-25",
      "env-session-25",
      "play-token-secret-25",
      "key-secret-25",
      "bearer-secret-25",
      "hunter2-secret-25",
      "json-pass-25",
      "json-token-25",
      "obj-secret-25",
      "obj-csrf-25",
      "obj-bearer-25",
    ];
    const longLine25 = bufferSecrets25.query().logs.find((entry) => entry.text.startsWith("xxxx"));
    check(
      secretValues25.every((secret) => !secretsText25.includes(secret)) &&
        secretsText25.includes(heartbeatLine25) &&
        /\[masqué\]/.test(secretsText25) &&
        longLine25.text.length === 2001 && longLine25.text.endsWith("…"),
      "Journaux : cookies, jetons de lecture/clé, Bearer, mots de passe et en-têtes masqués ; ligne du battement de cœur intacte ; ligne géante tronquée"
    );
    check(
      serverLog25.sanitizeLogText("cookie : invalide") === "cookie : invalide" &&
        serverLog25.sanitizeLogText("Aucun jeton n'est journalisé") === "Aucun jeton n'est journalisé",
      "Journaux : les messages normaux (sans secret) ne sont pas altérés par le masquage"
    );

    const captured25 = [];
    const fakeConsole25 = {
      log: (...args) => captured25.push(["log", ...args]),
      info: (...args) => captured25.push(["info", ...args]),
      warn: (...args) => captured25.push(["warn", ...args]),
      error: (...args) => captured25.push(["error", ...args]),
    };
    const bufferConsole25 = serverLog25.createLogBuffer({ maxLines: 10, now: () => fixedAt });
    const uninstall25 = bufferConsole25.installConsole(fakeConsole25);
    fakeConsole25.log("bonjour %s", "monde");
    fakeConsole25.warn("attention", { code: 42 });
    fakeConsole25.error("oups");
    uninstall25();
    fakeConsole25.log("après désinstallation");
    const consoleLogs25 = bufferConsole25.query().logs;
    check(
      captured25.length === 4 && captured25[0][0] === "log" && captured25[0][1] === "bonjour %s" &&
        consoleLogs25.length === 3 &&
        consoleLogs25[0].level === "error" && consoleLogs25[0].text === "oups" &&
        consoleLogs25[1].level === "warn" && /attention/.test(consoleLogs25[1].text) && /code: 42/.test(consoleLogs25[1].text) &&
        consoleLogs25[2].level === "info" && consoleLogs25[2].text === "bonjour monde" &&
        !consoleLogs25.some((entry) => /après désinstallation/.test(entry.text)),
      "Journaux : console.log/info/warn/error interceptés sans modifier les appels d'origine (sortie d'origine conservée), désinstallation propre"
    );

    const indexLogsUi25 = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
    const appLogsUi25 = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
    const logsUi25 = fs.readFileSync(path.join(ROOT, "public", "js", "logs.js"), "utf8");
    const styleLogs25 = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
    const serverLogsSrc25 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
    check(
      /id="tab-logs"/.test(indexLogsUi25) && /id="panel-logs"/.test(indexLogsUi25) &&
        /data-tab="logs"/.test(indexLogsUi25) && /id="tab-logs"[\s\S]{0,200}hidden/.test(indexLogsUi25) &&
        /id="logsFilterText"/.test(indexLogsUi25) && /id="logsFilterLevel"/.test(indexLogsUi25) &&
        /id="logsRefresh"/.test(indexLogsUi25) && /id="logsCopyAll"/.test(indexLogsUi25) &&
        /id="logsList"/.test(indexLogsUi25) && /script src="\/js\/logs\.js"/.test(indexLogsUi25) &&
        /logs: document\.getElementById\("panel-logs"\)/.test(appLogsUi25) &&
        /TkLogs\?\.activate\(\)/.test(appLogsUi25) && /TkLogs\?\.deactivate\(\)/.test(appLogsUi25) &&
        /logsTab/.test(appLogsUi25) && /cfg\.user\?\.role === "admin"/.test(appLogsUi25) &&
        /AUTO_REFRESH_MS = 5000/.test(logsUi25) && /\/api\/logs\?/.test(logsUi25) &&
        /params\.set\("after"/.test(logsUi25) && /visibilitychange/.test(logsUi25) &&
        /clearInterval\(state\.autoTimer\)/.test(logsUi25) && /preserveScroll/.test(logsUi25) &&
        /scrollTop/.test(logsUi25) && /navigator\.clipboard/.test(logsUi25) &&
        /\.logs-list/.test(styleLogs25) && /\.log-line\.level-warn/.test(styleLogs25) &&
        /\.log-line\.level-error/.test(styleLogs25) && /@media \(max-width: 720px\)[\s\S]*\.logs-list/.test(styleLogs25) &&
        /installConsoleCapture\(\)/.test(serverLogsSrc25) && /app\.get\("\/api\/logs"/.test(serverLogsSrc25) &&
        /queryServerLogs/.test(serverLogsSrc25) &&
        /app\.get\("\/api\/logs"[\s\S]{0,500}isAdminUser\(req\.user\)/.test(serverLogsSrc25),
      "Onglet Journaux : onglet admin masqué par défaut, filtres texte/niveau, Actualiser/Copier, auto 5 s seulement onglet ouvert et page visible, défilement préservé, styles sombres et responsive"
    );
  }

  console.log("7y5. Recherche des URLs : reprise du scan page par page, plafond 1000 pages, fenêtre de dates élargie");
  {
    const scopeLib25b = await import("../../lib/library-scope.js");
    const scopeDay25b = (value) => Date.parse(`${value}T12:00:00Z`);
    const scopeImport25b = scopeLib25b.jobLibraryDateScope({
      finishedAt: scopeDay25b("2026-12-19"),
      createdAt: scopeDay25b("2026-12-19"),
      importedAt: scopeDay25b("2026-12-22"),
    });
    const scopeUpload25b = scopeLib25b.jobLibraryDateScope({
      createdAt: scopeDay25b("2026-12-21"),
      uploadStartedAt: scopeDay25b("2026-12-22"),
      finishedAt: scopeDay25b("2026-12-22"),
    });
    const scopeOldImport25b = scopeLib25b.jobLibraryDateScope({
      finishedAt: scopeDay25b("2026-12-19"),
      importedAt: scopeDay25b("2027-02-15"),
    });
    check(
      scopeImport25b?.st === "2026-12-18" && scopeImport25b?.et === "2026-12-23" &&
        scopeUpload25b?.st === "2026-12-20" && scopeUpload25b?.et === "2026-12-23",
      "Fenêtre de dates : prend en compte la date d'import proche des autres dates du job (envoi 19/12 + import 22/12 -> 18/12..23/12) et le début d'envoi"
    );
    check(
      scopeOldImport25b?.st === "2026-12-18" && scopeOldImport25b?.et === "2026-12-20" &&
        scopeLib25b.jobLibraryDateScope({}) === null &&
        scopeLib25b.jobLibraryDateScope(null) === null,
      "Fenêtre de dates : un import très ancien n'élargit pas la fenêtre à toute la bibliothèque, absence de dates -> aucune fenêtre"
    );

    const DIR25b = path.join(FULL_DIR, "run25b");
    const probeDir25b = path.join(DIR25b, "probe");
    fs.rmSync(DIR25b, { recursive: true, force: true });
    fs.mkdirSync(probeDir25b, { recursive: true });
    const tiktokModuleUrl25b = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    try {
      const resumeProbe25b = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `const tk = await import(${JSON.stringify(tiktokModuleUrl25b)});
const mock = process.env.MOCK_BASE;
const post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const state = () => fetch(mock + "/__mock/state").then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
await post("/__mock/reset", {});
const images = Array.from({ length: 1000 }, (_, i) => ({ webUri: "scan25b_" + i, name: "scan25b-" + i }));
images[10] = { webUri: "deep25b_target", name: "deep25b_target" };
images[990] = { webUri: "scan25b_named", name: "job-resume-25b-seg_00001" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 300 });
const first = await tk.resolveImageUrlsBounded(["missing25b_resume"], { waitMs: 1500, scanKey: "job-resume-25b" });
out.firstMissing = first.missing.length;
out.firstResolving = first.resolving;
const firstState = tk.getUrlResolutionState();
out.firstTimedOut = firstState.timedOut === true;
out.firstMatched = firstState.matched;
out.firstScanned = firstState.scannedPages;
const st1 = await state();
const firstPages = st1.hits.materialListPages.slice();
out.firstHasPage1 = firstPages.includes(1);
out.firstPages = firstPages.length;
const secondStart = Date.now();
const second = await tk.resolveImageUrlsBounded(["deep25b_target"], { waitMs: 2500, scanKey: "job-resume-25b" });
out.secondMs = Date.now() - secondStart;
out.secondFound = second.urls.has("deep25b_target") && Boolean(second.urls.get("deep25b_target")) && second.missing.length === 0 && second.resolving === false;
const st2 = await state();
const secondPages = st2.hits.materialListPages.slice(firstPages.length);
out.secondPages = secondPages.length;
out.secondMinPage = secondPages.length ? Math.min(...secondPages) : 0;
out.secondHasPage1 = secondPages.includes(1);
out.secondMaxPage = secondPages.length ? Math.max(...secondPages) : 0;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATA_DIR: probeDir25b,
            TIKTOK_ORG_ID: "org_test_integration",
            TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
            TIKTOK_SCAN_TIMEOUT_MS: "1000",
            TIKTOK_SCAN_PAGE_CONCURRENCY: "6",
            MOCK_BASE,
          },
          timeoutMs: 30_000,
        }
      );
      const match25b = /PROBE_JSON=(\{.*\})/.exec(resumeProbe25b.output || "");
      let out25b = null;
      try {
        out25b = match25b ? JSON.parse(match25b[1]) : null;
      } catch {
        out25b = null;
      }
      check(
        resumeProbe25b.status === 0 && out25b &&
          out25b.firstMissing === 1 && out25b.firstResolving === false &&
          out25b.firstTimedOut === true && out25b.firstMatched === 0 &&
          out25b.firstHasPage1 === true && out25b.firstScanned > 0 && out25b.firstScanned < 20 &&
          out25b.secondFound === true && out25b.secondPages > 0 &&
          out25b.secondHasPage1 === false && out25b.secondMinPage >= 10 && out25b.secondMaxPage >= 20,
        `Reprise du scan : le 1er essai lit le début puis s'arrête (${out25b?.firstScanned} page(s)), le 2e reprend à la page ${out25b?.secondMinPage} sans relire la page 1 et trouve la cible profonde (page 20) en ${out25b?.secondMs} ms`
      );
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(resumeProbe25b.output || "") &&
          /\[tiktok\] diagnostic scan URLs :/.test(resumeProbe25b.output || "") &&
          /général pages \d+\.\.\d+/.test(resumeProbe25b.output || "") &&
          /curseur suivant \d+/.test(resumeProbe25b.output || "") &&
          /dans fenêtre \d+, hors fenêtre \d+/.test(resumeProbe25b.output || "") &&
          /image\(s\) nommée\(s\) vue\(s\)/.test(resumeProbe25b.output || ""),
        "Diagnostic : journal avec plages de pages lues, curseur suivant, images dans/hors fenêtre et images nommées du média vues, sans rejet non géré"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }

    const tiktokSrc25b = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
    const serverSrc25b = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
    const scopeSrc25b = fs.readFileSync(path.join(ROOT, "lib", "library-scope.js"), "utf8");
    check(
      /const MAX_LOOKUP_PAGES = 1000/.test(tiktokSrc25b) &&
        /lastProcessedPage/.test(tiktokSrc25b) &&
        /scanCursors/.test(tiktokSrc25b) &&
        /urlScanKeys/.test(tiktokSrc25b) &&
        /saveScanCursor/.test(tiktokSrc25b) &&
        /cursorKey/.test(tiktokSrc25b) &&
        /exhaustedAt/.test(tiktokSrc25b) &&
        /nextPage/.test(tiktokSrc25b) &&
        /scanKey = null/.test(tiktokSrc25b) &&
        /scopeDone/.test(tiktokSrc25b) &&
        /importedAt/.test(scopeSrc25b) &&
        /uploadStartedAt/.test(scopeSrc25b) &&
        /finalizingStartedAt/.test(scopeSrc25b) &&
        /IMPORTED_AT_MAX_GAP_MS/.test(scopeSrc25b) &&
        /jobLibraryDateScope as computeJobLibraryDateScope/.test(serverSrc25b) &&
        /function jobLibraryDateScope\(job\)[\s\S]{0,120}computeJobLibraryDateScope\(job\)/.test(serverSrc25b) &&
        (serverSrc25b.match(/scanKey: job\.id/g) || []).length >= 6,
      "Recherche des URLs : plafond porté à 1000 pages (50 000 images), curseur de page repris par média (scanKey), fenêtre de dates du job élargie (envoi, fin, import proche)"
    );
  }

  console.log("7y6. TikTok 10009 : pagination lente (pause + séquentiel), backoff, un seul scan à la fois, message clair et diagnostic");
  {
    const DIR26 = path.join(FULL_DIR, "run26");
    fs.rmSync(DIR26, { recursive: true, force: true });
    const tiktokModuleUrl26 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    const env26 = (dataDir, extra = {}) => ({
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        TIKTOK_ORG_ID: "org_test_integration",
        TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
        TIKTOK_SCAN_TIMEOUT_MS: "3000",
        TIKTOK_SCAN_PAGE_DELAY_MS: "0",
        MOCK_BASE,
        ...extra,
      },
      timeoutMs: 30_000,
    });
    const probePrelude26 = `const tk = await import(${JSON.stringify(tiktokModuleUrl26)});
const mock = process.env.MOCK_BASE;
const post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const state = () => fetch(mock + "/__mock/state").then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};\n`;
    const json26 = (result) => {
      const m = /PROBE_JSON=(\{.*\})/.exec(result.output || "");
      try {
        return m ? JSON.parse(m[1]) : null;
      } catch {
        return null;
      }
    };
    try {
      // A) Pause entre pages et lecture séquentielle (concurrence par défaut 1)
      const dir26a = path.join(DIR26, "a");
      fs.mkdirSync(dir26a, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
      const pace26 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude26}await post("/__mock/reset", {});
const images = Array.from({ length: 300 }, (_, i) => ({ webUri: "pace26_" + i, name: "pace26_" + i }));
images[0] = { webUri: "pace26_target", name: "pace26_target" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 0 });
const t0 = Date.now();
const res = await tk.resolveImageUrlsBounded(["pace26_target"], { waitMs: 3500, scanKey: "pace26-job" });
out.ms = Date.now() - t0;
out.found = res.urls.has("pace26_target");
out.missing = res.missing.length;
await sleep(30);
out.scanned = tk.getUrlResolutionState().scannedPages;
out.blocked = tk.getScanRateLimitState().blocked;
const st = await state();
out.maxConcurrent = st.hits.materialListMaxConcurrent;
out.hits = st.hits.materialList;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env26(dir26a, { TIKTOK_SCAN_PAGE_DELAY_MS: "80", TIKTOK_SCAN_TIMEOUT_MS: "3500" })
      );
      const out26a = json26(pace26);
      check(
        pace26.status === 0 && out26a &&
          out26a.found === true && out26a.missing === 0 &&
          out26a.blocked === false &&
          out26a.scanned >= 6 && out26a.hits >= 6 && out26a.hits <= 8 &&
          out26a.maxConcurrent === 1 && out26a.ms >= 350,
        `Pause de pagination : 6 pages lues une seule à la fois (concurrence max ${out26a?.maxConcurrent}), pauses de 80 ms respectées (${out26a?.ms} ms au total) et cible trouvée page 6`
      );

      // B) Code 10009 : backoff, pas de nouvel appel pendant la pause, reprise, strikes doublés
      const dir26b = path.join(DIR26, "b");
      fs.mkdirSync(dir26b, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
      const rate26 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude26}await post("/__mock/reset", {});
const images = Array.from({ length: 100 }, (_, i) => ({ webUri: "rl26_" + i, name: "rl26_" + i }));
images[0] = { webUri: "rl26_target", name: "rl26_target" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 0, tiktokListRateLimit: true });
const t0 = Date.now();
const first = await tk.resolveImageUrlsBounded(["rl26_missing"], { waitMs: 2500, scanKey: "rl26-job" });
out.firstMs = Date.now() - t0;
out.firstMissing = first.missing.length;
const state1 = tk.getUrlResolutionState();
out.error1 = state1.error || "";
out.rateLimited1 = state1.rateLimited === true && state1.rateLimitedUntil > 0;
out.rate1 = tk.getScanRateLimitState();
let st = await state();
out.hits1 = st.hits.materialList;
const t2 = Date.now();
const second = await tk.resolveImageUrlsBounded(["rl26_other"], { waitMs: 1000, scanKey: "rl26-job" });
out.secondMs = Date.now() - t2;
out.secondMissing = second.missing.length;
st = await state();
out.hits2 = st.hits.materialList;
out.error2 = tk.getUrlResolutionState().error || "";
await post("/__mock/config", { tiktokListRateLimit: false });
await sleep(280);
const third = await tk.resolveImageUrlsBounded(["rl26_target"], { waitMs: 2500, scanKey: "rl26-job" });
out.thirdFound = third.urls.has("rl26_target") && third.missing.length === 0;
await sleep(40);
out.thirdRate = tk.getScanRateLimitState().blocked;
out.thirdError = tk.getUrlResolutionState().error || "";
await post("/__mock/config", { tiktokListRateLimit: true });
const fourth = await tk.resolveImageUrlsBounded(["rl26_missing2"], { waitMs: 2500, scanKey: "rl26-job2" });
out.fourthMissing = fourth.missing.length;
out.rate2 = tk.getScanRateLimitState();
out.error4 = tk.getUrlResolutionState().error || "";
st = await state();
out.hits4 = st.hits.materialList;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env26(dir26b, { TIKTOK_SCAN_RATE_LIMIT_MS: "200" })
      );
      const out26b = json26(rate26);
      const error1Text = String(out26b?.error1 || "");
      const error4Text = String(out26b?.error4 || "");
      check(
        rate26.status === 0 && out26b &&
          out26b.firstMissing === 1 && out26b.firstMs < 800 &&
          out26b.rateLimited1 === true && out26b.rate1?.blocked === true &&
          out26b.rate1?.strikes === 1 && out26b.error1 === error1Text &&
          /TikTok limite temporairement la lecture de la bibliothèque \(code 10009\)\. Nouvel essai dans \d+ s\./.test(error1Text),
        `Code 10009 : erreur claire et immédiate (${out26b?.firstMs} ms), pause enregistrée (strikes ${out26b?.rate1?.strikes}, ${out26b?.rate1?.retryAfterMs} ms)`
      );
      check(
        out26b && out26b.secondMissing === 1 && out26b.secondMs < 500 &&
          out26b.hits2 === out26b.hits1 &&
          /code 10009/.test(String(out26b.error2 || "")),
        `Code 10009 : aucun appel réseau pendant la pause (${out26b?.hits1} -> ${out26b?.hits2} requêtes, 2e essai en ${out26b?.secondMs} ms)`
      );
      check(
        out26b && out26b.thirdFound === true && out26b.thirdRate === false &&
          out26b.thirdError === "" && out26b.hits4 > out26b.hits2,
        "Code 10009 : après la pause, le scan repart normalement et retrouve la cible"
      );
      check(
        out26b && out26b.fourthMissing === 1 && out26b.rate2?.blocked === true &&
          out26b.rate2?.strikes === 2 && out26b.rate2?.retryAfterMs === 400 &&
          /code 10009/.test(error4Text),
        `Code 10009 : un 2e refus rapproché double la pause (strikes ${out26b?.rate2?.strikes}, ${out26b?.rate2?.retryAfterMs} ms)`
      );
      check(
        /\[tiktok\] limite de lecture TikTok \(code 10009\) : pause de \d+ s/.test(rate26.output || "") &&
          /\[tiktok\] diagnostic scan URLs :/.test(rate26.output || "") &&
          /page 1 non lue/.test(rate26.output || "") &&
          /curseur suivant \d+/.test(rate26.output || "") &&
          /hors fenêtre/.test(rate26.output || ""),
        "Code 10009 : journal clair (pause, diagnostic des pages non lues, curseur, images hors fenêtre)"
      );

      // C) Un seul scan à la fois : listLibrary et résolution d'URLs simultanés
      const dir26c = path.join(DIR26, "c");
      fs.mkdirSync(dir26c, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
      const lock26 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude26}await post("/__mock/reset", {});
const images = Array.from({ length: 600 }, (_, i) => ({ webUri: "lock26_" + i, name: "lock26_" + i }));
images[599] = { webUri: "lock26_target", name: "lock26_target" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 20 });
const p1 = tk.listLibrary();
await sleep(25);
const p2 = tk.resolveImageUrlsBounded(["lock26_target"], { waitMs: 4000, scanKey: "lock26-job" });
const [imgs, res] = await Promise.all([p1, p2]);
out.images = imgs.length;
out.found = res.urls.has("lock26_target") && res.missing.length === 0;
const st = await state();
out.maxConcurrent = st.hits.materialListMaxConcurrent;
out.hits = st.hits.materialList;
out.blocked = tk.getScanRateLimitState().blocked;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env26(dir26c, { TIKTOK_SCAN_TIMEOUT_MS: "4000" })
      );
      const out26c = json26(lock26);
      check(
        lock26.status === 0 && out26c &&
          out26c.images === 600 && out26c.found === true &&
          out26c.maxConcurrent === 1 && out26c.hits >= 13 && out26c.blocked === false,
        `Un seul scan à la fois : listLibrary et résolution d'URLs lancés ensemble restent séquentiels (concurrence max ${out26c?.maxConcurrent}, ${out26c?.hits} requêtes)`
      );

      const tiktokSrc26 = fs.readFileSync(path.join(ROOT, "lib/tiktok.js"), "utf8");
      const serverSrc26 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      const configSrc26 = fs.readFileSync(path.join(ROOT, "lib/config.js"), "utf8");
      check(
        /sleepAbortable/.test(tiktokSrc26) &&
          /acquireScanSlot/.test(tiktokSrc26) &&
          /releaseScanSlot/.test(tiktokSrc26) &&
          /registerRateLimit/.test(tiktokSrc26) &&
          /getScanRateLimitState/.test(tiktokSrc26) &&
          /blockedByRateLimitError/.test(tiktokSrc26) &&
          /diagnostic scan URLs/.test(tiktokSrc26) &&
          /hors fenêtre/.test(tiktokSrc26) &&
          /curseur suivant/.test(tiktokSrc26) &&
          /TIKTOK_SCAN_PAGE_DELAY_MS/.test(configSrc26) &&
          /TIKTOK_SCAN_RATE_LIMIT_MS/.test(configSrc26) &&
          (serverSrc26.match(/TikTok limite temporairement la lecture de la bibliothèque \(code 10009\)\. Nouvel essai dans/g) || []).length >= 2,
        "Code 10009 : source serveur et TikTok avec verrou de scan unique, backoff, pause de page, diagnostic et message 422 clair dans les deux chemins d'erreur"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
    }
  }

  console.log("7y7. Scan partagé : un seul balayage pour tous les médias, curseur conservé, attente sans échec, rafraîchissement ignoré sans échec");
  {
    const DIR27 = path.join(FULL_DIR, "run27");
    fs.rmSync(DIR27, { recursive: true, force: true });
    const tiktokModuleUrl27 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    const urlRefresh27 = await import("../../lib/url-refresh.js");
    const probePrelude27 = `const tk = await import(${JSON.stringify(tiktokModuleUrl27)});
const mock = process.env.MOCK_BASE;
const post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const state = () => fetch(mock + "/__mock/state").then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};\n`;
    const env27 = (dataDir, extra = {}) => ({
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        TIKTOK_ORG_ID: "org_test_integration",
        TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
        TIKTOK_SCAN_TIMEOUT_MS: "3000",
        TIKTOK_SCAN_PAGE_DELAY_MS: "0",
        MOCK_BASE,
        ...extra,
      },
      timeoutMs: 30_000,
    });
    const json27 = (result) => {
      const m = /PROBE_JSON=(\{.*\})/.exec(result.output || "");
      try {
        return m ? JSON.parse(m[1]) : null;
      } catch {
        return null;
      }
    };
    try {
      // A) Deux médias en attente servis par un seul et même balayage.
      const dir27a = path.join(DIR27, "a");
      fs.mkdirSync(dir27a, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const shared27 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude27}await post("/__mock/reset", {});
const images = Array.from({ length: 1500 }, (_, i) => ({ webUri: "shared27_" + i, name: "shared27-" + i }));
images[1320] = { webUri: "shared27_a", name: "mediaA-seg_00000" };
images[1270] = { webUri: "shared27_b", name: "mediaB-seg_00000" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 60 });
const batch = await tk.resolveImageUrlsBatchBounded([
  { id: "A", uris: ["shared27_a"], scanKey: "mediaA" },
  { id: "B", uris: ["shared27_b"], scanKey: "mediaB" },
], { waitMs: 4000, passive: false });
out.foundA = batch.get("A")?.urls.has("shared27_a") === true && batch.get("A")?.missing.length === 0;
out.foundB = batch.get("B")?.urls.has("shared27_b") === true && batch.get("B")?.missing.length === 0;
const st = await state();
out.pages = st.hits.materialListPages.join(",");
out.hits = st.hits.materialList;
out.maxConcurrent = st.hits.materialListMaxConcurrent;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env27(dir27a)
      );
      const out27a = json27(shared27);
      check(
        shared27.status === 0 && out27a &&
          out27a.foundA === true && out27a.foundB === true &&
          out27a.pages === "1,2,3,4,5" && out27a.hits === 5 && out27a.maxConcurrent === 1,
        `Scan partagé : deux médias en attente sont servis par un seul balayage des pages 1 à 5 (pages ${out27a?.pages}, ${out27a?.hits} requête(s), concurrence ${out27a?.maxConcurrent})`
      );

      // B) Le curseur général survit à la réussite d'un autre média et reprend sans page 1.
      const dir27b = path.join(DIR27, "b");
      fs.mkdirSync(dir27b, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const cursor27 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude27}await post("/__mock/reset", {});
const images = Array.from({ length: 800 }, (_, i) => ({ webUri: "cur27_" + i, name: "cur27-" + i }));
images[10] = { webUri: "slow27_target", name: "slow27_target" };
images[570] = { webUri: "fast27_target", name: "fast27_target" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 200 });
const first = await tk.resolveImageUrlsBounded(["slow27_missing"], { waitMs: 2000, scanKey: "mediaSlow" });
out.firstMissing = first.missing.length;
out.firstResolving = first.resolving;
const st1 = await state();
const firstPages = st1.hits.materialListPages.slice();
await post("/__mock/config", { tiktokListDelayMs: 0 });
const fast = await tk.resolveImageUrlsBounded(["fast27_target"], { waitMs: 1500, scanKey: "mediaFast" });
out.fastFound = fast.urls.has("fast27_target") && fast.missing.length === 0;
const st2 = await state();
const fastPages = st2.hits.materialListPages.slice(firstPages.length);
const slow = await tk.resolveImageUrlsBounded(["slow27_target"], { waitMs: 2000, scanKey: "mediaSlow" });
out.slowFound = slow.urls.has("slow27_target") && slow.missing.length === 0;
const st3 = await state();
const slowPages = st3.hits.materialListPages.slice(firstPages.length + fastPages.length);
out.firstHasPage1 = firstPages.includes(1);
out.fastHasPage1 = fastPages.includes(1);
out.fastMinPage = fastPages.length ? Math.min(...fastPages) : 0;
out.fastPages = fastPages.length;
out.slowHasPage1 = slowPages.includes(1);
out.slowMinPage = slowPages.length ? Math.min(...slowPages) : 0;
out.slowMaxPage = slowPages.length ? Math.max(...slowPages) : 0;
out.slowPages = slowPages.length;
out.maxConcurrent = st3.hits.materialListMaxConcurrent;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env27(dir27b, { TIKTOK_SCAN_TIMEOUT_MS: "600" })
      );
      const out27b = json27(cursor27);
      check(
        cursor27.status === 0 && out27b &&
          out27b.firstMissing === 1 && out27b.firstResolving === false &&
          out27b.firstHasPage1 === true && out27b.fastFound === true &&
          out27b.fastHasPage1 === false && out27b.fastMinPage >= 2 && out27b.fastPages >= 1 &&
          out27b.slowFound === true && out27b.slowHasPage1 === false &&
          out27b.slowMinPage > out27b.fastMinPage && out27b.slowMinPage >= 2 &&
          out27b.slowMaxPage >= 16 && out27b.maxConcurrent === 1,
        `Curseur général : après l'échec puis la réussite d'un autre média (pages ${out27b?.fastMinPage}..${out27b?.fastMinPage != null ? out27b.fastMinPage + (out27b.fastPages || 0) - 1 : "?"}), la recherche reprend page ${out27b?.slowMinPage}..${out27b?.slowMaxPage} sans relire la page 1 (${out27b?.slowPages} page(s), concurrence ${out27b?.maxConcurrent}, 1er=${out27b?.firstMissing}/${out27b?.firstResolving}, rapide=${out27b?.fastFound}, lent=${out27b?.slowFound})`
      );

      // C) Un média arrivé pendant un scan n'échoue pas et avance avec le curseur partagé.
      const dir27c = path.join(DIR27, "c");
      fs.mkdirSync(dir27c, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const waiting27 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude27}await post("/__mock/reset", {});
const images = Array.from({ length: 800 }, (_, i) => ({ webUri: "wait27_" + i, name: "wait27-" + i }));
images[460] = { webUri: "wait27_b_target", name: "waitB-seg_00000" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 120 });
const pA = tk.resolveImageUrlsBounded(["wait27_a_missing"], { waitMs: 2500, scanKey: "waitA" });
await sleep(60);
const pB = tk.resolveImageUrlsBounded(["wait27_b_target"], { waitMs: 3000, scanKey: "waitB" });
const [a, b] = await Promise.all([pA, pB]);
out.aMissing = a.missing.length;
out.aResolving = a.resolving;
out.bMissing = b.missing.length;
out.bFound = b.urls.has("wait27_b_target") && b.missing.length === 0;
out.bResolving = b.resolving;
out.rateLimited = tk.getScanRateLimitState().blocked;
const st = await state();
out.maxConcurrent = st.hits.materialListMaxConcurrent;
out.pageCount = st.hits.materialListPages.length;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env27(dir27c, { TIKTOK_SCAN_TIMEOUT_MS: "600" })
      );
      const out27c = json27(waiting27);
      const failureLogs27 = (waiting27.output || "").match(
        /\[tiktok\] résolution des URLs de segments :/g
      ) || [];
      check(
        waiting27.status === 0 && out27c &&
          out27c.aMissing === 1 && out27c.aResolving === false &&
          out27c.bFound === true && out27c.bMissing === 0 && out27c.bResolving === false &&
          out27c.rateLimited === false &&
          failureLogs27.length === 1,
        `Attente sans échec : le média arrivé pendant le scan n'est pas marqué « délai TikTok dépassé » (${failureLogs27.length} seul journal d'échec pour le premier média), il reprend au curseur partagé et trouve sa cible`
      );

      // D) Lot passif (rafraîchissement) : délai court, retrait sans échec ni cooldown.
      const dir27d = path.join(DIR27, "d");
      fs.mkdirSync(dir27d, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const passive27 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude27}await post("/__mock/reset", {});
const images = Array.from({ length: 800 }, (_, i) => ({ webUri: "pass27_" + i, name: "pass27-" + i }));
images[680] = { webUri: "passive27_target", name: "passive27_target" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 150 });
const passive = await tk.resolveImageUrlsBatchBounded([
  { id: "p", uris: ["passive27_target"], scanKey: "passive27-media" },
], { waitMs: 100, passive: true });
const pr = passive.get("p");
out.firstMissing = pr?.missing.length;
out.firstResolving = pr?.resolving;
out.busyAfter = tk.isUrlResolutionBusy();
const second = await tk.resolveImageUrlsBounded(["passive27_target"], { waitMs: 2500, scanKey: "passive27-media" });
out.secondFound = second.urls.has("passive27_target") && second.missing.length === 0;
out.secondMissing = second.missing.length;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env27(dir27d, { TIKTOK_SCAN_TIMEOUT_MS: "1200" })
      );
      const out27d = json27(passive27);
      check(
        passive27.status === 0 && out27d &&
          out27d.firstMissing === 1 && out27d.firstResolving === true &&
          out27d.secondFound === true && out27d.secondMissing === 0,
        "Rafraîchissement passif : un lot attend brièvement, retire ses attentes sans échec ni délai de reprise, et la même URL est résolue aussitôt après"
      );

      // E) Planificateur : lot avec médias ignorés = aucun échec, aucune boucle par média.
      const batchCalls27 = [];
      const schedulerBatch27 = urlRefresh27.createMediaUrlRefreshScheduler({
        intervalMs: 3_600_000,
        batchSize: 5,
        initialDelayMs: 3_600_000,
        getCandidates: async () =>
          Array.from({ length: 5 }, (_, i) => ({
            id: `b${i}`,
            uris: [`u${i}`],
            earliestExpiresAt: 0,
          })),
        refresh: async () => {
          throw new Error("refresh ne doit pas être appelé quand refreshBatch existe");
        },
        refreshBatch: async (candidates) => {
          batchCalls27.push(candidates.map((candidate) => candidate.id).join(","));
          return new Map([
            ["b0", { id: "b0", ok: true }],
            ["b1", { id: "b1", ok: true, skipped: true, reason: "scan TikTok déjà en cours" }],
            ["b2", { id: "b2", ok: true, skipped: true, reason: "scan TikTok déjà en cours" }],
            ["b3", { id: "b3", ok: false, reason: "erreur test" }],
            ["b4", { id: "b4", ok: true, skipped: true, reason: "scan TikTok déjà en cours" }],
          ]);
        },
        log: (line) => batchCalls27.push(`LOG:${line}`),
      });
      const resultBatch27 = await schedulerBatch27.runOnce("lot");
      check(
        resultBatch27.processed === 2 && resultBatch27.succeeded === 1 &&
          resultBatch27.failed === 1 && resultBatch27.ignored === 3 &&
          batchCalls27[0] === "b0,b1,b2,b3,b4" &&
          batchCalls27.some((line) =>
            /\[urls\] rafraîchissement des liens \(lot\) : 2 média\(s\) traité\(s\), 1 réussi\(s\), 1 échec\(s\), 3 ignoré\(s\) \(scan TikTok partagé en cours\)/.test(line)
          ),
        "Battement de cœur : un seul appel de lot pour les 5 médias, 3 ignorés sans échec pendant un scan partagé (aucun blocage par média)"
      );

      const serverSrc27 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      check(
        /refreshBatch: refreshMediaUrlsBatch/.test(serverSrc27) &&
          /function refreshMediaUrlsBatch/.test(serverSrc27) &&
          /isUrlResolutionBusy\(\)/.test(serverSrc27) &&
          /resolveImageUrlsBatchBounded/.test(serverSrc27) &&
          /passive: true/.test(serverSrc27) &&
          /MEDIA_URL_REFRESH_BATCH_WAIT_MS = 2500/.test(serverSrc27) &&
          /scan TikTok déjà en cours/.test(serverSrc27),
        "Rafraîchissement planifié : un seul lot passif avec délai propre (2,5 s), ignoré sans échec si un scan TikTok tourne ou pendant une limite 10009"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
    }
  }

  console.log("7y8. Scan catalogue continu, bouton Scan manuel, 422 progression");
  {
    const DIR28 = path.join(FULL_DIR, "run28");
    fs.rmSync(DIR28, { recursive: true, force: true });
    const tiktokModuleUrl28 = `file://${path.join(ROOT, "lib", "tiktok.js")}`;
    const probePrelude28 = `const tk = await import(${JSON.stringify(tiktokModuleUrl28)});
const mock = process.env.MOCK_BASE;
const post = (p, body) => fetch(mock + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());
const get = (p) => fetch(mock + p).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
const waitDone = async (limit = 20000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < limit) {
    const st = tk.getCatalogSweepState();
    if (!st.running && st.done) return st;
    await sleep(50);
  }
  return tk.getCatalogSweepState();
};
`;
    const env28 = (dataDir, extra = {}) => ({
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        TIKTOK_ORG_ID: "org_test_integration",
        TIKTOK_COOKIE: "csrftoken=x; sessionid=y",
        TIKTOK_SCAN_TIMEOUT_MS: "2000",
        TIKTOK_SCAN_PAGE_DELAY_MS: "0",
        TIKTOK_CATALOG_SWEEP_PAUSE_MS: "30",
        MOCK_BASE,
        ...extra,
      },
      timeoutMs: 40_000,
    });
    const json28 = (result) => {
      const m = /PROBE_JSON=(\{.*\})/.exec(result.output || "");
      try {
        return m ? JSON.parse(m[1]) : null;
      } catch {
        return null;
      }
    };
    const makeJob28 = (id, token, name, segments) => ({
      id,
      token,
      name,
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
      duration: 6,
      segDuration: 6,
      segments,
      segmentsTotal: segments.length,
      segmentsGenerated: segments.length,
      segmentsUploaded: segments.length,
    });
    let server28a = null;
    let server28b = null;
    try {
      // A) Module : le scan auto enchaîne les passages jusqu'à la dernière page,
      // compte les images nommées, mémorise les disparues et le scan manuel repart page 1.
      const dir28a = path.join(DIR28, "sweep");
      fs.mkdirSync(dir28a, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const sweepProbe28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}await post("/__mock/reset", {});
const id = "4b83b8cc-eed8-4d95-a67e-b9dcb82589c8";
const images = Array.from({ length: 600 }, (_, i) => ({ webUri: "sw28_" + i, name: "other28-" + i }));
const uris = [];
for (let i = 0; i < 8; i++) {
  const idx = 20 + i * 60;
  const uri = "sw28_target_" + i;
  images[idx] = { webUri: uri, name: id + "-seg_" + String(i).padStart(5, "0") };
  uris.push(uri);
}
for (let i = 8; i < 15; i++) uris.push("sw28_missing_" + i);
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 40, tiktokListRateLimit: false });
const provider = () => [{ id, label: "Kirikou", uris }];
const st0 = tk.startCatalogSweep({ reason: "auto", getTargets: provider });
out.started = st0.running === true && st0.remainingSegments === 15;
const fin = await waitDone();
out.done = fin.done === true && fin.running === false;
out.complete = fin.libraryComplete === true;
out.remaining = fin.remainingSegments;
out.resolved = fin.resolvedSegments;
out.named = fin.media && fin.media[0] ? fin.media[0].namedImages : null;
out.passes = fin.passes;
out.pagesRead = fin.pagesRead;
out.lastPage = fin.lastPage;
const st1 = await get("/__mock/state");
const pages1 = st1.hits.materialListPages.slice();
out.coversAll = Array.from({ length: 13 }, (_, i) => i + 1).every((p) => pages1.includes(p));
out.maxConcurrent = st1.hits.materialListMaxConcurrent;
const before = st1.hits.materialList;
const tMiss = Date.now();
const miss = await tk.resolveImageUrlsBounded(["sw28_missing_8"], { waitMs: 1000 });
const after = (await get("/__mock/state")).hits.materialList;
out.missMissing = miss.missing.length === 1 && miss.resolving === false;
out.missFast = Date.now() - tMiss < 500 && after === before;
const restart = tk.startCatalogSweep({ reason: "manual", restart: true, getTargets: provider });
out.restartRunning = restart.running === true && restart.passes === 0;
const fin2 = await waitDone();
const st2 = await get("/__mock/state");
const pages2 = st2.hits.materialListPages.slice(pages1.length);
out.restartDone = fin2.done === true && fin2.libraryComplete === true && fin2.remainingSegments === 7;
out.restartPage1 = pages2.includes(1);
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env28(dir28a)
      );
      const out28a = json28(sweepProbe28);
      const logs28a = sweepProbe28.output || "";
      check(
        sweepProbe28.status === 0 && out28a &&
          out28a.started === true && out28a.done === true && out28a.complete === true &&
          out28a.remaining === 7 && out28a.resolved === 8 && out28a.named === 8 &&
          out28a.passes >= 2 && out28a.pagesRead >= 13 && out28a.lastPage >= 13 &&
          out28a.coversAll === true && out28a.maxConcurrent === 1 &&
          out28a.missMissing === true && out28a.missFast === true &&
          out28a.restartRunning === true && out28a.restartDone === true && out28a.restartPage1 === true,
        `Scan catalogue continu : passages enchaînés jusqu'à la dernière page (${out28a?.passes} passages, ${out28a?.pagesRead} pages, dernière page ${out28a?.lastPage}), 8/15 segments résolus, 8 images nommées, 7 introuvables mémorisés, relance manuelle depuis la page 1`
      );
      check(
        /\[tiktok\] scan catalogue \(auto\) passage 1 : pages 1\.\.6 \(6 lue\(s\)\)/.test(logs28a) &&
          /\[tiktok\] scan catalogue \(auto\) passage 2 : pages 7\.\.12 \(6 lue\(s\)\)/.test(logs28a) &&
          /8 image\(s\) nommée\(s\) vue\(s\)/.test(logs28a) &&
          /couverture complète/.test(logs28a) &&
          /7 introuvable\(s\)/.test(logs28a) &&
          /disparues ou supprimées/.test(logs28a) &&
          /\[tiktok\] scan manuel du catalogue démarré/.test(logs28a) &&
          /\[tiktok\] scan catalogue \(manual\) passage 1 : pages 1\.\.6 \(6 lue\(s\)\)/.test(logs28a),
        "Scan catalogue : passages plafonnés à 6 pages (1..6 puis 7..12), journal à chaque passage, images nommées par média, couverture complète avec images disparues, journal du scan manuel"
      );

      // A2) Curseur général persistant sur disque : un redémarrage reprend à la
      // page 7 (pas page 1), et « Repartir de zéro » (restart:true) relit page 1.
      const dir28p = path.join(DIR28, "persist");
      fs.mkdirSync(dir28p, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 5, tiktokListRateLimit: false }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: { images: Array.from({ length: 600 }, (_, i) => ({ webUri: "pers28_" + i, name: "pers28-" + i })) },
      });
      const persist1 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}const st0 = tk.startCatalogSweep({ reason: "manual", getTargets: () => [{ id: "pers28-job", uris: ["pers28_missing"] }] });
const t0 = Date.now();
while (Date.now() - t0 < 5000) {
  const st = tk.getCatalogSweepState();
  if (st.passes >= 1 && st.cursor >= 7) break;
  await sleep(10);
}
const st = tk.getCatalogSweepState();
out.started = st0.running === true;
out.passes = st.passes;
out.cursor = st.cursor;
console.log("PROBE_JSON=" + JSON.stringify(out));
process.exit(0);`,
        ],
        env28(dir28p, { TIKTOK_CATALOG_SWEEP_PAUSE_MS: "5000" })
      );
      const out28p1 = json28(persist1);
      const cursorFile28p = path.join(dir28p, "data", "scan-cursors.json");
      const persist2 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}await post("/__mock/reset", {});
await post("/__mock/seed-images", { images: Array.from({ length: 600 }, (_, i) => ({ webUri: "pers28_" + i, name: "pers28-" + i })) });
await post("/__mock/config", { tiktokListDelayMs: 0 });
const provider = () => [{ id: "pers28-job", uris: ["pers28_missing"] }];
out.loadedCursor = tk.getCatalogSweepState().cursor;
const started = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.startedAtCursor = started.cursor;
const fin = await waitDone(10000);
const st1 = await get("/__mock/state");
const pages1 = st1.hits.materialListPages.slice();
out.resumedDone = fin.libraryComplete === true && fin.remainingSegments === 1;
out.resumePages = pages1;
out.resumeFirst = pages1[0] || 0;
out.resumeHasPage1 = pages1.includes(1);
const beforeReset = (await get("/__mock/state")).hits.materialList;
const restart = tk.startCatalogSweep({ reason: "manual", restart: true, getTargets: provider });
out.restartRunning = restart.running === true && restart.passes === 0;
const fin2 = await waitDone(10000);
const st2 = await get("/__mock/state");
const pages2 = st2.hits.materialListPages.slice(beforeReset);
out.restartDone = fin2.libraryComplete === true;
out.restartFirst = pages2[0] || 0;
out.restartHasPage1 = pages2.includes(1);
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env28(dir28p, { TIKTOK_CATALOG_SWEEP_PAUSE_MS: "20" })
      );
      const out28p2 = json28(persist2);
      const logs28p = (persist2.output || "") + "\n" + (persist1.output || "");
      check(
        persist1.status === 0 && persist2.status === 0 && out28p1 && out28p2 &&
          out28p1.started === true && out28p1.passes >= 1 && out28p1.cursor === 7 &&
          fs.existsSync(cursorFile28p) &&
          out28p2.loadedCursor === 7 && out28p2.startedAtCursor === 7 &&
          out28p2.resumedDone === true && out28p2.resumeFirst === 7 &&
          out28p2.resumeHasPage1 === false &&
          out28p2.restartRunning === true && out28p2.restartDone === true &&
          out28p2.restartFirst === 1 && out28p2.restartHasPage1 === true,
        `Curseur général persistant : sauvegardé sur disque (page ${out28p1?.cursor}), un redémarrage reprend page ${out28p2?.resumeFirst} sans relire page 1 (${out28p2?.resumePages?.length} page(s)), restart:true repart page ${out28p2?.restartFirst}`
      );
      check(
        /scan manuel du catalogue démarré \(reprise au curseur page 7/.test(logs28p) &&
          /\[tiktok\] scan catalogue \(manual\) passage 1 : pages 7\.\.12 \(6 lue\(s\)\)/.test(logs28p) &&
          /scan manuel du catalogue démarré \(depuis la page 1/.test(logs28p) &&
          /\[tiktok\] scan catalogue \(manual\) passage 1 : pages 1\.\.6 \(6 lue\(s\)\)/.test(logs28p),
        "Curseur persistant : journal clair de reprise au curseur page 7 puis de relance depuis la page 1"
      );

      // B) Module : le backoff 10009 est respecté et le scan reprend seul ensuite.
      const dir28b = path.join(DIR28, "rate");
      fs.mkdirSync(dir28b, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const rateProbe28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}await post("/__mock/reset", {});
const images = Array.from({ length: 300 }, (_, i) => ({ webUri: "rate28_" + i, name: "rate28-" + i }));
images[260] = { webUri: "rate28_target", name: "rate28-sweep-seg_00000" };
await post("/__mock/seed-images", { images });
await post("/__mock/config", { tiktokListDelayMs: 20, tiktokListRateLimit: true });
const st0 = tk.startCatalogSweep({ reason: "auto", getTargets: () => [{ id: "rate28-sweep", uris: ["rate28_missing"] }] });
out.started = st0.running === true;
let pausedSeen = false;
const tSeen = Date.now();
while (Date.now() - tSeen < 1500) {
  const mid = tk.getCatalogSweepState();
  if (mid.paused === true || tk.getScanRateLimitState().blocked === true) {
    pausedSeen = true;
    break;
  }
  await sleep(20);
}
out.stillRunning = tk.getCatalogSweepState().running === true;
out.pausedSeen = pausedSeen;
await post("/__mock/config", { tiktokListDelayMs: 0, tiktokListRateLimit: false });
const fin = await waitDone(20000);
out.done = fin.done === true && fin.libraryComplete === true && fin.remainingSegments === 1;
out.passes = fin.passes;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env28(dir28b, { TIKTOK_SCAN_RATE_LIMIT_MS: "180" })
      );
      const out28b = json28(rateProbe28);
      const logs28b = rateProbe28.output || "";
      check(
        rateProbe28.status === 0 && out28b &&
          out28b.started === true && out28b.stillRunning === true &&
          out28b.pausedSeen === true &&
          out28b.done === true && out28b.passes >= 2 &&
          /limite de lecture TikTok \(code 10009\) : pause de \d+ s/.test(logs28b) &&
          /scan catalogue : (limite TikTok 10009, pause de \d+ s|pause de \d+ s \(limite TikTok 10009\))/.test(logs28b) &&
          /scan catalogue \(auto\) terminé : couverture complète/.test(logs28b),
        "Scan catalogue et code 10009 : pause respectée, reprise automatique après le délai puis couverture complète"
      );

      // B2) 10009 en cours de balayage : après la pause, reprise au curseur
      // (page 7) et poursuite par passages de 6 pages, sans relire la page 1.
      const dir28c = path.join(DIR28, "rate-cursor");
      fs.mkdirSync(dir28c, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      const rateCursor28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}await post("/__mock/reset", {});
await post("/__mock/seed-images", { images: Array.from({ length: 900 }, (_, i) => ({ webUri: "rc28_" + i, name: "rc28-" + i })) });
await post("/__mock/config", { tiktokListDelayMs: 0, tiktokListRateLimit: false });
const st0 = tk.startCatalogSweep({ reason: "auto", getTargets: () => [{ id: "rc28-job", uris: ["rc28_missing"] }] });
out.started = st0.running === true;
let t0 = Date.now();
while (Date.now() - t0 < 3000) {
  const st = tk.getCatalogSweepState();
  if (st.passes >= 1 && st.cursor >= 7) break;
  await sleep(5);
}
await post("/__mock/config", { tiktokListRateLimit: true });
let pausedSeen = false;
t0 = Date.now();
while (Date.now() - t0 < 2000) {
  const st = tk.getCatalogSweepState();
  if (st.paused === true || tk.getScanRateLimitState().blocked === true) { pausedSeen = true; break; }
  await sleep(10);
}
out.pausedSeen = pausedSeen;
await post("/__mock/config", { tiktokListRateLimit: false });
const fin = await waitDone(15000);
const st1 = await get("/__mock/state");
const pages = st1.hits.materialListPages.slice();
out.pages = pages;
out.page1Count = pages.filter((p) => p === 1).length;
out.page7AfterPause = pages.lastIndexOf(7) > pages.indexOf(6);
out.done = fin.done === true && fin.libraryComplete === true && fin.remainingSegments === 1;
out.passes = fin.passes;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env28(dir28c, {
          TIKTOK_SCAN_RATE_LIMIT_MS: "180",
          TIKTOK_CATALOG_SWEEP_PAUSE_MS: "300",
        })
      );
      const out28c = json28(rateCursor28);
      const logs28c = rateCursor28.output || "";
      check(
        rateCursor28.status === 0 && out28c &&
          out28c.started === true && out28c.pausedSeen === true &&
          out28c.done === true && out28c.page1Count === 1 &&
          out28c.page7AfterPause === true &&
          /\[tiktok\] scan catalogue \(auto\) passage 1 : pages 1\.\.6 \(6 lue\(s\)\)/.test(logs28c) &&
          /limite TikTok 10009, pause de \d+ s avant reprise automatique/.test(logs28c) &&
          /\[tiktok\] scan catalogue \(auto\) passage \d+ : pages 7\.\.12 \(6 lue\(s\)\)/.test(logs28c) &&
          /\[tiktok\] scan catalogue \(auto\) passage \d+ : pages 13\.\.18 \(6 lue\(s\)\)/.test(logs28c),
        "10009 en cours de balayage : après la pause, reprise au curseur page 7 (page 1 lue une seule fois) puis passages de 6 pages 7..12 et 13..18"
      );

      // B3) Fin de bibliothèque : 10009 sur la première page d'un passage alors
      // que le curseur a déjà avancé (pages 1..6 lues, page 7 refusée comme la
      // page 201 réelle). Après 3 essais sans progresser, le scan conclut
      // « fin de bibliothèque atteinte » et s'arrête proprement ; un nouveau
      // Scan manuel reste « terminé, couverture complète » sans nouvelle requête.
      const dir28e = path.join(DIR28, "end");
      fs.mkdirSync(dir28e, { recursive: true });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false, tiktokListRateLimitFromPage: 0 }).catch(() => {});
      const endProbe28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}await post("/__mock/reset", {});
await post("/__mock/seed-images", { images: Array.from({ length: 300 }, (_, i) => ({ webUri: "end28_" + i, name: "end28-" + i })) });
await post("/__mock/config", { tiktokListDelayMs: 0, tiktokListRateLimit: false, tiktokListRateLimitFromPage: 0 });
const provider = () => [{ id: "4b83b8cc-eed8-4d95-a67e-b9dcb82589c8", label: "Kirikou", uris: ["end28_missing_a", "end28_missing_b"] }];
const st0 = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.started = st0.running === true;
let t0 = Date.now();
while (Date.now() - t0 < 3000) {
  const st = tk.getCatalogSweepState();
  if (st.passes >= 1 && st.cursor >= 7) break;
  await sleep(5);
}
out.afterFirstPass = tk.getCatalogSweepState().cursor;
out.afterFirstPages = tk.getCatalogSweepState().pagesRead;
await post("/__mock/config", { tiktokListRateLimit: true, tiktokListRateLimitFromPage: 7 });
const fin = await waitDone(8000);
out.done = fin.done === true && fin.running === false;
out.complete = fin.libraryComplete === true;
out.refusedPage = fin.endRefusedPage;
out.remaining = fin.remainingSegments;
out.passes = fin.passes;
out.pagesRead = fin.pagesRead;
out.pausedAfter = fin.paused === false;
const st1 = await get("/__mock/state");
const pages = st1.hits.materialListPages.slice();
out.page7Count = pages.filter((p) => p === 7).length;
out.maxPage = Math.max(...pages);
const before = st1.hits.materialList;
const again = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.againDone = again.done === true && again.running === false && again.libraryComplete === true;
out.againCursor = again.cursor;
out.againNoHit = (await get("/__mock/state")).hits.materialList === before;
console.log("PROBE_JSON=" + JSON.stringify(out));
process.exit(0);`,
        ],
        env28(dir28e, {
          TIKTOK_SCAN_RATE_LIMIT_MS: "100",
          TIKTOK_CATALOG_SWEEP_PAUSE_MS: "400",
          TIKTOK_CATALOG_SWEEP_STALL_LIMIT: "3",
        })
      );
      const out28e = json28(endProbe28);
      const logs28e = endProbe28.output || "";
      check(
        endProbe28.status === 0 && out28e &&
          out28e.started === true && out28e.afterFirstPass === 7 && out28e.afterFirstPages === 6 &&
          out28e.done === true && out28e.complete === true && out28e.refusedPage === 7 &&
          out28e.remaining === 2 && out28e.passes === 4 && out28e.pagesRead === 6 &&
          out28e.pausedAfter === true && out28e.page7Count === 3 && out28e.maxPage === 7 &&
          out28e.againDone === true && out28e.againCursor === 7 && out28e.againNoHit === true,
        `Fin de bibliothèque sur 10009 répété : page 7 refusée 3 fois puis scan terminé (couverture complète, aucune pause résiduelle, 2 segments introuvables), nouveau Scan manuel sans nouvelle requête`
      );
      check(
        /page 7 refusée par TikTok \(code 10009\) : fin de bibliothèque atteinte/.test(logs28e) &&
          /4b83b8cc : 0 image\(s\) nommée\(s\) vue\(s\) sur les 6 page\(s\) lues/.test(logs28e) &&
          /ces images ne sont plus dans la bibliothèque TikTok/.test(logs28e) &&
          /page 7 refusée, essai 1\/3/.test(logs28e) &&
          /page 7 refusée, essai 2\/3/.test(logs28e) &&
          !/essai 3\/3/.test(logs28e) &&
          /scan manuel du catalogue : couverture déjà complète/.test(logs28e),
        "Fin de bibliothèque : journal clair (page 7 refusée, fin de bibliothèque atteinte, images nommées sur les 6 pages lues, disparues de TikTok), 2 pauses puis arrêt, Scan manuel ensuite « couverture déjà complète »"
      );
      // Après un redémarrage, le curseur épuisé relu du disque suffit : le Scan
      // manuel reste « terminé — couverture complète » sans redemander la page
      // refusée ni relancer de pauses 10009.
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      const endAfterRestart28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}const provider = () => [{ id: "4b83b8cc-eed8-4d95-a67e-b9dcb82589c8", uris: ["end28_missing_a", "end28_missing_b"] }];
out.loadedCursor = tk.getCatalogSweepState().cursor;
const started = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.running = started.running === true;
out.done = started.done === true && started.libraryComplete === true;
out.refused = started.endRefusedPage;
out.cursor = started.cursor;
await sleep(150);
const st = await get("/__mock/state");
out.hits = st.hits.materialList;
console.log("PROBE_JSON=" + JSON.stringify(out));`,
        ],
        env28(dir28e, { TIKTOK_SCAN_RATE_LIMIT_MS: "100" })
      );
      const out28er = json28(endAfterRestart28);
      check(
        endAfterRestart28.status === 0 && out28er &&
          out28er.loadedCursor === 7 && out28er.running === false &&
          out28er.done === true && out28er.refused === 7 && out28er.cursor === 7 &&
          out28er.hits === 0,
        `Après redémarrage : curseur épuisé relu du disque (page ${out28er?.loadedCursor}), Scan manuel « terminé — couverture complète » sans aucune requête TikTok (${out28er?.hits} appel(s))`
      );

      // B4) Retour réel après déploiement : serveur redémarré avec le curseur
      // persistant à la page 201 et scan manuel neuf (pagesRead = 0). Un 10009
      // dès la page 201 doit compter comme page refusée même sans page lue dans
      // cette session : 3 passages, puis fin de couverture.
      const dir28f = path.join(DIR28, "end-fresh");
      fs.mkdirSync(path.join(dir28f, "data"), { recursive: true });
      const cursorFile28f = path.join(dir28f, "data", "scan-cursors.json");
      fs.writeFileSync(
        cursorFile28f,
        JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          cursors: {
            __library_sweep__: { nextPage: 201, exhaustedAt: 0, updatedAt: Date.now() },
          },
        }),
        { mode: 0o600 }
      );
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: Array.from({ length: 10000 }, (_, i) => ({
            webUri: "fresh28_" + i,
            name: "fresh28-" + i,
          })),
        },
      });
      await mockConfig({
        tiktokListDelayMs: 0,
        tiktokListRateLimit: true,
        tiktokListRateLimitFromPage: 201,
      });
      const freshEnd28 = await runCommand(
        process.execPath,
        [
          "--import",
          path.join(ROOT, "tests/full/hook.mjs"),
          "--input-type=module",
          "-e",
          `${probePrelude28}const provider = () => [{ id: "4b83b8cc-eed8-4d95-a67e-b9dcb82589c8", label: "Kirikou", uris: ["fresh28_missing_a", "fresh28_missing_b"] }];
out.loadedCursor = tk.getCatalogSweepState().cursor;
out.initialPages = tk.getCatalogSweepState().pagesRead;
const st0 = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.started = st0.running === true && st0.pagesRead === 0;
const fin = await waitDone(8000);
out.done = fin.done === true && fin.running === false;
out.complete = fin.libraryComplete === true;
out.refusedPage = fin.endRefusedPage;
out.remaining = fin.remainingSegments;
out.passes = fin.passes;
out.pagesRead = fin.pagesRead;
out.pausedAfter = fin.paused === false;
const st1 = await get("/__mock/state");
const pages = st1.hits.materialListPages.slice();
out.firstPage = pages[0] || 0;
out.page201Count = pages.filter((p) => p === 201).length;
out.maxPage = Math.max(...pages);
const before = st1.hits.materialList;
const again = tk.startCatalogSweep({ reason: "manual", getTargets: provider });
out.againDone = again.done === true && again.running === false && again.libraryComplete === true;
out.againRefused = again.endRefusedPage;
out.againNoHit = (await get("/__mock/state")).hits.materialList === before;
console.log("PROBE_JSON=" + JSON.stringify(out));
process.exit(0);`,
        ],
        env28(dir28f, {
          TIKTOK_SCAN_RATE_LIMIT_MS: "100",
          TIKTOK_CATALOG_SWEEP_PAUSE_MS: "150",
          TIKTOK_CATALOG_SWEEP_STALL_LIMIT: "3",
        })
      );
      const out28f = json28(freshEnd28);
      const logs28f = freshEnd28.output || "";
      let disk28f = {};
      try {
        disk28f =
          JSON.parse(fs.readFileSync(cursorFile28f, "utf8")).cursors?.__library_sweep__ || {};
      } catch {
        disk28f = {};
      }
      check(
        freshEnd28.status === 0 && out28f &&
          out28f.loadedCursor === 201 && out28f.initialPages === 0 &&
          out28f.started === true && out28f.done === true && out28f.complete === true &&
          out28f.refusedPage === 201 && out28f.remaining === 2 &&
          out28f.passes === 3 && out28f.pagesRead === 200 &&
          out28f.pausedAfter === true && out28f.firstPage === 201 &&
          out28f.page201Count === 3 && out28f.maxPage === 201 &&
          out28f.againDone === true && out28f.againRefused === 201 &&
          out28f.againNoHit === true &&
          disk28f.nextPage === 201 && Number(disk28f.exhaustedAt) > 0,
        `Scan neuf (pagesRead = 0) avec curseur persistant à 201 : page 201 refusée 3 fois puis fin de couverture (${out28f?.passes} passages, ${out28f?.pagesRead} pages couvertes, curseur épuisé sur disque, aucune pause résiduelle)`
      );
      check(
        /page 201 refusée par TikTok \(code 10009\) : fin de bibliothèque atteinte \(pages 1\.\.200 lues, 200 page\(s\) lue\(s\), 3 passage\(s\)\)/.test(logs28f) &&
          /4b83b8cc : 0 image\(s\) nommée\(s\) vue\(s\) sur les 200 page\(s\) lues \(2 segment\(s\), 2 introuvable\(s\)\)/.test(logs28f) &&
          /page 201 refusée, essai 1\/3/.test(logs28f) &&
          /page 201 refusée, essai 2\/3/.test(logs28f) &&
          !/essai 3\/3/.test(logs28f) &&
          /scan manuel du catalogue : couverture déjà complète/.test(logs28f),
        "Retour réel : journal clair page 201 refusée (fin de bibliothèque atteinte, 200 pages couvertes), essais 1/3 et 2/3 puis arrêt, Scan manuel ensuite « couverture déjà complète »"
      );

      // C) Serveur : aucun scan au démarrage, API admin, Scan manuel (reprise au
      // curseur), Repartir de zéro, et 422 explicite après couverture.
      const DIR28S = path.join(DIR28, "server");
      fs.mkdirSync(DIR28S, { recursive: true });
      const idS = crypto.randomUUID();
      const tokenS = crypto.randomBytes(16).toString("base64url");
      const segsS = [
        { segment: "seg_00000.ts", name: `${idS}-seg_00000`, webUri: "sweep28_uri0", fileId: "981000" },
        { segment: "seg_00001.ts", name: `${idS}-seg_00001`, webUri: "sweep28_uri1", fileId: "981001" },
        { segment: "seg_00002.ts", name: `${idS}-seg_00002`, webUri: "sweep28_missing", fileId: "981002" },
      ];
      const jobS = makeJob28(idS, tokenS, "Scan catalogue Kirikou", segsS);
      const jobDirS = path.join(DIR28S, "outputs", idS);
      fs.mkdirSync(jobDirS, { recursive: true });
      fs.writeFileSync(path.join(jobDirS, "job.json"), JSON.stringify(jobS), { mode: 0o600 });
      fs.writeFileSync(path.join(jobDirS, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
      fs.writeFileSync(path.join(jobDirS, "master.m3u8"), "error code: 502\n", { mode: 0o600 });
      const seedS = Array.from({ length: 120 }, (_, i) => ({
        webUri: `sweep28_seed_${i}`,
        name: `sweep28_seed-${i}`,
      }));
      seedS[40] = { webUri: "sweep28_uri0", name: `${idS}-seg_00000`, fileId: "981000" };
      seedS[90] = { webUri: "sweep28_uri1", name: `${idS}-seg_00001`, fileId: "981001" };
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockCall("/__mock/seed-images", { method: "POST", json: { images: seedS } });
      await mockConfig({ tiktokListDelayMs: 70, tiktokListRateLimit: false });
      createUserInDir(DIR28S, BOB_USER, BOB_PASS);
      server28a = await startServer(DIR28S, 3332, {
        TIKTOK_SCAN_TIMEOUT_MS: "1000",
        TIKTOK_CATALOG_SWEEP_PAUSE_MS: "10",
      });
      const admin28 = makeClient(server28a.base);
      const anon28 = makeClient(server28a.base);
      const bob28 = makeClient(server28a.base);
      eq((await admin28.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 28 (scan catalogue)");
      eq((await bob28.login(BOB_USER, BOB_PASS)).status, 200, "Connexion utilisateur non-admin sur le serveur 28");
      await sleep(250);
      const idle28 = await admin28.request("GET", "/api/catalog/sweep");
      const idleLogs28 = server28a.logs.join("");
      check(
        idle28.status === 200 && idle28.data?.ok === true &&
          idle28.data?.running === false && idle28.data?.done !== true &&
          !/scan (automatique|manuel) du catalogue démarré|scan catalogue \((auto|manual)\)/.test(idleLogs28),
        "Serveur : aucun scan catalogue au démarrage (état inactif, aucun log de scan, curseur en attente)"
      );
      const sweepNoAuth28 = await anon28.request("GET", "/api/catalog/sweep");
      const sweepBobGet28 = await bob28.request("GET", "/api/catalog/sweep");
      const sweepBobPost28 = await bob28.request("POST", "/api/catalog/sweep", { json: {} });
      check(
        sweepNoAuth28.status === 401 && sweepBobGet28.status === 403 && sweepBobPost28.status === 403,
        "Scan catalogue : API réservée à l'administrateur (401 sans session, 403 pour un compte non-admin)"
      );
      const manual28 = await admin28.request("POST", "/api/catalog/sweep", { json: {} });
      check(
        manual28.status === 200 && manual28.data?.ok === true && manual28.data?.running === true &&
          manual28.data?.reason === "manual" && manual28.data?.passes === 0 &&
          /scan manuel du catalogue démarré/.test(server28a.logs.join("")),
        "Bouton Scan manuel : POST /api/catalog/sweep démarre le scan (reprise au curseur enregistré)"
      );
      const sweepFinal28 = await waitFor(
        async () => {
          const res = await admin28.request("GET", "/api/catalog/sweep");
          return res.status === 200 && res.data?.done && !res.data?.running ? res.data : null;
        },
        15000,
        "scan catalogue manuel terminé"
      );
      const mediaS28 = sweepFinal28.media?.find((entry) => entry.id === idS);
      check(
        sweepFinal28.libraryComplete === true &&
          sweepFinal28.remainingSegments === 1 && sweepFinal28.totalSegments === 3 &&
          sweepFinal28.resolvedSegments === 2 &&
          mediaS28 && mediaS28.namedImages === 2 && mediaS28.remaining === 1 &&
          Number(sweepFinal28.passes) >= 1 &&
          /\[tiktok\] scan catalogue \(manual\) passage 1 : pages 1\.\.3 \(3 lue\(s\)\)/.test(server28a.logs.join("")),
        "Serveur : Scan manuel couvre la bibliothèque (passage de 3 pages) et expose l'état (curseur, 1 segment restant, 2 images nommées)"
      );
      const logsAdmin28 = await admin28.request("GET", "/api/logs");
      const logTexts28 = (logsAdmin28.data?.logs || []).map((entry) => String(entry.text || "")).join("\n");
      check(
        logsAdmin28.status === 200 &&
          /\[tiktok\] scan catalogue \(manual\) passage 1/.test(logTexts28) &&
          new RegExp(`${idS.slice(0, 8)} : 2 image\\(s\\) nommée\\(s\\) vue\\(s\\)`).test(logTexts28) &&
          /couverture complète/.test(logTexts28) &&
          /disparues ou supprimées/.test(logTexts28),
        "Onglet Journaux : passages du scan manuel, images nommées du média en attente et conclusion « images disparues » visibles"
      );
      const manualDone28 = await waitFor(
        async () => {
          const res = await admin28.request("GET", "/api/catalog/sweep");
          return res.status === 200 && res.data?.done && !res.data?.running && res.data?.reason === "manual"
            ? res.data
            : null;
        },
        15000,
        "scan manuel terminé"
      );
      const mediaList28 = await admin28.request("GET", "/api/media");
      const itemS28 = (mediaList28.data?.items || []).find((item) => item.id === idS);
      const shareS28 = new URL(itemS28?.publicPlayerUrl || "http://x/", "http://x").searchParams.get("t") || "";
      const visitS28 = await openPublicPlayer(anon28, idS, shareS28);
      const playS28 = await anon28.request(
        "GET",
        `/api/public/player/${idS}/master.m3u8?t=${encodeURIComponent(visitS28.play?.token || "")}`
      );
      const textS28 = String(playS28.data?.error || "");
      check(
        manualDone28.libraryComplete === true && manualDone28.remainingSegments === 1 &&
          Boolean(shareS28) && visitS28.res.status === 200 &&
          playS28.status === 422 && playS28.data?.code === "URLS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(textS28) &&
          !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|web_uri/i.test(textS28),
        "Après couverture complète : 422 JSON générique sans nom de service ni détail interne, jamais de 503"
      );
      const restart28 = await admin28.request("POST", "/api/catalog/sweep", { json: { restart: true } });
      const restartDone28 = await waitFor(
        async () => {
          const res = await admin28.request("GET", "/api/catalog/sweep");
          return res.status === 200 && res.data?.done && !res.data?.running ? res.data : null;
        },
        15000,
        "scan manuel reparti de zéro terminé"
      );
      check(
        restart28.status === 200 && restart28.data?.running === true &&
          restart28.data?.passes === 0 && restart28.data?.pagesRead === 0 &&
          /scan manuel du catalogue démarré \(depuis la page 1/.test(server28a.logs.join("")) &&
          (server28a.logs.join("").match(/scan catalogue \(manual\) passage 1 : pages 1\.\.3/g) || []).length >= 2 &&
          restartDone28.libraryComplete === true && restartDone28.remainingSegments === 1,
        "Bouton Repartir de zéro : POST /api/catalog/sweep { restart: true } efface les curseurs et relit depuis la page 1"
      );
      await stopServer(server28a);
      server28a = null;

      // D) Serveur : pendant la couverture, un 422 URLS_PENDING donne la progression.
      const DIR28P = path.join(DIR28, "pending");
      fs.mkdirSync(DIR28P, { recursive: true });
      const idP = crypto.randomUUID();
      const tokenP = crypto.randomBytes(16).toString("base64url");
      const jobP = makeJob28(idP, tokenP, "Scan en cours progression", [
        { segment: "seg_00000.ts", name: `${idP}-seg_00000`, webUri: "pend28_missing", fileId: "982000" },
      ]);
      const jobDirP = path.join(DIR28P, "outputs", idP);
      fs.mkdirSync(jobDirP, { recursive: true });
      fs.writeFileSync(path.join(jobDirP, "job.json"), JSON.stringify(jobP), { mode: 0o600 });
      fs.writeFileSync(path.join(jobDirP, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
      fs.writeFileSync(path.join(jobDirP, "master.m3u8"), "error code: 502\n", { mode: 0o600 });
      const seedP = Array.from({ length: 350 }, (_, i) => ({
        webUri: `pend28_seed_${i}`,
        name: `pend28_seed-${i}`,
      }));
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockCall("/__mock/seed-images", { method: "POST", json: { images: seedP } });
      await mockConfig({ tiktokListDelayMs: 600, tiktokListRateLimit: false });
      server28b = await startServer(DIR28P, 3333, {
        TIKTOK_SCAN_TIMEOUT_MS: "12000",
        TIKTOK_CATALOG_SWEEP_PAUSE_MS: "1000",
      });
      const admin28p = makeClient(server28b.base);
      const anon28p = makeClient(server28b.base);
      eq((await admin28p.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 28 (progression 422)");
      const mediaListP = await admin28p.request("GET", "/api/media");
      const itemP = (mediaListP.data?.items || []).find((item) => item.id === idP);
      const shareP = new URL(itemP?.publicPlayerUrl || "http://x/", "http://x").searchParams.get("t") || "";
      const visitP = await openPublicPlayer(anon28p, idP, shareP);
      const startP = Date.now();
      const pendingRes28 = await anon28p.request(
        "GET",
        `/api/public/player/${idP}/master.m3u8?t=${encodeURIComponent(visitP.play?.token || "")}`
      );
      const elapsedP = Date.now() - startP;
      const textP = String(pendingRes28.data?.error || "");
      const progressP = pendingRes28.data?.progress || {};
      check(
        Boolean(shareP) && visitP.res.status === 200 &&
          pendingRes28.status === 422 &&
          /application\/json/i.test(pendingRes28.headers.get("content-type") || "") &&
          pendingRes28.data?.code === "URLS_PENDING" &&
          /Préparation de la vidéo en cours/.test(textP) &&
          !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|segment/i.test(textP) &&
          pendingRes28.headers.get("retry-after") === "2" &&
          /no-store/i.test(pendingRes28.headers.get("cache-control") || "") &&
          Number(progressP.pagesRead) >= 1 &&
          Number(progressP.remainingSegments) >= 1 &&
          Number(progressP.totalSegments) >= 1 &&
          progressP.mediaRemaining === 1 &&
          elapsedP >= 5500 && elapsedP < 8500,
        `Pendant la couverture : 422 JSON URLS_PENDING avec progression (${progressP.pagesRead} page(s) lue(s), curseur ${progressP.cursor}, ${progressP.remainingSegments} restant(s), ${elapsedP} ms) au lieu d'un 503 muet`
      );
      const sweepNeed28 = await admin28p.request("GET", "/api/catalog/sweep");
      const needLogs28 = server28b.logs.join("");
      check(
        sweepNeed28.status === 200 && sweepNeed28.data?.running === true &&
          sweepNeed28.data?.reason === "auto" &&
          /scan automatique du catalogue démarré \(nécessité : URLs manquantes/.test(needLogs28),
        "Nécessité : une lecture publique qui attend des URLs manquantes déclenche le scan du catalogue (reprise au curseur, sans scan au démarrage)"
      );

      const html28 = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      const sweepUi28 = fs.readFileSync(path.join(ROOT, "public", "js", "sweep.js"), "utf8");
      const appUi28 = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
      const playerUi28 = fs.readFileSync(path.join(ROOT, "public", "js", "player.js"), "utf8");
      const style28 = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
      const serverSrc28 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      const tiktokSrc28 = fs.readFileSync(path.join(ROOT, "lib", "tiktok.js"), "utf8");
      const configSrc28 = fs.readFileSync(path.join(ROOT, "lib", "config.js"), "utf8");
      check(
        /id="panel-logs"/.test(html28) &&
          /id="sweepCard"/.test(html28) &&
          /id="sweepStartBtn"/.test(html28) &&
          /id="sweepRestartBtn"/.test(html28) &&
          /Scan manuel/.test(html28) &&
          /Repartir de zéro/.test(html28) &&
          /src="\/js\/sweep\.js"/.test(html28) &&
          /\/api\/catalog\/sweep/.test(sweepUi28) &&
          /restart: Boolean\(restart\)/.test(sweepUi28) &&
          /TkSweep/.test(sweepUi28) &&
          /TkSweep\?\.activate\(\)/.test(appUi28) &&
          /\.sweep-card/.test(style28) &&
          /\.sweep-badge/.test(style28),
        "Dashboard admin : boutons « Scan manuel » et « Repartir de zéro », état du scan dans l'onglet Journaux (styles, sondage et arrêt quand l'onglet est quitté)"
      );
      check(
        /app\.get\(\["\/api\/catalog\/sweep", "\/api\/tiktok\/sweep"\]/.test(serverSrc28) &&
          /app\.post\(\["\/api\/catalog\/sweep", "\/api\/tiktok\/sweep"\]/.test(serverSrc28) &&
          /req\.body\?\.restart === true/.test(serverSrc28) &&
          /function startCatalogSweepOnNeed/.test(serverSrc28) &&
          /startCatalogSweep\(\{\s*reason: "need"/.test(serverSrc28) &&
          !/startCatalogSweep\(\{ reason: "auto", getTargets: catalogSweepTargets \}\)/.test(serverSrc28) &&
          !/TIKTOK_CATALOG_SWEEP_AUTO/.test(configSrc28) &&
          /tiktokCatalogSweepPages: intEnv\("TIKTOK_CATALOG_SWEEP_PAGES", 6, 1, 50\)/.test(configSrc28) &&
          /tiktokCatalogSweepPauseMs: intEnv\("TIKTOK_CATALOG_SWEEP_PAUSE_MS", 8000, 0, 300_000\)/.test(configSrc28) &&
          /tiktokCatalogSweepStallLimit: intEnv\("TIKTOK_CATALOG_SWEEP_STALL_LIMIT", 3, 1, 10\)/.test(configSrc28) &&
          /tiktokScanPageDelayMs: intEnv\("TIKTOK_SCAN_PAGE_DELAY_MS", 600, 0, 5000\)/.test(configSrc28) &&
          /sendPlaylistJsonError\(res, 422, message\.slice\(0, 480\), "URLS_PENDING"/.test(serverSrc28) &&
          /function playlistProgressInfo/.test(serverSrc28) &&
          !/sendPublicTextError\(res, 503, "Préparation/.test(serverSrc28) &&
          /export function startCatalogSweep/.test(tiktokSrc28) &&
          /export function getCatalogSweepState/.test(tiktokSrc28) &&
          /maxPages = 0/.test(tiktokSrc28) &&
          /SCAN_CURSORS_FILE/.test(tiktokSrc28) &&
          /saveScanCursorsToDisk/.test(tiktokSrc28) &&
          /!cappedByMaxPages/.test(tiktokSrc28) &&
          /fin de bibliothèque atteinte/.test(tiktokSrc28) &&
          /endRefusedPage/.test(tiktokSrc28) &&
          /URLS_PENDING/.test(playerUi28) &&
          /PENDING_RETRY_DELAY_MS = 2500/.test(playerUi28),
        "Scan catalogue : API admin, aucun scan au démarrage, nécessité, curseur persistant, passages de 6 pages, backoff, 422 URLS_PENDING avec progression et player qui réessaie en affichant l'avancement"
      );
    } finally {
      await mockConfig({ tiktokListDelayMs: 0, tiktokListRateLimit: false }).catch(() => {});
      await stopServer(server28a);
      await stopServer(server28b);
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z. Playlist HLS corrompue : jamais servie, réparée depuis les segments");
  {
    const DIR23 = path.join(FULL_DIR, "run23");
    fs.rmSync(DIR23, { recursive: true, force: true });
    await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
    await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    const idZ = crypto.randomUUID();
    const idZ2 = crypto.randomUUID();
    const idZ3 = crypto.randomUUID();
    const idZ4 = crypto.randomUUID();
    const idZ5 = crypto.randomUUID();
    const tokenZ = crypto.randomBytes(16).toString("base64url");
    const tokenZ2 = crypto.randomBytes(16).toString("base64url");
    const tokenZ3 = crypto.randomBytes(16).toString("base64url");
    const tokenZ4 = crypto.randomBytes(16).toString("base64url");
    const tokenZ5 = crypto.randomBytes(16).toString("base64url");
    const makeJobZ = (id, token, name, segments) => ({
      id,
      token,
      name,
      owner: ADMIN_USER,
      status: "done",
      stage: "done",
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
      duration: 6,
      segDuration: 6,
      segments,
      segmentsTotal: segments.length,
      segmentsGenerated: segments.length,
      segmentsUploaded: segments.length,
    });
    const segsZ = [0, 1, 2].map((i) => ({
      segment: `seg_${String(i).padStart(5, "0")}.ts`,
      name: `${idZ}-seg_${String(i).padStart(5, "0")}`,
      webUri: `uriZ${i}`,
      fileId: `93000${i}`,
    }));
    const jobZ = makeJobZ(idZ, tokenZ, "Kirikou playlist 502", segsZ);
    const jobZ2 = makeJobZ(idZ2, tokenZ2, "Playlist 502 TikTok indisponible", [
      { segment: "seg_00000.ts", name: `${idZ2}-seg_00000`, webUri: "missinguriZ2", fileId: "931000" },
      { segment: "seg_00001.ts", name: `${idZ2}-seg_00001`, webUri: "missinguriZ2b", fileId: "931001" },
    ]);
    const jobZ3 = makeJobZ(idZ3, tokenZ3, "Playlist 502 bibliothèque vide", [
      { segment: "seg_00000.ts", name: `${idZ3}-seg_00000`, webUri: "missinguriZ3", fileId: "932000" },
    ]);
    const jobZ4 = makeJobZ(idZ4, tokenZ4, "Playlist partielle 2 segments sur 3", [
      { segment: "seg_00000.ts", name: `${idZ4}-seg_00000`, webUri: "partialuriZ4_0", fileId: "933000" },
      { segment: "seg_00001.ts", name: `${idZ4}-seg_00001`, webUri: "partialuriZ4_1", fileId: "933001" },
      { segment: "seg_00002.ts", name: `${idZ4}-seg_00002`, webUri: "partialuriZ4_2", fileId: "933002" },
    ]);
    const jobZ5 = makeJobZ(idZ5, tokenZ5, "Playlist 502 limite TikTok", [
      { segment: "seg_00000.ts", name: `${idZ5}-seg_00000`, webUri: "rateZ5uri", fileId: "934000" },
    ]);
    const keyZ = crypto.randomBytes(16);
    const keyZ2 = crypto.randomBytes(16);
    const keyZ3 = crypto.randomBytes(16);
    const keyZ4 = crypto.randomBytes(16);
    const keyZ5 = crypto.randomBytes(16);
    for (const [job, key] of [[jobZ, keyZ], [jobZ2, keyZ2], [jobZ3, keyZ3], [jobZ4, keyZ4], [jobZ5, keyZ5]]) {
      const dir = path.join(DIR23, "outputs", job.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "enc.key"), key, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "master.m3u8"), "error code: 502\n", { mode: 0o600 });
    }
    // Bibliothèque : seules les images de idZ existent (pas celles de idZ2).
    await mockCall("/__mock/seed-images", {
      method: "POST",
      json: {
        images: [
          { name: `${idZ}-seg_00000`, webUri: "uriZ0", fileId: "930000" },
          { name: `${idZ}-seg_00001`, webUri: "uriZ1", fileId: "930001" },
          { name: `${idZ}-seg_00002`, webUri: "uriZ2", fileId: "930002" },
        ],
      },
    });
    createUserInDir(DIR23, BOB_USER, BOB_PASS);
    const server23 = await startServer(DIR23, 3331, {
      TIKTOK_SCAN_TIMEOUT_MS: "800",
      // Le test 10009 placé avant les autres laisse une pause courte qui expire
      // avant les lectures suivantes (pas de limite résiduelle de 60 s).
      TIKTOK_SCAN_RATE_LIMIT_MS: "600",
    });
    try {
      const admin23 = makeClient(server23.base);
      eq((await admin23.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 23 (playlist corrompue)");
      const bob23 = makeClient(server23.base);
      eq((await bob23.login(BOB_USER, BOB_PASS)).status, 200, "Connexion utilisateur non-admin sur le serveur 23 (journaux refusés)");
      const contentsZ = await admin23.request("GET", "/api/contents");
      const itemZ = (contentsZ.data?.contents || []).find((item) => item.id === idZ);
      const itemZ2 = (contentsZ.data?.contents || []).find((item) => item.id === idZ2);
      const itemZ3 = (contentsZ.data?.contents || []).find((item) => item.id === idZ3);
      const itemZ4 = (contentsZ.data?.contents || []).find((item) => item.id === idZ4);
      const itemZ5 = (contentsZ.data?.contents || []).find((item) => item.id === idZ5);
      const stableTokenZ = /[?&]t=([^&]+)/.exec(itemZ?.publicPlayerUrl || "")?.[1] || "";
      const stableTokenZ2 = /[?&]t=([^&]+)/.exec(itemZ2?.publicPlayerUrl || "")?.[1] || "";
      const stableTokenZ3 = /[?&]t=([^&]+)/.exec(itemZ3?.publicPlayerUrl || "")?.[1] || "";
      const stableTokenZ4 = /[?&]t=([^&]+)/.exec(itemZ4?.publicPlayerUrl || "")?.[1] || "";
      const stableTokenZ5 = /[?&]t=([^&]+)/.exec(itemZ5?.publicPlayerUrl || "")?.[1] || "";
      check(
        Boolean(stableTokenZ) && Boolean(stableTokenZ2) && Boolean(stableTokenZ3) &&
          Boolean(stableTokenZ4) && Boolean(stableTokenZ5),
        "Médias de test : liens publics stables disponibles"
      );

      const playlistFileZ = path.join(DIR23, "outputs", idZ, "master.m3u8");
      const keyFileZ = path.join(DIR23, "outputs", idZ, "enc.key");
      const repaired = await admin23.request("POST", `/api/contents/${idZ}/repair-playlist`);
      const repairedText = fs.readFileSync(playlistFileZ, "utf8");
      check(
        repaired.status === 200 && repaired.data?.ok === true && repaired.data?.repaired === true &&
          repaired.data?.valid === true && repaired.data?.segments === 3,
        "Réparation explicite : playlist corrompue reconstruite depuis les 3 segments"
      );
      check(
        repairedText.startsWith("#EXTM3U\n") &&
          repairedText.includes(`#EXT-X-KEY:METHOD=AES-128,URI="/key/${idZ}?k=${tokenZ}"`) &&
          (repairedText.match(/#EXTINF:/g) || []).length === 3 &&
          repairedText.trimEnd().endsWith("#EXT-X-ENDLIST") &&
          !repairedText.includes("error code: 502"),
        "Réparation : fichier master.m3u8 validé (vrai manifeste HLS, clé et 3 segments, aucun corps d'erreur)"
      );
      check(fs.readFileSync(keyFileZ).equals(keyZ), "Réparation : clé AES inchangée (aucune reconversion)");
      const repairedAgain = await admin23.request("POST", `/api/contents/${idZ}/repair-playlist`);
      check(
        repairedAgain.status === 200 && repairedAgain.data?.repaired === false && repairedAgain.data?.valid === true,
        "Réparation : une playlist déjà valide n'est pas modifiée"
      );

      // On corrompt de nouveau la playlist : la lecture publique doit la réparer à la volée.
      fs.writeFileSync(playlistFileZ, "error code: 502\n", { mode: 0o600 });
      const anon23 = makeClient(server23.base, IP_A);
      const visit23 = await openPublicPlayer(anon23, idZ, stableTokenZ);
      const play23 = visit23.play || {};
      const pubPlaylist23 = await anon23.request(
        "GET",
        `/api/public/player/${idZ}/master.m3u8?t=${encodeURIComponent(play23.token || "")}`
      );
      const pubText23 = String(pubPlaylist23.data || "");
      check(
        visit23.res.status === 200 && Boolean(play23.token) &&
          pubPlaylist23.status === 200 &&
          /application\/vnd\.apple\.mpegurl/i.test(pubPlaylist23.headers.get("content-type") || "") &&
          /no-store/i.test(pubPlaylist23.headers.get("cache-control") || "") &&
          pubText23.startsWith("#EXTM3U\n") &&
          (pubText23.match(/https:\/\/mockcdn\.tiktok\.test\//g) || []).length === 3 &&
          pubText23.includes(`/api/public/player/${idZ}/key?t=${encodeURIComponent(play23.token || "")}`) &&
          !pubText23.includes("error code: 502"),
        "Lecture publique : playlist corrompue jamais servie, reconstruite avec les URLs TikTok signées fraîches (3 segments)"
      );
      check(
        fs.readFileSync(playlistFileZ, "utf8").startsWith("#EXTM3U\n") &&
          !fs.readFileSync(playlistFileZ, "utf8").includes("error code: 502"),
        "Lecture publique : fichier master.m3u8 stocké réparé au passage"
      );
      const seg23Url = (cdnSegmentUrls(pubText23)[0] || "").replace(
        "https://mockcdn.tiktok.test",
        `${MOCK_BASE}/cdn`
      );
      const seg23 = await fetch(seg23Url);
      const seg23Bytes = Buffer.from(await seg23.arrayBuffer());
      check(
        seg23.status === 200 &&
          /image\/png/i.test(seg23.headers.get("content-type") || "") &&
          seg23Bytes.length > 0,
        "Lecture publique : premier segment téléchargeable via l'URL signée fraîche du CDN TikTok simulé"
      );

      // Playlist supprimée : reconstruite aussi à la volée (/hls privé et lien direct admin).
      fs.rmSync(playlistFileZ, { force: true });
      const hls23 = await admin23.request("GET", `/hls/${idZ}/master.m3u8`);
      check(
        hls23.status === 200 && String(hls23.data).startsWith("#EXTM3U\n") &&
          String(hls23.data).includes("mockcdn.tiktok.test") &&
          fs.existsSync(playlistFileZ) && fs.readFileSync(playlistFileZ, "utf8").startsWith("#EXTM3U\n"),
        "Playlist supprimée : reconstruite et réécrite à la volée sur /hls sans reconvertir"
      );
      fs.writeFileSync(playlistFileZ, "error code: 502\n", { mode: 0o600 });
      const linkZ = await admin23.request("GET", `/api/contents/${idZ}/direct-link`);
      const directZ = await admin23.request("GET", String(linkZ.data?.url || "/inexistant"));
      check(
        linkZ.status === 200 && directZ.status === 200 &&
          String(directZ.data).startsWith("#EXTM3U\n") &&
          String(directZ.data).includes(`/hls-direct/${idZ}/seg_00000.ts`) &&
          !String(directZ.data).includes("error code: 502"),
        "Lien direct admin : playlist corrompue remplacée par un manifeste valide pointant sur tk-cdn"
      );

      // Limite TikTok 10009 : 422 clair avec durée d'attente, jamais de faux manifeste, journal diagnostic.
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ tiktokListRateLimit: true, tiktokListDelayMs: 0 });
      const rateStartZ5 = Date.now();
      const visitZ5 = await openPublicPlayer(anon23, idZ5, stableTokenZ5);
      const playZ5 = visitZ5.play || {};
      const pubZ5 = await anon23.request(
        "GET",
        `/api/public/player/${idZ5}/master.m3u8?t=${encodeURIComponent(playZ5.token || "")}`
      );
      const rateMsZ5 = Date.now() - rateStartZ5;
      const pubTextZ5 = String(pubZ5.data?.error || "");
      const playlistFileZ5 = path.join(DIR23, "outputs", idZ5, "master.m3u8");
      check(
        visitZ5.res.status === 200 && Boolean(playZ5.token) &&
          pubZ5.status === 422 &&
          /application\/json/i.test(pubZ5.headers.get("content-type") || "") &&
          pubZ5.data?.code === "URLS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(pubTextZ5) &&
          !/TikTok|code 10009|bibliothèque/i.test(pubTextZ5) &&
          !pubTextZ5.startsWith("#EXTM3U") && !pubTextZ5.includes("error code: 502") &&
          /no-store/i.test(pubZ5.headers.get("cache-control") || "") &&
          fs.readFileSync(playlistFileZ5, "utf8").startsWith("#EXTM3U\n") &&
          !fs.readFileSync(playlistFileZ5, "utf8").includes("error code: 502"),
        `Lecture publique sous code 10009 : 422 JSON clair avec durée d'attente (${rateMsZ5} ms), sans cache, playlist stockée réparée, jamais le corps d'erreur servi`
      );
      const logsRateZ5 = await admin23.request("GET", "/api/logs");
      const rateLogsZ5 = Array.isArray(logsRateZ5.data?.logs) ? logsRateZ5.data.logs : [];
      check(
        logsRateZ5.status === 200 &&
          rateLogsZ5.some((entry) => /\[tiktok\] limite de lecture TikTok \(code 10009\) : pause de \d+ s/.test(entry.text)) &&
          rateLogsZ5.some((entry) => /\[tiktok\] diagnostic scan URLs :/.test(entry.text)) &&
          rateLogsZ5.some((entry) => /page 1 non lue/.test(entry.text)) &&
          rateLogsZ5.some((entry) => /hors fenêtre \d+/.test(entry.text)),
        "Journal du Dashboard : la limitation 10009, la pause et le diagnostic de scan sont visibles dans l'onglet Journaux"
      );
      await mockConfig({ tiktokListRateLimit: false }).catch(() => {});
      // Laisse expirer la pause 10009 (600 ms) avant les lectures suivantes.
      await sleep(750);
      // Remise en place de la bibliothèque de départ pour les tests suivants.
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ tiktokListRateLimit: false, tiktokListDelayMs: 0 });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { name: `${idZ}-seg_00000`, webUri: "uriZ0", fileId: "930000" },
            { name: `${idZ}-seg_00001`, webUri: "uriZ1", fileId: "930001" },
            { name: `${idZ}-seg_00002`, webUri: "uriZ2", fileId: "930002" },
          ],
        },
      });

      // TikTok indisponible : erreur claire, non cachée, jamais de faux manifeste.
      const visitZ2 = await openPublicPlayer(anon23, idZ2, stableTokenZ2);
      const playZ2 = visitZ2.play || {};
      const pubZ2 = await anon23.request(
        "GET",
        `/api/public/player/${idZ2}/master.m3u8?t=${encodeURIComponent(playZ2.token || "")}`
      );
      const pubTextZ2 = String(pubZ2.data?.error || "");
      const playlistFileZ2 = path.join(DIR23, "outputs", idZ2, "master.m3u8");
      const storedZ2 = fs.readFileSync(playlistFileZ2, "utf8");
      check(
        visitZ2.res.status === 200 && Boolean(playZ2.token) &&
          pubZ2.status === 422 &&
          /application\/json/i.test(pubZ2.headers.get("content-type") || "") &&
          pubZ2.data?.code === "URLS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(pubTextZ2) &&
          !/TikTok|Hugging Face|Dropbox|ad-site|PNG|bibliothèque|segment/i.test(pubTextZ2) &&
          !pubTextZ2.startsWith("#EXTM3U") && !pubTextZ2.includes("error code: 502") &&
          /no-store/i.test(pubZ2.headers.get("cache-control") || "") &&
          storedZ2.startsWith("#EXTM3U\n") &&
          !storedZ2.includes("error code: 502"),
        "TikTok indisponible : erreur 422 JSON claire et sans cache, playlist stockée réparée, jamais le corps d'erreur servi comme playlist"
      );

      // Bibliothèque TikTok vide : message 422 explicite, immédiat, playlist réparée.
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      const visitZ3 = await openPublicPlayer(anon23, idZ3, stableTokenZ3);
      const playZ3 = visitZ3.play || {};
      const pubZ3 = await anon23.request(
        "GET",
        `/api/public/player/${idZ3}/master.m3u8?t=${encodeURIComponent(playZ3.token || "")}`
      );
      const pubTextZ3 = String(pubZ3.data?.error || "");
      const playlistFileZ3 = path.join(DIR23, "outputs", idZ3, "master.m3u8");
      check(
        visitZ3.res.status === 200 && Boolean(playZ3.token) &&
          pubZ3.status === 422 &&
          pubZ3.data?.code === "URLS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(pubTextZ3) &&
          !/TikTok|bibliothèque|page 1|image/i.test(pubTextZ3) &&
          /no-store/i.test(pubZ3.headers.get("cache-control") || "") &&
          fs.readFileSync(playlistFileZ3, "utf8").startsWith("#EXTM3U\n"),
        "Bibliothèque TikTok vide : 422 JSON explicite (« Bibliothèque TikTok vide »), sans attendre le délai, playlist stockée réparée"
      );

      // URLs partielles : 2 images sur 3 trouvées -> 422 clair, aucun faux manifeste.
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { name: `${idZ4}-seg_00000`, webUri: "partialuriZ4_0", fileId: "933000" },
            { name: `${idZ4}-seg_00001`, webUri: "partialuriZ4_1", fileId: "933001" },
          ],
        },
      });
      const visitZ4 = await openPublicPlayer(anon23, idZ4, stableTokenZ4);
      const playZ4 = visitZ4.play || {};
      const pubZ4 = await anon23.request(
        "GET",
        `/api/public/player/${idZ4}/master.m3u8?t=${encodeURIComponent(playZ4.token || "")}`
      );
      const pubTextZ4 = String(pubZ4.data?.error || "");
      const playlistFileZ4 = path.join(DIR23, "outputs", idZ4, "master.m3u8");
      check(
        visitZ4.res.status === 200 && Boolean(playZ4.token) &&
          pubZ4.status === 422 &&
          /application\/json/i.test(pubZ4.headers.get("content-type") || "") &&
          pubZ4.data?.code === "URLS_UNAVAILABLE" &&
          /Impossible de préparer la vidéo pour le moment/.test(pubTextZ4) &&
          !/TikTok|bibliothèque|segment|correspondance/i.test(pubTextZ4) &&
          !pubTextZ4.startsWith("#EXTM3U") && !pubTextZ4.includes("error code: 502") &&
          /no-store/i.test(pubZ4.headers.get("cache-control") || "") &&
          fs.readFileSync(playlistFileZ4, "utf8").startsWith("#EXTM3U\n") &&
          !fs.readFileSync(playlistFileZ4, "utf8").includes("error code: 502"),
        "URLs partielles (2 images sur 3) : 422 JSON clair « pour 1 segment(s) sur 3 », 2 correspondances, aucun manifeste partiel servi, playlist stockée réparée"
      );

      await mockConfig({ tiktokListRateLimit: false }).catch(() => {});

      // Contrôles statiques : validation avant écriture et réparation sur toutes les routes.
      const serverSrc23 = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
      const pipelineSrc23 = fs.readFileSync(path.join(ROOT, "lib", "pipeline.js"), "utf8");
      const playlistSrc23 = fs.readFileSync(path.join(ROOT, "lib", "playlist.js"), "utf8");
      const archiveSrc23 = fs.readFileSync(path.join(ROOT, "lib", "archive.js"), "utf8");
      check(
        /export function ensureValidPlaylist/.test(playlistSrc23) &&
          /async function readValidStoredPlaylist/.test(serverSrc23) &&
          /async function loadOrRepairStoredPlaylist/.test(serverSrc23) &&
          /\/api\/contents\/:id\/repair-playlist/.test(serverSrc23) &&
          /loadOrRepairStoredPlaylist\(job, jobDir\)/.test(serverSrc23) &&
          /loadOrRepairStoredPlaylist\(\s*job,\s*path\.join\(config\.outputsDir, jobId\)\s*\)/.test(serverSrc23) &&
          /loadOrRepairStoredPlaylist\(job, path\.dirname\(playlistPath\)\)/.test(serverSrc23) &&
          /ensureJobPlaylist\(jobDir, playlistPath/.test(pipelineSrc23) &&
          /validateWorkerPlaylist\(masterData\.toString\("utf8"\)/.test(archiveSrc23) &&
          /function sendPlaylistJsonError/.test(serverSrc23) &&
          /sendPlaylistJsonError\(res, 422, issue, "SEGMENTS_UNAVAILABLE"\)/.test(serverSrc23) &&
          /sendPlaylistJsonError\(res, 422, message, "URLS_UNAVAILABLE"\)/.test(serverSrc23) &&
          /function urlResolutionIssue/.test(serverSrc23) &&
          /getUrlResolutionState\(\)/.test(serverSrc23),
        "Playlist : contenu validé avant écriture (worker, archive, pipeline), réparé avant service, erreurs en 422 JSON no-store"
      );
      const playerSrc23 = fs.readFileSync(path.join(ROOT, "public", "js", "player.js"), "utf8");
      check(
        /const readable =/.test(playerSrc23) &&
          /function readableManifestError/.test(playerSrc23) &&
          /JSON\.parse\(raw\)/.test(playerSrc23) &&
          /check\.status === 422/.test(playerSrc23) &&
          /\^error code:\\s\*\\d\+\\s\*\$/.test(playerSrc23) &&
          /Le serveur n'a pas pu préparer la vidéo \(HTTP \$\{check\.status\}\)/.test(playerSrc23),
        "Player : le corps d'erreur brut de Cloudflare (« error code: 502 ») n'est plus affiché, le message clair du serveur (422 JSON) est utilisé"
      );
      // Journaux du Dashboard : session admin obligatoire, 401 sans session, 403 pour un compte non-admin.
      const logsNoAuth23 = await anon23.request("GET", "/api/logs");
      check(
        logsNoAuth23.status === 401 && /Connexion requise/.test(String(logsNoAuth23.data?.error || "")),
        "Journaux : GET /api/logs sans session refusé (401), jamais public"
      );
      const logsBob23 = await bob23.request("GET", "/api/logs");
      check(
        logsBob23.status === 403 && /administrateur/.test(String(logsBob23.data?.error || "")),
        "Journaux : GET /api/logs refusé à un compte non-admin (403)"
      );
      const logsAdmin23 = await admin23.request("GET", "/api/logs");
      const allLogs23 = Array.isArray(logsAdmin23.data?.logs) ? logsAdmin23.data.logs : [];
      check(
        logsAdmin23.status === 200 && logsAdmin23.data?.ok === true && allLogs23.length >= 3 &&
          allLogs23.every((entry) =>
            Number.isFinite(entry.seq) && Number.isFinite(entry.at) &&
            ["info", "warn", "error"].includes(entry.level) && typeof entry.text === "string"
          ) &&
          allLogs23.some((entry) => /Serveur démarré/.test(entry.text)) &&
          allLogs23.some((entry) => /\[public player /.test(entry.text)) &&
          allLogs23.some((entry) => /Bibliothèque TikTok vide/.test(entry.text)) &&
          /no-store/i.test(logsAdmin23.headers.get("cache-control") || "") &&
          allLogs23.every((entry, index) => index === 0 || allLogs23[index - 1].seq > entry.seq),
        "Journaux : GET /api/logs admin renvoie les lignes horodatées avec niveau (démarrage, [public player …], bibliothèque vide), sans cache, de la plus récente à la plus ancienne"
      );
      const logsText23 = allLogs23.map((entry) => entry.text).join("\n");
      const forbiddenLogs23 = [
        ADMIN_PASS,
        BOB_PASS,
        "test-session",
        "testcsrf",
        "integration-test-secret-0123456789abcdef",
        "dbx_test_secret",
        "dbx_test_refresh",
        "sessionid=",
        "csrftoken=",
        tokenZ,
        tokenZ2,
        tokenZ3,
        tokenZ4,
      ];
      check(
        forbiddenLogs23.every((secret) => !logsText23.includes(secret)),
        "Journaux : aucun cookie, jeton de lecture/partage, mot de passe ni secret d'environnement dans GET /api/logs"
      );
      const logsTextFilter23 = await admin23.request(
        "GET",
        `/api/logs?q=${encodeURIComponent("Bibliothèque TikTok vide")}&level=warn`
      );
      const filteredLogs23 = Array.isArray(logsTextFilter23.data?.logs) ? logsTextFilter23.data.logs : [];
      check(
        logsTextFilter23.status === 200 && filteredLogs23.length >= 1 &&
          filteredLogs23.every((entry) => entry.level === "warn" && /Bibliothèque TikTok vide/i.test(entry.text)),
        "Journaux : filtre texte + niveau appliqué côté serveur"
      );
      const logsBadLevel23 = await admin23.request("GET", "/api/logs?level=debug");
      const logsBadAfter23 = await admin23.request("GET", "/api/logs?after=abc");
      check(
        logsBadLevel23.status === 400 && logsBadAfter23.status === 400,
        "Journaux : niveau ou curseur invalide refusé (400)"
      );
      const baselineSeq23 = Number(logsAdmin23.data?.latestSeq) || 0;
      fs.writeFileSync(playlistFileZ3, "error code: 502\n", { mode: 0o600 });
      const repairedLogs23 = await admin23.request("POST", `/api/contents/${idZ3}/repair-playlist`);
      const afterLogs23 = await admin23.request("GET", `/api/logs?after=${baselineSeq23}`);
      const newLogs23 = Array.isArray(afterLogs23.data?.logs) ? afterLogs23.data.logs : [];
      const afterNone23 = await admin23.request("GET", `/api/logs?after=${Number(afterLogs23.data?.latestSeq) || baselineSeq23}`);
      check(
        repairedLogs23.status === 200 && repairedLogs23.data?.repaired === true &&
          afterLogs23.status === 200 && newLogs23.length >= 1 &&
          newLogs23.every((entry) => entry.seq > baselineSeq23) &&
          newLogs23.some((entry) => /playlist stockée absente ou invalide : reconstruite/.test(entry.text)) &&
          (afterNone23.data?.logs || []).length === 0,
        "Journaux : after=X ne renvoie que les nouvelles lignes (réparation journalisée) et rien quand il n'y a rien de nouveau"
      );

      const logs23 = (server23.logs || []).join("");
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(logs23) &&
          /playlist stockée absente ou invalide : reconstruite/.test(logs23) &&
          /\[public player /.test(logs23) &&
          /Bibliothèque TikTok vide/.test(logs23) &&
          !logs23.includes(tokenZ) && !logs23.includes(tokenZ2) && !logs23.includes(tokenZ3),
        "Réparation : journal clair (ligne [public player …] avec la raison exacte, dont bibliothèque vide), aucune erreur non gérée, jetons stables absents des journaux"
      );
    } finally {
      await stopServer(server23);
      await mockConfig({ tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z-adsite. Regroupement des segments en fichiers .image ad-site (#EXT-X-BYTERANGE)");
  {
    // ----- A) Tests unitaires : regroupement, playlist BYTERANGE, réécriture -----
    const unitId = crypto.randomUUID();
    const unitToken = "jeton-adsite-unitaire-0123456789";
    const unitJob = { id: unitId, token: unitToken, segDuration: 2 };
    const s0 = Buffer.alloc(400, 0x47);
    const s1 = Buffer.alloc(350, 0x48);
    const defaultLayout = bundleBmpLayout(30 * 1024 * 1024);
    const defaultHeader = bundleBmpHeader(defaultLayout);
    check(
      defaultLayout.width === BUNDLE_BMP_WIDTH &&
        defaultLayout.width === 3128 &&
        defaultLayout.height === 3124 &&
        defaultLayout.pixelBytes === 29_315_616 &&
        defaultLayout.fileBytes === 29_315_670 &&
        defaultLayout.fileBytes === BUNDLE_BMP_MAX_FILE_BYTES &&
        defaultLayout.fileBytes === 54 + 3128 * 3124 * 3 &&
        bundleBmpHeightForFileSize(defaultLayout.fileBytes) === 3124 &&
        defaultHeader.length === 54 &&
        defaultHeader[0] === 0x42 &&
        defaultHeader[1] === 0x4d &&
        defaultHeader.readUInt32LE(2) === defaultLayout.fileBytes &&
        defaultHeader.readUInt32LE(6) === 0 &&
        defaultHeader.readUInt32LE(10) === 54 &&
        defaultHeader.readUInt32LE(14) === 40 &&
        defaultHeader.readInt32LE(18) === 3128 &&
        defaultHeader.readInt32LE(22) === 3124 &&
        defaultHeader.readUInt16LE(26) === 1 &&
        defaultHeader.readUInt16LE(28) === 24 &&
        defaultHeader.readUInt32LE(30) === 0 &&
        defaultHeader.readUInt32LE(34) === 29_315_616 &&
        defaultHeader.readInt32LE(38) === 3780 &&
        defaultHeader.readInt32LE(42) === 3780 &&
        bundleBmpHeaderLength() === 54,
      "BMP Vodix par défaut : en-tête 24 bits valide 3128×3124 (54 o + 29 315 616 o de pixels = 29 315 670 o), offset données 54, résolution 3780 px/m"
    );
    const smallMax = BUNDLE_BMP_HEADER_BYTES + BUNDLE_BMP_ROW_BYTES;
    const smallLayout = bundleBmpLayout(smallMax);
    const bundler = new SegmentBundler({ jobId: unitId, maxBytes: smallMax, maxSegments: 8 });
    bundler.push("seg_00000.ts", s0);
    const remaining = smallLayout.pixelBytes - 400;
    check(
      smallLayout.height === 1 &&
        bundler.count === 1 &&
        bundler.currentBytes === 400 &&
        !bundler.wouldOverflow(remaining) &&
        bundler.wouldOverflow(remaining + 1) &&
        !bundler.shouldFlush(),
      "Bundler ad-site : un segment suivant qui dépasse la zone pixels du BMP déclenche l'envoi du bundle courant"
    );
    bundler.push("seg_00001.ts", s1);
    const b0 = bundler.take();
    const bmp0 = inspectAdSiteBundleBmp(b0?.buffer);
    const dataOffset = BUNDLE_BMP_DATA_OFFSET;
    const secondOffset = dataOffset + 400;
    check(
      b0 &&
        b0.id === "bundle_00000" &&
        b0.name === `${unitId}-bundle_00000.image` &&
        b0.bytes === b0.buffer.length &&
        b0.bytes === smallLayout.fileBytes &&
        b0.bytes === 54 + 9384 &&
        b0.segments.length === 2 &&
        b0.segments[0].offset === dataOffset &&
        b0.segments[0].length === 400 &&
        b0.segments[1].offset === secondOffset &&
        b0.segments[1].length === 350 &&
        bundler.take() === null,
      "Bundler ad-site : deux segments concaténés dans un seul BMP à partir de l'offset 54 (offsets absolus, longueurs = octets TS, sans bloc)"
    );
    const paddingStart = secondOffset + 350;
    check(
      bmp0.valid &&
        bmp0.startsBm &&
        bmp0.width === 3128 &&
        bmp0.height === 1 &&
        bmp0.bpp === 24 &&
        bmp0.dataOffset === 54 &&
        bmp0.pixelBytes === 9384 &&
        bmp0.fileSize === 54 + 9384 &&
        b0.buffer.subarray(b0.segments[0].offset, b0.segments[0].offset + 400).equals(s0) &&
        b0.buffer.subarray(b0.segments[1].offset, b0.segments[1].offset + 350).equals(s1) &&
        b0.buffer.subarray(paddingStart).every((byte) => byte === 0),
      "Bundler ad-site : le fichier envoyé est un vrai BMP 24 bits (en-tête 54 o, zone pixels complétée par du bourrage à zéro) avec les octets TS intacts aux offsets #EXT-X-BYTERANGE"
    );
    // Segment de plusieurs centaines de Ko : concaténé brut dans la zone
    // pixels du BMP (aucune tranche ni bloc intermédiaire à retirer).
    const bigPayload = Buffer.alloc(188 * 347 * 3 + 500);
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = (i * 31 + 7) & 0xff;
    const bigLayout = bundleBmpLayout(1024 * 1024);
    const bigBundler = new SegmentBundler({ jobId: unitId, maxBytes: 1024 * 1024, maxSegments: 8 });
    bigBundler.push("seg_00009.ts", bigPayload);
    const bigBundle = bigBundler.take();
    const bigSeg = bigBundle.segments[0];
    const bigBmp = inspectAdSiteBundleBmp(bigBundle.buffer);
    check(
      bigSeg.offset === 54 &&
        bigSeg.length === bigPayload.length &&
        bigBundle.bytes === bigLayout.fileBytes &&
        bigBundle.buffer
          .subarray(bigSeg.offset, bigSeg.offset + bigSeg.length)
          .equals(bigPayload) &&
        bigBundle.buffer.subarray(bigSeg.offset + bigSeg.length).every((byte) => byte === 0) &&
        bigBmp.valid &&
        bigBmp.height === bigLayout.height &&
        bigBmp.height === 111 &&
        bigBmp.pixelBytes === bigLayout.pixelBytes,
      "Format BMP : segment de plusieurs centaines de Ko placé brut à l'offset 54 (offset/length exacts, padding zéro jusqu'à la fin de la zone pixels)"
    );
    const bundler2 = new SegmentBundler({ jobId: unitId, maxBytes: 1_000_000, maxSegments: 2 });
    bundler2.push("seg_00000.ts", s0);
    const beforeSecond = bundler2.shouldFlush();
    bundler2.push("seg_00001.ts", s1);
    const afterSecond = bundler2.shouldFlush();
    const b1 = bundler2.take();
    check(
      beforeSecond === false && afterSecond === true && b1?.segments.length === 2 && b1.id === "bundle_00000",
      "Bundler ad-site : le nombre maximal de segments par fichier est respecté"
    );
    const rawPlaylist = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:0",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      `#EXT-X-KEY:METHOD=AES-128,URI="/key/${unitId}?k=${unitToken}"`,
      `#EXT-X-MAP:URI="https://exemple.invalid/init.mp4",BYTERANGE="922@0"`,
      "#EXTINF:2.000000,",
      "seg_00000.ts",
      "#EXTINF:2.000000,",
      "seg_00001.ts",
      "#EXT-X-ENDLIST",
      "",
    ].join("\n");
    const entries = [
      { segment: "seg_00000.ts", bundle: b0.id, offset: dataOffset, length: 400 },
      { segment: "seg_00001.ts", bundle: b0.id, offset: secondOffset, length: 350 },
    ];
    const signed1 =
      "https://p16-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/aaa~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51&x-expires=1829907429&x-signature=aaa";
    const signed2 =
      "https://p19-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/bbb~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51&x-expires=1829907429&x-signature=bbb";
    const bundleJob = {
      ...unitJob,
      bundles: [{ id: b0.id, url: signed1, expiresAt: 1829907429000, bytes: b0.bytes }],
      segments: entries,
    };
    const built = buildBundlePlaylist(rawPlaylist, { jobId: unitId, segments: entries });
    check(
      built.startsWith("#EXTM3U\n#EXT-X-VERSION:7\n") &&
        !/EXT-X-MAP/.test(built) &&
        built.includes(`#EXT-X-BYTERANGE:400@${dataOffset}\n${unitId}-bundle_00000.image`) &&
        built.includes(`#EXT-X-BYTERANGE:350@${secondOffset}\n${unitId}-bundle_00000.image`) &&
        !/https?:\/\//.test(built),
      "Playlist bundle : version 7, #EXT-X-BYTERANGE par segment (offsets dans le BMP), même fichier .image réutilisé, aucune URL signée stockée"
    );
    check(
      validateWorkerPlaylist(built, bundleJob) === null &&
        isBundleJob(bundleJob) === true &&
        isBundleJob({ ...unitJob, segments: [{ segment: "seg_00000.ts", webUri: "x" }] }) === false,
      "Validateur strict : playlist bundle acceptée et job reconnu comme bundle ad-site"
    );
    check(
      Boolean(
        validateWorkerPlaylist(
          built.replace(`#EXT-X-BYTERANGE:350@${secondOffset}`, `#EXT-X-BYTERANGE:350@${secondOffset + 1}`),
          bundleJob
        )
      ) &&
        Boolean(validateWorkerPlaylist(built, { ...bundleJob, segments: [entries[0], { ...entries[1], offset: secondOffset - 2 }] })) &&
        Boolean(validateWorkerPlaylist(built.replace(`${unitId}-bundle_00000.image`, "https://evil.example/x.image"), bundleJob)) &&
        Boolean(
          validateWorkerPlaylist(built.replace(`#EXT-X-BYTERANGE:400@${dataOffset}\n`, ""), bundleJob)
        ),
      "Validateur strict : offset altéré, URL externe dans la playlist stockée ou BYTERANGE manquante refusés"
    );
    const keyUri = `/api/public/player/${unitId}/key?t=jeton`;
    const served1 = rewritePlaylist(built, bundleJob, { keyUri, bundleUrls: { [b0.id]: signed1 } });
    const served2 = rewritePlaylist(built, bundleJob, { keyUri, bundleUrls: { [b0.id]: signed2 } });
    check(
      served1.includes(`#EXT-X-BYTERANGE:400@${dataOffset}\n${signed1}`) &&
        served1.includes(`#EXT-X-BYTERANGE:350@${secondOffset}\n${signed1}`) &&
        served1.includes(`#EXT-X-KEY:METHOD=AES-128,URI="${keyUri}"`) &&
        served1.includes("#EXT-X-VERSION:7") &&
        !served1.includes(`${unitId}-bundle_00000.image`),
      "Lecture : le nom interne du bundle devient l'URL ad-site signée, les plages #EXT-X-BYTERANGE restent intactes"
    );
    check(
      served1.replaceAll(signed1, "URL") === served2.replaceAll(signed2, "URL"),
      "Renouvellement de signature : changer l'URL du bundle ne change ni les plages ni la playlist stockée"
    );
    let missingErr = "";
    try {
      rewritePlaylist(built, bundleJob, { keyUri, bundleUrls: {} });
    } catch (err) {
      missingErr = err.message;
    }
    let insecureErr = "";
    try {
      rewritePlaylist(built, bundleJob, { keyUri, bundleUrls: { [b0.id]: "http://insecure.example/x.image" } });
    } catch (err) {
      insecureErr = err.message;
    }
    let externalErr = "";
    try {
      rewritePlaylist(built, bundleJob, { keyUri, bundleUrls: { [b0.id]: "https://evil.example/x.image" } });
    } catch (err) {
      externalErr = err.message;
    }
    check(
      /URL ad-site du bundle absente ou invalide/.test(missingErr) &&
        /URL ad-site du bundle absente ou invalide/.test(insecureErr) &&
        /URL ad-site du bundle absente ou invalide/.test(externalErr),
      "Lecture : URL ad-site absente, non https ou hôte étranger refusée clairement"
    );
    let archiveBundleErr = "";
    try {
      sanitizeArchiveBundles([{ id: b0.id, url: "https://evil.example/x.image", bytes: 10 }], unitId);
    } catch (err) {
      archiveBundleErr = err.message;
    }
    const safeArchiveBundles = sanitizeArchiveBundles(
      [{ id: b0.id, url: signed1, expiresAt: 1829907429000, bytes: b0.bytes, segmentCount: 2 }],
      unitId
    );
    check(
      /Lien média invalide dans l'archive/.test(archiveBundleErr) &&
        !/ad-site|TikTok/i.test(archiveBundleErr) &&
        safeArchiveBundles.length === 1 &&
        safeArchiveBundles[0].url === signed1 &&
        safeArchiveBundles[0].name === `${unitId}-${b0.id}.image`,
      "Archive : URL de bundle ad-site étrangère refusée à la restauration, URL TikTok autorisée conservée"
    );
    const fallbackBundle = buildFallbackPlaylist({ ...bundleJob, duration: 4 });
    check(
      fallbackBundle.includes("#EXT-X-VERSION:7") &&
        fallbackBundle.includes(`#EXT-X-BYTERANGE:400@${dataOffset}`) &&
        fallbackBundle.includes(`#EXT-X-BYTERANGE:350@${secondOffset}`) &&
        validateWorkerPlaylist(fallbackBundle, bundleJob) === null,
      "Playlist reconstruite (reprise, sans master.m3u8) : #EXT-X-BYTERANGE et bundle conservés"
    );
    check(
      adSiteUrlExpiresAt(signed1) === 1829907429000 && adSiteUrlExpiresAt("https://cdn.example/x.image") === 0,
      "Expiration d'un lien ad-site : x-expires lu en millisecondes, 0 si absent"
    );
    const rebuilt = adSiteUrlFromWebUri("ad-site-i18n-sg/202612305d0d1cdbfc34e30b4d7cb938");
    check(
      rebuilt ===
        "https://p16-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/202612305d0d1cdbfc34e30b4d7cb938~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51" &&
        adSiteUrlFromWebUri("../evil") === null &&
        adSiteUrlFromWebUri("javascript:alert(1)") === null &&
        adSiteUrlFromWebUri("") === null,
      "URL ad-site reconstruite depuis web_uri (gabarit et hôte par défaut), web_uri douteux refusé"
    );
    check(
      collectMediaUrlRefreshCandidates([{ id: unitId, status: "done", segments: entries }]).length === 0,
      "Renouvellement 30 min : un contenu en bundles ad-site n'est jamais candidat (aucun appel TikTok inutile)"
    );

    // Mock TikTok : un PNG envoyé sur l'ad-site est accepté puis réencodé en
    // JPEG (bloc privé tkTs et pixels perdus), comme en production.
    const legacySecret = Buffer.from("TKCDNP01-SECRET-PNG-PAYLOAD-" + "X".repeat(300));
    const legacyPng = embedSegment(legacySecret);
    const legacyForm = new FormData();
    legacyForm.append(
      "Filedata",
      new Blob([legacyPng], { type: "image/png" }),
      `${unitId}-legacy.png`
    );
    const legacyUploadRes = await fetch(
      `${MOCK_BASE}/ads/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`,
      { method: "POST", body: legacyForm }
    );
    const legacyJson = await legacyUploadRes.json().catch(() => ({}));
    const legacyUrl = legacyJson?.data?.url || "";
    const legacyGet = legacyUrl
      ? await fetch(legacyUrl.replace("https://mockcdn.tiktok.test", `${MOCK_BASE}/cdn`))
      : null;
    const legacyBytes = legacyGet ? Buffer.from(await legacyGet.arrayBuffer()) : Buffer.alloc(0);
    const stateLegacy = await mockState();
    const legacyFile = stateLegacy.adSiteFiles.find((file) => file.fileName === `${unitId}-legacy.png`);
    check(
      legacyUploadRes.status === 200 &&
        legacyJson.code === 0 &&
        legacyFile?.reencodedFromPng === true &&
        legacyGet?.status === 200 &&
        /image\/jpeg/.test(String(legacyGet.headers.get("content-type") || "")) &&
        legacyBytes.length > 0 &&
        legacyBytes[0] === 0xff &&
        legacyBytes[1] === 0xd8 &&
        legacyBytes.length !== legacyPng.length &&
        !legacyBytes.includes(legacySecret),
      "Mock TikTok comme en production : un PNG valide contenant les segments est réencodé en JPEG, son bloc privé tkTs et ses pixels sont perdus"
    );

    // Mock TikTok : un JPEG valide (même avec commentaires) est recompressé
    // en JPEG fixe, comme en production : ses commentaires et octets d'origine
    // sont perdus.
    const jpegFixture = fs.readFileSync(
      path.join(ROOT, "tests", "full", "fixtures", "tiktok-reencode.jpg")
    );
    const jpegSecret = Buffer.from("VODIX-JPEG-SECRET");
    const jpegComment = Buffer.alloc(4 + jpegSecret.length);
    jpegComment[0] = 0xff;
    jpegComment[1] = 0xfe;
    jpegComment.writeUInt16BE(jpegSecret.length + 2, 2);
    jpegSecret.copy(jpegComment, 4);
    const jpegWithSecret = Buffer.concat([
      jpegFixture.subarray(0, jpegFixture.length - 2),
      jpegComment,
      jpegFixture.subarray(jpegFixture.length - 2),
    ]);
    const jpegForm = new FormData();
    jpegForm.append(
      "Filedata",
      new Blob([jpegWithSecret], { type: "image/jpeg" }),
      `${unitId}-bundle_00000.jpg`
    );
    const jpegUploadRes = await fetch(
      `${MOCK_BASE}/ads/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`,
      { method: "POST", body: jpegForm }
    );
    const jpegJson = await jpegUploadRes.json().catch(() => ({}));
    const jpegUrl = jpegJson?.data?.url || "";
    const jpegGet = jpegUrl
      ? await fetch(jpegUrl.replace("https://mockcdn.tiktok.test", `${MOCK_BASE}/cdn`))
      : null;
    const jpegBytes = jpegGet ? Buffer.from(await jpegGet.arrayBuffer()) : Buffer.alloc(0);
    const stateJpeg = await mockState();
    const jpegFile = stateJpeg.adSiteFiles.find((file) => file.fileName === `${unitId}-bundle_00000.jpg`);
    check(
      jpegUploadRes.status === 200 &&
        jpegJson.code === 0 &&
        jpegFile?.reencoded === true &&
        jpegFile?.reencodedFromPng === false &&
        jpegFile?.reencodedFromJpeg === true &&
        jpegFile?.preserved === false &&
        jpegFile?.sourceFormat === "jpeg" &&
        jpegFile?.format === "jpeg" &&
        jpegFile?.jpeg?.format === "jpeg" &&
        jpegFile?.jpeg?.width === 640 &&
        jpegFile?.jpeg?.height === 640 &&
        jpegGet?.status === 200 &&
        /image\/jpeg/.test(String(jpegGet.headers.get("content-type") || "")) &&
        String(jpegGet.headers.get("imagex-fmt") || "") === "jpeg2jpeg" &&
        jpegBytes.equals(jpegFixture) &&
        jpegBytes.length !== jpegWithSecret.length &&
        !jpegBytes.includes(jpegSecret),
      "Mock TikTok comme en production : un JPEG valide avec commentaires est recompressé en JPEG (commentaires et octets d'origine perdus, imagex-fmt jpeg2jpeg)"
    );

    // Aller-retour réel BMP : upload .bmp image/bmp, lien signé TikTok du même
    // gabarit, fichier conservé octet pour octet, Range 206 fidèle, octets TS
    // exacts aux offsets #EXT-X-BYTERANGE.
    const bmpForm = new FormData();
    bmpForm.append(
      "Filedata",
      new Blob([b0.buffer], { type: "image/bmp" }),
      `${unitId}-bundle_00000.bmp`
    );
    const bmpUploadRes = await fetch(
      `${MOCK_BASE}/ads/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`,
      { method: "POST", body: bmpForm }
    );
    const bmpJson = await bmpUploadRes.json().catch(() => ({}));
    const bmpUrl = bmpJson?.data?.url || "";
    const bmpGet = bmpUrl
      ? await fetch(bmpUrl.replace("https://mockcdn.tiktok.test", `${MOCK_BASE}/cdn`))
      : null;
    const bmpBytes = bmpGet ? Buffer.from(await bmpGet.arrayBuffer()) : Buffer.alloc(0);
    const stateBmp = await mockState();
    const bmpFile = stateBmp.adSiteFiles.find(
      (file) => file.fileName === `${unitId}-bundle_00000.bmp`
    );
    const bmpRange0 = bmpUrl
      ? await readAdSiteRange(bmpUrl, b0.segments[0].offset, b0.segments[0].length)
      : null;
    const bmpRange1 = bmpUrl
      ? await readAdSiteRange(bmpUrl, b0.segments[1].offset, b0.segments[1].length)
      : null;
    check(
      bmpUploadRes.status === 200 &&
        bmpJson.code === 0 &&
        /^https:\/\/mockcdn\.tiktok\.test\/ad-site-i18n-sg\/[0-9a-f]+~tplv-d5opwmad15-ttam-origin\.image\?lk3s=6d71dd51&x-expires=\d+&x-signature=[0-9a-f]+$/.test(
          bmpUrl
        ) &&
        bmpFile?.reencoded === false &&
        bmpFile?.preserved === true &&
        bmpFile?.sourceFormat === "bmp" &&
        bmpFile?.format === "bmp" &&
        bmpFile?.fileType === "image/bmp" &&
        /-bundle_\d{5}\.bmp$/.test(bmpFile?.fileName || "") &&
        bmpFile?.bmp?.width === 3128 &&
        bmpFile?.bmp?.height === smallLayout.height &&
        bmpFile?.bmp?.bpp === 24 &&
        bmpFile?.bmp?.fileSize === b0.bytes &&
        bmpFile?.uploadedBytes === b0.bytes &&
        bmpFile?.uploadedSha256 === bmpFile?.storedSha256 &&
        bmpGet?.status === 200 &&
        String(bmpGet.headers.get("content-type") || "") === "image/bmp" &&
        String(bmpGet.headers.get("imagex-fmt") || "") === "bmp2bmp" &&
        String(bmpGet.headers.get("x-length") || "") === String(b0.bytes) &&
        String(bmpGet.headers.get("access-control-allow-origin") || "") === "*" &&
        bmpBytes.equals(b0.buffer),
      "Aller-retour réel BMP : envoi .bmp image/bmp, lien signé ~tplv-d5opwmad15-ttam-origin.image, fichier servi en image/bmp bmp2bmp identique octet pour octet au BMP envoyé (taille x-length conservée)"
    );
    check(
      bmpRange0?.res.status === 206 &&
        String(bmpRange0.res.headers.get("content-range") || "") ===
          `bytes ${b0.segments[0].offset}-${b0.segments[0].offset + b0.segments[0].length - 1}/${b0.bytes}` &&
        String(bmpRange0.res.headers.get("content-type") || "") === "image/bmp" &&
        bmpRange0.raw.equals(s0) &&
        bmpRange1?.res.status === 206 &&
        bmpRange1.raw.equals(s1) &&
        bmpRange0.raw.equals(b0.buffer.subarray(b0.segments[0].offset, b0.segments[0].offset + 400)) &&
        bmpRange1.raw.equals(b0.buffer.subarray(b0.segments[1].offset, b0.segments[1].offset + 350)),
      "Lecture Range du BMP : réponses 206 avec Content-Range exact, chaque plage #EXT-X-BYTERANGE rend les octets TS identiques au BMP envoyé"
    );

    // Réempoi du cache CDN par uploadAdSiteBundle : GET complet immédiat,
    // vérification octet pour octet, nouvel envoi si le premier BMP est déjà
    // reconverti, échec clair si TikTok reconvertit tous les BMP.
    {
      const savedAds = { ...appConfig.tiktok.adSite };
      const savedHosts = [...(appConfig.tiktok.adSite.cdnHosts || [])];
      const hadMockHost = savedHosts.includes("mockcdn.tiktok.test");
      if (!hadMockHost) appConfig.tiktok.adSite.cdnHosts.push("mockcdn.tiktok.test");
      const savedFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const rawUrl = typeof input === "string" ? input : input?.url || String(input);
        if (rawUrl.startsWith("https://mockcdn.tiktok.test/")) {
          return savedFetch(rawUrl.replace("https://mockcdn.tiktok.test", `${MOCK_BASE}/cdn`), init);
        }
        return savedFetch(input, init);
      };
      try {
        appConfig.tiktok.adSite.uploadUrl = `${MOCK_BASE}/ads/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`;
        appConfig.tiktok.adSite.cookie = "csrftoken=test-warm";
        appConfig.tiktok.adSite.csrfToken = "test-warm";
        appConfig.tiktok.adSite.origin = "https://ads.tiktok.com";
        appConfig.tiktok.adSite.referer =
          "https://ads.tiktok.com/i18n/creative-library/own/image?aadvid=7721009989862866996";
        appConfig.tiktok.adSite.advertiserId = "7721009989862866996";
        appConfig.tiktok.adSite.accessToken = "";
        appConfig.tiktok.adSite.fileField = "Filedata";
        await mockConfig({ adSiteReencodeBmp: false, adSiteReencodeBmpOnce: false });
        const beforeWarm = await mockState();
        const warmed = await uploadAdSiteBundle(b0.buffer, `${unitId}-warm.image`);
        const afterWarm = await mockState();
        const warmFile = afterWarm.adSiteFiles.find(
          (file) => file.fileName === `${unitId}-warm.bmp`
        );
        check(
          warmed?.warmed === true &&
            /^https:\/\/mockcdn\.tiktok\.test\/ad-site-i18n-sg\//.test(warmed.url || "") &&
            warmFile?.sourceFormat === "bmp" &&
            warmFile?.format === "bmp" &&
            warmFile?.preserved === true &&
            afterWarm.hits.adSiteUpload === beforeWarm.hits.adSiteUpload + 1 &&
            afterWarm.hits.adSiteFull === beforeWarm.hits.adSiteFull + 1,
          "Réempoi ad-site : chaque bundle BMP est relu en entier juste après l'envoi (GET complet, bmp2bmp, octets identiques) pour le fixer dans le cache CDN"
        );

        await mockConfig({ adSiteReencodeBmp: false, adSiteReencodeBmpOnce: true });
        const beforeOnce = await mockState();
        const retried = await uploadAdSiteBundle(b0.buffer, `${unitId}-warm-retry.image`);
        const afterOnce = await mockState();
        const retriedPath = retried?.url
          ? new URL(retried.url).pathname.replace(/^\//, "")
          : "";
        const retriedBmp = afterOnce.adSiteFiles.find(
          (file) => file.path === retriedPath
        );
        check(
          retried?.warmed === true &&
            afterOnce.hits.adSiteUpload >= beforeOnce.hits.adSiteUpload + 2 &&
            afterOnce.adSiteFiles.some(
              (file) =>
                file.fileName === `${unitId}-warm-retry.bmp` &&
                file.sourceFormat === "bmp" &&
                file.format === "jpeg" &&
                file.reencodedFromBmp === true
            ) &&
            afterOnce.adSiteFiles.some(
              (file) =>
                file.fileName === `${unitId}-warm-retry-r2.bmp` &&
                file.sourceFormat === "bmp" &&
                file.format === "bmp" &&
                file.preserved === true
            ) &&
            retriedBmp?.fileName === `${unitId}-warm-retry-r2.bmp` &&
            retriedBmp?.preserved === true,
          "Réempoi ad-site : si TikTok a reconverti le premier BMP en JPEG (bmp2jpeg), un second envoi immédiat est conservé en BMP et utilisé"
        );

        await mockConfig({ adSiteReencodeBmp: true, adSiteReencodeBmpOnce: false });
        const beforeFail = await mockState();
        let warmFail = null;
        try {
          await uploadAdSiteBundle(b0.buffer, `${unitId}-warm-fail.image`);
        } catch (err) {
          warmFail = err;
        }
        const afterFail = await mockState();
        check(
          warmFail?.converted === true &&
            /reconverti|bmp2jpeg/i.test(warmFail.message || "") &&
            afterFail.hits.adSiteUpload >= beforeFail.hits.adSiteUpload + 2,
          "Réempoi ad-site : si TikTok reconvertit tous les BMP, l'envoi échoue clairement après deux essais au lieu d'enregistrer un bundle cassé"
        );
        await mockConfig({ adSiteReencodeBmp: false, adSiteReencodeBmpOnce: false });
      } finally {
        globalThis.fetch = savedFetch;
        appConfig.tiktok.adSite.cdnHosts = savedHosts;
        Object.assign(appConfig.tiktok.adSite, savedAds);
      }
    }

    // Refus réel simulé : un fichier qui n'est ni PNG, JPEG ni BMP envoyé à
    // l'endpoint ad-site reçoit HTTP 200, code 50002 « Le tableau est incomplet. ».
    const badAdSiteForm = new FormData();
    badAdSiteForm.append(
      "Filedata",
      new Blob([crypto.randomBytes(5000)], { type: "image/jpeg" }),
      "bundle_00000.bmp"
    );
    const badAdSiteRes = await fetch(
      `${MOCK_BASE}/ads/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`,
      { method: "POST", body: badAdSiteForm }
    );
    const badAdSiteJson = await badAdSiteRes.json().catch(() => ({}));
    check(
      badAdSiteRes.status === 200 &&
        badAdSiteJson.code === 50002 &&
        badAdSiteJson.msg === "Le tableau est incomplet.",
      "Stockage ad-site simulé : un fichier non image (octets TS bruts) est refusé HTTP 200 code 50002 comme en production"
    );

    // ----- B) Intégration : worker réel + stockage ad-site simulé + lecture par morceaux -----
    const adsiteSample = path.join(FULL_DIR, "sample-adsite.mp4");
    const genAds = spawnSync(
      FFMPEG,
      [
        "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=440",
        "-t", "6", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-keyint_min", "15",
        "-sc_threshold", "0", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart",
        adsiteSample,
      ],
      { encoding: "utf8" }
    );
    check(genAds.status === 0 && fs.existsSync(adsiteSample), "Vidéo de test de 6 s générée pour le regroupement ad-site (segments de plusieurs tranches)");
    await mockCall("/__mock/reset", { method: "POST", json: {} });
    const DIR29 = path.join(FULL_DIR, "run29");
    const DIR29_WORKER = path.join(FULL_DIR, "worker29");
    fs.rmSync(DIR29, { recursive: true, force: true });
    fs.rmSync(DIR29_WORKER, { recursive: true, force: true });
    fs.mkdirSync(DIR29, { recursive: true });
    fs.mkdirSync(DIR29_WORKER, { recursive: true });
    const adsiteEnv = {
      TIKTOK_ADSITE_UPLOAD_URL:
        "https://ads.tiktok.com/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0",
      TIKTOK_ADSITE_COOKIE: "sessionid_ads=adsite-session; sid_tt_ads=adsite-sid; csrftoken=adsitecsrf",
      // TIKTOK_ADSITE_CSRF_TOKEN volontairement absent : lu dans le cookie csrftoken.
      TIKTOK_ADSITE_ADVERTISER_ID: "7721009989862866996",
      TIKTOK_ADSITE_CDN_HOSTS: "mockcdn.tiktok.test",
      TIKTOK_ADSITE_BUNDLE_SEGMENTS: "2",
      TIKTOK_ADSITE_BUNDLE_MB: "1",
    };
    let server29 = null;
    let worker29 = null;
    try {
      server29 = await startServer(DIR29, 3334, adsiteEnv);
      let admin29 = makeClient(server29.base);
      const anon29 = makeClient(server29.base);
      eq((await admin29.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur ad-site");
      const w29 = await admin29.request("POST", "/api/workers", { json: { name: "Worker ad-site", concurrency: 1 } });
      const token29 = w29.data?.token || "";
      const workerId29 = w29.data?.worker?.id || "";
      check(w29.status === 201 && Boolean(token29), "Worker créé pour le mode ad-site");
      worker29 = await startWorkerProcess(DIR29_WORKER, {
        WORKER_SERVER_URL: server29.base,
        WORKER_TOKEN: token29,
        WORKER_NAME: "Worker ad-site",
        WORKER_CONCURRENCY: "1",
        WORKER_POLL_MS: "150",
        WORKER_HEARTBEAT_MS: "400",
      });
      await waitFor(
        async () => {
          const view = (await admin29.request("GET", "/api/workers")).data?.workers?.find((w) => w.id === workerId29);
          return view?.online;
        },
        10_000,
        "connexion du worker ad-site"
      );

      const job29 = await uploadMedia(admin29, server29.base, adsiteSample, "Film ad-site.mp4", 1);
      const id29 = job29.id;
      const j29 = job29.job;
      const state29 = await mockState();
      const layout29 = bundleBmpLayout(1024 * 1024);
      check(
        j29.status === "done" &&
          j29.segmentsTotal >= 2 &&
          j29.workerName === "Worker ad-site" &&
          j29.encodeMode === "copy" &&
          /Copié sans perte/.test(j29.encodeLabel || ""),
        `Job ad-site terminé par le worker (${j29.segmentsTotal} segments, copie sans perte annoncée par le worker)`
      );
      check(
        state29.hits.adSiteUpload >= 1 &&
          state29.hits.adSiteUpload < j29.segmentsTotal &&
          state29.adSiteFiles.length === state29.hits.adSiteUpload,
        `Regroupement ad-site : ${state29.hits.adSiteUpload} fichier(s) .bmp envoyé(s) pour ${j29.segmentsTotal} segment(s)`
      );
      check(
        state29.hits.imageUpload === 0 &&
          state29.hits.imageCreate === 0 &&
          state29.hits.adSiteCreate === 0 &&
          state29.hits.adSiteRange === 0,
        "Mode ad-site : aucune image de la bibliothèque Creative envoyée, aucun appel /create, aucun téléchargement complet du bundle"
      );
      check(
        state29.adSiteFiles.every(
          (file) =>
            file.size > 0 &&
            file.uploadedBytes === file.size &&
            file.uploadedSha256 === file.storedSha256 &&
            file.reencoded === false &&
            file.reencodedFromPng === false &&
            file.preserved === true &&
            file.sourceFormat === "bmp" &&
            file.format === "bmp" &&
            file.field === "Filedata" &&
            file.fileType === "image/bmp" &&
            /-bundle_\d{5}\.bmp$/.test(file.fileName) &&
            file.bmp?.format === "bmp" &&
            file.bmp?.width === 3128 &&
            file.bmp?.height === layout29.height &&
            file.bmp?.height === 111 &&
            file.bmp?.bpp === 24 &&
            file.bmp?.dataOffset === 54 &&
            file.bmp?.fileSize === file.size &&
            !file.jpeg &&
            file.csrf === "adsitecsrf" &&
            file.origin === "https://ads.tiktok.com" &&
            file.referer ===
              "https://ads.tiktok.com/i18n/creative-library/own/image?aadvid=7721009989862866996" &&
            /sessionid_ads=adsite-session/.test(file.cookie) &&
            file.aadvid === "7721009989862866996"
        ),
        "Envoi ad-site réel : Filedata .bmp image/bmp valide (BMP 24 bits 3128×111 avec zone pixels), conservé octet pour octet par TikTok (bmp2bmp), x-csrftoken lu dans le cookie, origin/referer/cookie ads et aadvid transmis"
      );
      check(
        state29.hits.adSiteInvalid === 0,
        "Envoi ad-site : aucun bundle refusé par la validation image simulée (code 50002)"
      );
      const dir29 = path.join(DIR29, "outputs", id29);
      const disk29 = JSON.parse(fs.readFileSync(path.join(dir29, "job.json"), "utf8"));
      check(
        Array.isArray(disk29.bundles) &&
          disk29.bundles.length === state29.hits.adSiteUpload &&
          disk29.bundles.every(
            (bundle) =>
              /^bundle_\d{5}$/.test(bundle.id) &&
              /^https:\/\/mockcdn\.tiktok\.test\/ad-site-i18n-sg\/.*~tplv-d5opwmad15-ttam-origin\.image\?/.test(bundle.url) &&
              bundle.expiresAt > Date.now() + 300 * 86_400_000 &&
              bundle.bytes === layout29.fileBytes &&
              bundle.bytes > BUNDLE_BMP_HEADER_BYTES &&
              bundle.bytes ===
                state29.adSiteFiles.find((file) => new RegExp(`${bundle.id}\\.bmp$`).test(file.fileName))?.size &&
              bundle.segmentCount >= 1
          ),
        "job.json : bundles ad-site avec URL signée (~1 an), expiration et taille du BMP envoyé (en-tête 54 o + zone pixels bourrée)"
      );
      const segmentsByBundle29 = new Map();
      for (const segment of disk29.segments || []) {
        if (!segmentsByBundle29.has(segment.bundle)) segmentsByBundle29.set(segment.bundle, []);
        segmentsByBundle29.get(segment.bundle).push(segment);
      }
      const segmentsContiguous29 = [...segmentsByBundle29.values()].every((group) => {
        const sorted = [...group].sort((a, b) => a.offset - b.offset);
        let expected = BUNDLE_BMP_DATA_OFFSET;
        for (const segment of sorted) {
          if (segment.offset !== expected) return false;
          expected += segment.length;
        }
        const bundle = disk29.bundles.find((entry) => entry.id === sorted[0].bundle);
        return Boolean(bundle) && expected > BUNDLE_BMP_DATA_OFFSET && expected <= bundle.bytes;
      });
      check(
        disk29.storage === "adsite" &&
          disk29.segments.length === j29.segmentsTotal &&
          disk29.segments.every(
            (segment) =>
              segment.storage === "adsite" &&
              /^bundle_\d{5}$/.test(segment.bundle) &&
              !segment.webUri &&
              Number.isInteger(segment.offset) &&
              segment.offset >= BUNDLE_BMP_DATA_OFFSET &&
              Number.isInteger(segment.length) &&
              segment.length > 0
          ) &&
          segmentsByBundle29.size === disk29.bundles.length &&
          segmentsContiguous29 &&
          disk29.segments.find((segment) => segment.bundle === disk29.bundles[0].id)?.offset ===
            BUNDLE_BMP_DATA_OFFSET,
        "job.json : segments rangés en plages dans le BMP (storage adsite, bundle, offsets absolus contigus depuis l'offset 54, length = octets TS), aucun webUri Creative"
      );
      const stored29 = fs.readFileSync(path.join(dir29, "master.m3u8"), "utf8");
      check(
        stored29.includes("#EXT-X-BYTERANGE:") &&
          stored29.includes("#EXT-X-VERSION:7") &&
          stored29.includes(`${id29}-bundle_`) &&
          !/https?:\/\//.test(stored29),
        "Playlist stockée : #EXT-X-BYTERANGE et noms internes des bundles, jamais l'URL signée"
      );
      const workerLogs29 = worker29.logs.join("");
      check(/bundle ad-site/.test(workerLogs29), "Worker : journal d'envoi des bundles ad-site présent");

      // Lecture publique : playlist réécrite avec les URLs signées, puis lecture
      // par morceaux (Range) et déchiffrement AES de chaque plage.
      const contents29 = await admin29.request("GET", "/api/contents");
      const content29 = contents29.data?.contents?.find((content) => content.id === id29);
      const link29 = content29?.publicPlayerUrl || "";
      const share29 = new URL(link29, "http://x/").searchParams.get("t") || "";
      check(
        link29.startsWith(`/player.html?job=${id29}&t=`),
        "Lien public stable créé pour le média ad-site"
      );
      const open29 = await openPublicPlayer(anon29, id29, share29);
      check(
        open29.res.status === 200 && open29.play?.state === "ready" && Boolean(open29.play?.token),
        "Player public : média ad-site prêt avec jeton éphémère"
      );
      const playToken29 = open29.play?.token || "";
      const served29 = await anon29.request(
        "GET",
        `/api/public/player/${id29}/master.m3u8?t=${encodeURIComponent(playToken29)}`
      );
      const servedText29 = String(served29.data || "");
      const servedUrls29 = [...new Set(cdnSegmentUrls(servedText29))];
      check(
        served29.status === 200 &&
          String(served29.headers.get("cache-control") || "").includes("no-store") &&
          servedText29.includes("#EXT-X-BYTERANGE:") &&
          servedText29.includes("#EXT-X-VERSION:7") &&
          servedText29.includes(`#EXT-X-KEY:METHOD=AES-128,URI="/api/public/player/${id29}/key?t=${encodeURIComponent(playToken29)}"`) &&
          servedUrls29.length === disk29.bundles.length &&
          servedUrls29.every((url) =>
            /^https:\/\/mockcdn\.tiktok\.test\/ad-site-i18n-sg\/.*~tplv-d5opwmad15-ttam-origin\.image\?lk3s=6d71dd51&x-expires=\d+&x-signature=/.test(url)
          ),
        "Playlist publique : URLs ad-site signées (~1 an), #EXT-X-BYTERANGE et clé éphémère, aucun nom interne"
      );
      const rangeLines29 = [];
      const plines29 = servedText29.split("\n");
      for (let i = 0; i < plines29.length; i++) {
        const match = /^#EXT-X-BYTERANGE:(\d+)@(\d+)$/.exec(plines29[i] || "");
        if (match) {
          rangeLines29.push({
            length: Number(match[1]),
            offset: Number(match[2]),
            url: plines29[i + 1] || "",
          });
        }
      }
      check(
        rangeLines29.length === j29.segmentsTotal &&
          rangeLines29.every((range) => range.url.startsWith("https://mockcdn.tiktok.test/")),
        "Playlist publique : une plage #EXT-X-BYTERANGE par segment, toutes sur les fichiers ad-site signés"
      );
      const publicKey29 = await anon29.request(
        "GET",
        `/api/public/player/${id29}/key?t=${encodeURIComponent(playToken29)}`
      );
      let rangesOk29 = rangeLines29.length > 0 && publicKey29.status === 200 && Buffer.isBuffer(publicKey29.data) && publicKey29.data.length === 16;
      let rangesHeadersOk29 = true;
      const rangePieces29 = [];
      const decryptedSegments29 = [];
      for (let i = 0; i < rangeLines29.length && rangesOk29; i++) {
        const range = rangeLines29[i];
        const responseRange = await readAdSiteRange(range.url, range.offset, range.length);
        const parsedRangeUrl = new URL(range.url);
        const filePath = parsedRangeUrl.pathname.replace(/^\//, "");
        const fileMeta = state29.adSiteFiles.find((file) => file.path === filePath);
        if (
          responseRange.res.status !== 206 ||
          responseRange.raw.length !== range.length ||
          !fileMeta ||
          String(responseRange.res.headers.get("content-type") || "") !== "image/bmp" ||
          String(responseRange.res.headers.get("imagex-fmt") || "") !== "bmp2bmp" ||
          String(responseRange.res.headers.get("x-length") || "") !== String(fileMeta.size) ||
          String(responseRange.res.headers.get("content-range") || "") !==
            `bytes ${range.offset}-${range.offset + range.length - 1}/${fileMeta.size}`
        ) {
          rangesOk29 = false;
          rangesHeadersOk29 = false;
          break;
        }
        rangePieces29.push({ path: filePath, offset: range.offset, length: range.length, raw: responseRange.raw });
        try {
          const iv = Buffer.alloc(16);
          iv.writeUInt32BE(i, 12);
          const decipher = crypto.createDecipheriv("aes-128-cbc", publicKey29.data, iv);
          const ts = Buffer.concat([decipher.update(responseRange.raw), decipher.final()]);
          if (ts.length < 100 || ts[0] !== 0x47) rangesOk29 = false;
          else decryptedSegments29.push(ts);
        } catch {
          rangesOk29 = false;
        }
      }
      const stateAfterRanges29 = await mockState();
      check(
        rangesOk29 &&
          rangesHeadersOk29 &&
          stateAfterRanges29.hits.adSiteRange >= rangeLines29.length &&
          stateAfterRanges29.hits.adSiteFull === state29.hits.adSiteFull,
        `Lecture par morceaux : ${stateAfterRanges29.hits.adSiteRange} requêtes Range 206 image/bmp (bmp2bmp, Content-Range exact, x-length) sur le CDN ad-site, chaque plage donne un flux TS valide (AES déchiffré), aucun téléchargement complet pendant la lecture (le réempoi post-envoi est compté avant)`
      );
      // Un fichier ad-site complet est bien un BMP valide : octets identiques au
      // BMP envoyé (hash upload == hash stocké) et chaque plage Range est égale
      // à la tranche correspondante du BMP téléchargé.
      const storedBundles29 = [];
      const storedByPath29 = new Map();
      for (const file of state29.adSiteFiles) {
        const fullRes = await fetch(`${MOCK_BASE}/cdn/${file.path}`);
        const fullBytes = Buffer.from(await fullRes.arrayBuffer());
        storedBundles29.push(fullBytes);
        storedByPath29.set(file.path, fullBytes);
        if (String(fullRes.headers.get("content-type") || "") !== "image/bmp") rangesOk29 = false;
      }
      const piecesMatchBmp29 =
        rangePieces29.length === rangeLines29.length &&
        rangePieces29.every((piece) => {
          const full = storedByPath29.get(piece.path);
          return Boolean(full) && piece.raw.equals(full.subarray(piece.offset, piece.offset + piece.length));
        });
      const parsedBundles29 = storedBundles29.map((bytes) => inspectAdSiteBundleBmp(bytes));
      const firstStoredBmpPath = path.join(DIR29, "bundle-stored-check.bmp");
      if (storedBundles29[0]) fs.writeFileSync(firstStoredBmpPath, storedBundles29[0]);
      const ffprobeStored29 = storedBundles29[0]
        ? spawnSync(FFMPEG, ["-v", "error", "-i", firstStoredBmpPath, "-f", "null", "-"], { encoding: "utf8" })
        : { status: 1, stderr: "absent" };
      const reassembledTsPath29 = path.join(DIR29, "decrypted-segments.ts");
      if (decryptedSegments29.length === j29.segmentsTotal) {
        // FFmpeg 7 plante sur le premier bloc SDT/PAT/PMT d'un TS reconstitué :
        // on retire les paquets PSI de tête de chaque segment, les paquets
        // vidéo/audio (et les PSI suivants) restent intacts.
        const cleaned = decryptedSegments29.map((ts) => {
          let offset = 0;
          while (offset + 188 <= ts.length && ts[offset] === 0x47) {
            const pid = ((ts[offset + 1] & 0x1f) << 8) | ts[offset + 2];
            if (pid === 0 || pid === 17 || pid === 4096) offset += 188;
            else break;
          }
          return ts.subarray(offset);
        });
        fs.writeFileSync(reassembledTsPath29, Buffer.concat(cleaned));
      }
      const sourceVideoHash29 = ffmpegDecodedVideoHash(adsiteSample);
      const tsVideoHash29 = fs.existsSync(reassembledTsPath29)
        ? ffmpegDecodedVideoHash(reassembledTsPath29)
        : null;
      check(
        parsedBundles29.length === disk29.bundles.length &&
          parsedBundles29.every(
            (info) =>
              info.valid &&
              info.startsBm &&
              info.width === 3128 &&
              info.height === layout29.height &&
              info.bpp === 24 &&
              info.dataOffset === 54 &&
              info.fileSize === layout29.fileBytes
          ) &&
          ffprobeStored29.status === 0 &&
          piecesMatchBmp29 &&
          state29.adSiteFiles.every(
            (file) => file.preserved === true && file.uploadedSha256 === file.storedSha256
          ),
        "Fichiers ad-site stockés : vrais BMP 24 bits (3128×111, zone pixels bourrée, décodage FFmpeg), hash upload = hash stocké, chaque plage Range est identique au BMP téléchargé"
      );
      check(
        decryptedSegments29.length === j29.segmentsTotal &&
          Boolean(sourceVideoHash29) &&
          tsVideoHash29 === sourceVideoHash29,
        "TS de bout en bout : les segments déchiffrés depuis les plages Range du BMP décodés par FFmpeg donnent exactement les mêmes trames vidéo que la source"
      );

      // Reconstruction après corruption de la playlist stockée.
      fs.writeFileSync(path.join(dir29, "master.m3u8"), "error code: 502\n", { mode: 0o600 });
      const repair29 = await admin29.request("POST", `/api/contents/${id29}/repair-playlist`);
      const repairedDisk29 = fs.readFileSync(path.join(dir29, "master.m3u8"), "utf8");
      const open29b = await openPublicPlayer(anon29, id29, share29);
      const servedAfterRepair29 = await anon29.request(
        "GET",
        `/api/public/player/${id29}/master.m3u8?t=${encodeURIComponent(open29b.play?.token || "")}`
      );
      const repairedServedText29 = String(servedAfterRepair29.data || "");
      check(
        repair29.status === 200 &&
          repair29.data?.repaired === true &&
          repairedDisk29.includes("#EXT-X-BYTERANGE:") &&
          !/https?:\/\//.test(repairedDisk29) &&
          servedAfterRepair29.status === 200 &&
          repairedServedText29.includes("https://mockcdn.tiktok.test/ad-site-i18n-sg/") &&
          (repairedServedText29.match(/#EXT-X-BYTERANGE:/g) || []).length === j29.segmentsTotal,
        "Playlist corrompue : reconstruction en playlist bundle valide (#EXT-X-BYTERANGE conservés) et lecture à nouveau possible"
      );
      // Expiration : lien signé déjà expiré → 422 clair, jamais de playlist morte.
      await mockConfig({ adSiteExpiresSeconds: -120 });
      const jobExp = await uploadMedia(admin29, server29.base, adsiteSample, "Film ad-site expiré.mp4", 1);
      const contentsExp = await admin29.request("GET", "/api/contents");
      const contentExp = contentsExp.data?.contents?.find((content) => content.id === jobExp.id);
      const shareExp = new URL(contentExp?.publicPlayerUrl || "/", "http://x/").searchParams.get("t") || "";
      const openExp = await openPublicPlayer(anon29, jobExp.id, shareExp);
      const servedExp = await anon29.request(
        "GET",
        `/api/public/player/${jobExp.id}/master.m3u8?t=${encodeURIComponent(openExp.play?.token || shareExp)}`
      );
      check(
        jobExp.job.status === "done" &&
          servedExp.status === 422 &&
          servedExp.data?.code === "ADSITE_URL_EXPIRED" &&
          /Impossible de préparer la vidéo pour le moment/.test(servedExp.data?.error || "") &&
          !/ad-site|TikTok|expiré/i.test(servedExp.data?.error || "") &&
          String(servedExp.headers.get("cache-control") || "").includes("no-store"),
        "Lien ad-site expiré : erreur 422 JSON claire (ADSITE_URL_EXPIRED), pas de playlist morte servie"
      );
      await mockConfig({ adSiteExpiresSeconds: 365 * 24 * 3600 });

      // Réponse d'envoi sans data.url : l'URL est reconstruite depuis
      // data.image_info.web_uri (hôte autorisé, gabarit ad-site).
      await mockConfig({ adSiteOmitUrl: true });
      const jobNoUrl = await uploadMedia(admin29, server29.base, adsiteSample, "Film ad-site sans url.mp4", 1);
      const diskNoUrl = JSON.parse(
        fs.readFileSync(path.join(DIR29, "outputs", jobNoUrl.id, "job.json"), "utf8")
      );
      const contentsNoUrl = await admin29.request("GET", "/api/contents");
      const contentNoUrl = contentsNoUrl.data?.contents?.find((content) => content.id === jobNoUrl.id);
      const shareNoUrl =
        new URL(contentNoUrl?.publicPlayerUrl || "/", "http://x/").searchParams.get("t") || "";
      const openNoUrl = await openPublicPlayer(anon29, jobNoUrl.id, shareNoUrl);
      const servedNoUrl = await anon29.request(
        "GET",
        `/api/public/player/${jobNoUrl.id}/master.m3u8?t=${encodeURIComponent(openNoUrl.play?.token || shareNoUrl)}`
      );
      const servedNoUrlText = String(servedNoUrl.data || "");
      check(
        jobNoUrl.job.status === "done" &&
          Array.isArray(diskNoUrl.bundles) &&
          diskNoUrl.bundles.length >= 1 &&
          diskNoUrl.bundles.every(
            (bundle) =>
              /^https:\/\/mockcdn\.tiktok\.test\/ad-site-i18n-sg\/[0-9a-f]+~tplv-d5opwmad15-ttam-origin\.image\?lk3s=6d71dd51$/.test(
                bundle.url
              ) && bundle.expiresAt === 0
          ) &&
          servedNoUrl.status === 200 &&
          servedNoUrlText.includes("#EXT-X-BYTERANGE:") &&
          servedNoUrlText.includes(
            "https://mockcdn.tiktok.test/ad-site-i18n-sg/"
          ),
        "Réponse sans data.url : URL reconstruite depuis image_info.web_uri (gabarit ad-site), playlist BYTERANGE lisible"
      );
      await mockConfig({ adSiteOmitUrl: false });

      // Renouvellement de signature : mise à jour de job.bundles (sans toucher à
      // la playlist stockée) puis redémarrage → la playlist publique sert les
      // nouvelles URLs avec les mêmes plages BYTERANGE.
      await stopProcess(worker29?.child);
      worker29 = null;
      await stopServer(server29);
      const jobPath29 = path.join(dir29, "job.json");
      const diskRenew29 = JSON.parse(fs.readFileSync(jobPath29, "utf8"));
      const renewedExpires29 = Date.now() + 200 * 86_400_000;
      diskRenew29.bundles = diskRenew29.bundles.map((bundle, index) => ({
        ...bundle,
        url: bundle.url.replace(/x-signature=[^&]+/, `x-signature=renouvele${index}`),
        expiresAt: renewedExpires29,
      }));
      fs.writeFileSync(jobPath29, JSON.stringify(diskRenew29, null, 2), { mode: 0o600 });
      const storedBeforeServe29 = fs.readFileSync(path.join(dir29, "master.m3u8"), "utf8");
      server29 = await startServer(DIR29, 3334, adsiteEnv);
      admin29 = makeClient(server29.base);
      eq((await admin29.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur ad-site redémarré");
      const anon29r = makeClient(server29.base);
      const contentsRenew29 = await admin29.request("GET", "/api/contents");
      const contentRenew29 = contentsRenew29.data?.contents?.find((content) => content.id === id29);
      const shareRenew29 =
        new URL(contentRenew29?.publicPlayerUrl || "/", "http://x/").searchParams.get("t") || share29;
      const openRenew29 = await openPublicPlayer(anon29r, id29, shareRenew29);
      const servedRenew29 = await anon29r.request(
        "GET",
        `/api/public/player/${id29}/master.m3u8?t=${encodeURIComponent(openRenew29.play?.token || "")}`
      );
      const servedRenewText29 = String(servedRenew29.data || "");
      const renewedUrls29 = cdnSegmentUrls(servedRenewText29);
      check(
        servedRenew29.status === 200 &&
          renewedUrls29.length === j29.segmentsTotal &&
          renewedUrls29.every((url) => /x-signature=renouvele\d+/.test(url)) &&
          servedRenewText29.replace(/https:\/\/[^\n]+/g, "URL").replace(/key\?t=[^"]+/g, "key?t=TOKEN") ===
            repairedServedText29.replace(/https:\/\/[^\n]+/g, "URL").replace(/key\?t=[^"]+/g, "key?t=TOKEN") &&
          fs.readFileSync(path.join(dir29, "master.m3u8"), "utf8") === storedBeforeServe29,
        "Renouvellement des liens : la playlist publique suit job.bundles (nouvelles signatures), plages et playlist stockée inchangées"
      );
      const dir29After = path.join(dir29, "master.m3u8");
      check(
        fs.existsSync(dir29After) &&
          !fs.existsSync(path.join(DIR29, "outputs", id29, "source")) &&
          !fs.existsSync(path.join(DIR29_WORKER, "outputs", id29)),
        "Mode ad-site : aucune copie locale des images ou de la vidéo source conservée"
      );
      const logs29 = `${server29.logs.join("")}\n${workerLogs29}`;
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(logs29) &&
          !logs29.includes(unitToken) &&
          !logs29.includes("adsite-session"),
        "Journaux ad-site : aucune erreur non gérée, aucun jeton ni cookie ad-site en clair"
      );
    } finally {
      await stopProcess(worker29?.child);
      await stopServer(server29);
      await mockConfig({ adSiteExpiresSeconds: 365 * 24 * 3600 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z-hf. Stockage Hugging Face : segments chiffrés neutres, proxy de lecture, refus sans jeton");
  {
    const HF_MOCK_TOKEN = "hf_mock_token_test_0123456789";
    const savedHfConfig = { token: appConfig.hf?.token, repo: appConfig.hf?.repo };
    const savedFetch2 = globalThis.fetch;
    let serverHf = null;
    let workerHf = null;
    let serverHfLocal = null;
    const hfFetch = (input, init) => {
      let url = "";
      if (typeof input === "string") url = input;
      else if (input instanceof URL) url = input.href;
      else if (input && typeof input.url === "string") url = input.url;
      if (url.startsWith("https://huggingface.co")) {
        return savedFetch2(`${MOCK_BASE}/hf${url.slice("https://huggingface.co".length)}`, init);
      }
      return savedFetch2(input, init);
    };
    try {
      // ----- A) Adaptateur : chemins neutres, refus sans jeton, envoi, repli LFS, lecture -----
      const unitPaths = Array.from({ length: 40 }, () => newHfSegmentPath());
      check(
        unitPaths.every((value) => HF_PATH_RE.test(value) && isHfPath(value)) &&
          new Set(unitPaths).size === unitPaths.length &&
          unitPaths.every((value) => !/seg_|\.ts$|\.mp4$|\.m3u8$|video|film|test10m/i.test(value)) &&
          HF_DEFAULT_REPO === "snapttkk/tk-cdn",
        "Adaptateur HF : chemins aléatoires neutres d/<16 hex>/<32 hex>.bin, uniques, sans .ts/.mp4 ni titre, dépôt par défaut snapttkk/tk-cdn"
      );
      check(
        !isHfPath("d/abc/def.bin") &&
          !isHfPath("videos/test10m.mp4") &&
          !isHfPath("../d/0123456789abcdef/0123456789abcdef0123456789abcdef.bin") &&
          !isHfPath("d/0123456789abcdef/0123456789abcdef0123456789abcdef.ts") &&
          isHfSegment({ storage: "hf", hfPath: unitPaths[0] }) &&
          !isHfSegment({ storage: "hf", hfPath: "seg_00000.ts" }) &&
          !isHfSegment({ storage: "adsite", hfPath: unitPaths[0] }),
        "Adaptateur HF : seuls les chemins neutres d/<hex>/<hex>.bin sont acceptés ; un segment HF exige storage hf + chemin valide"
      );
      appConfig.hf = { token: "", repo: "snapttkk/tk-cdn" };
      let missingUpload = null;
      try {
        await uploadHfSegment(Buffer.from("segment chiffre"), unitPaths[0]);
      } catch (err) {
        missingUpload = err;
      }
      let missingRead = null;
      try {
        await fetchHfSegment(unitPaths[0]);
      } catch (err) {
        missingRead = err;
      }
      check(
        !isHfEnabled() &&
          missingUpload?.hfConfig === true &&
          /HF_TOKEN/.test(missingUpload.message || "") &&
          missingRead?.hfConfig === true &&
          /HF_TOKEN/.test(missingRead.message || ""),
        "Refus si jeton manquant : envoi et lecture HF refusés avec un message clair qui demande HF_TOKEN, stockage HF désactivé"
      );

      appConfig.hf = { token: HF_MOCK_TOKEN, repo: HF_DEFAULT_REPO };
      globalThis.fetch = hfFetch;
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ hfToken: HF_MOCK_TOKEN, hfDirectFail: false, hfUploadFail: false, hfResolveFail: false });
      const segA = crypto.randomBytes(64 * 1024 + 137);
      const hfPathA = newHfSegmentPath();
      const upA = await uploadHfSegment(segA, hfPathA);
      const stateA = await mockState();
      const fileA = stateA.hfFiles.find((file) => file.path === hfPathA);
      const shaA = crypto.createHash("sha256").update(segA).digest("hex");
      check(
        isHfEnabled() &&
          upA.path === hfPathA &&
          upA.mode === "lfs" &&
          upA.bytes === segA.length &&
          stateA.hits.hfUpload === 0 &&
          stateA.hits.hfLfsBatch === 1 &&
          stateA.hits.hfLfsPut === 1 &&
          stateA.hits.hfCommit === 1 &&
          stateA.hits.hfAuthFail === 0 &&
          stateA.hfFiles.length === 1 &&
          fileA?.size === segA.length &&
          fileA?.sha256 === shaA,
        "Envoi HF par git-lfs : lot LFS -> PUT -> commit NDJSON, aucun appel à l'ancien envoi direct, un seul fichier neutre stocké, octets identiques (sha256)"
      );
      const dlA = await fetchHfSegment(hfPathA);
      const dlABuf = Buffer.from(await dlA.arrayBuffer());
      const dlRangeA = await fetchHfSegment(hfPathA, { range: "bytes=100-199" });
      const dlRangeBuf = Buffer.from(await dlRangeA.arrayBuffer());
      const dl416A = await fetchHfSegment(hfPathA, { range: `bytes=${segA.length}-` });
      check(
        dlA.status === 200 &&
          dlABuf.equals(segA) &&
          dlRangeA.status === 206 &&
          dlRangeA.headers.get("content-range") === `bytes 100-199/${segA.length}` &&
          dlRangeBuf.equals(segA.subarray(100, 200)) &&
          dl416A.status === 416,
        "Lecture HF avec le jeton côté serveur : segment complet identique, Range relayé (206 + Content-Range), plage hors limite 416"
      );
      await mockConfig({ hfDirectFail: true });
      const segB = crypto.randomBytes(5000);
      const hfPathB = newHfSegmentPath();
      const upB = await uploadHfSegment(segB, hfPathB);
      const stateB = await mockState();
      const fileB = stateB.hfFiles.find((file) => file.path === hfPathB);
      const shaB = crypto.createHash("sha256").update(segB).digest("hex");
      check(
        upB.mode === "lfs" &&
          stateB.hits.hfUpload === 0 &&
          stateB.hits.hfLfsBatch === 2 &&
          stateB.hits.hfLfsPut === 2 &&
          stateB.hits.hfCommit === 2 &&
          stateB.hits.hfAuthFail === 0 &&
          fileB?.size === segB.length &&
          fileB?.sha256 === shaB,
        "Deuxième envoi HF par git-lfs : compteurs cumulés (2 lots, 2 PUT, 2 commits), toujours aucun appel à l'ancien envoi direct, fichier final identique (sha256)"
      );
      await mockConfig({ hfDirectFail: false });
      await mockConfig({ hfToken: "hf_autre_jeton_simule" });
      let authErr = null;
      try {
        await uploadHfSegment(Buffer.from("segment"), newHfSegmentPath());
      } catch (err) {
        authErr = err;
      }
      let authReadErr = null;
      try {
        await fetchHfSegment(hfPathA);
      } catch (err) {
        authReadErr = err;
      }
      await mockConfig({ hfToken: HF_MOCK_TOKEN });
      let missingSegErr = null;
      try {
        await fetchHfSegment(newHfSegmentPath());
      } catch (err) {
        missingSegErr = err;
      }
      let emptyErr = null;
      try {
        await uploadHfSegment(Buffer.alloc(0), newHfSegmentPath());
      } catch (err) {
        emptyErr = err;
      }
      let badPathErr = null;
      try {
        await uploadHfSegment(Buffer.from("x"), "videos/film.mp4");
      } catch (err) {
        badPathErr = err;
      }
      check(
        authErr?.hfAuth === true &&
          authErr.httpStatus === 401 &&
          /HF_TOKEN/.test(authErr.message || "") &&
          authReadErr?.hfAuth === true &&
          missingSegErr?.hfMissing === true &&
          /vide/i.test(emptyErr?.message || "") &&
          /invalide/i.test(badPathErr?.message || ""),
        "Erreurs HF claires : jeton refusé (401, message HF_TOKEN), segment absent (404), segment vide ou chemin non neutre refusé"
      );

      // Envoi groupé : plusieurs segments en un seul lot LFS et un seul commit
      // NDJSON (plusieurs lignes lfsFile).
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      const batchParts = Array.from({ length: 5 }, (_, i) => ({
        buffer: crypto.randomBytes(8000 + i * 321),
        hfPath: newHfSegmentPath(),
      }));
      const upBatch = await uploadHfSegments(batchParts);
      const stateBatch = await mockState();
      check(
        upBatch.length === batchParts.length &&
          upBatch.every(
            (up, i) =>
              up.mode === "lfs" &&
              up.path === batchParts[i].hfPath &&
              up.bytes === batchParts[i].buffer.length
          ) &&
          stateBatch.hits.hfUpload === 0 &&
          stateBatch.hits.hfLfsBatch === 1 &&
          stateBatch.hits.hfLfsPut === batchParts.length &&
          stateBatch.hits.hfCommit === 1 &&
          stateBatch.hits.hfCommitFiles === batchParts.length &&
          stateBatch.hfFiles.length === batchParts.length &&
          batchParts.every((part) => {
            const file = stateBatch.hfFiles.find((entry) => entry.path === part.hfPath);
            const sha = crypto.createHash("sha256").update(part.buffer).digest("hex");
            return file?.size === part.buffer.length && file?.sha256 === sha;
          }),
        "Envoi groupé HF : 5 segments en un seul lot LFS (5 PUT), un seul commit NDJSON (5 lignes lfsFile), aucun appel direct, octets identiques (sha256)"
      );
      globalThis.fetch = savedFetch2;

      // ----- B) Intégration : worker réel -> HF simulé -> lecture publique par proxy tk-cdn -----
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ hfToken: HF_MOCK_TOKEN, hfDirectFail: false, hfUploadFail: false, hfResolveFail: false });
      const hfSample = path.join(FULL_DIR, "sample-hf.mp4");
      const genHf = spawnSync(
        FFMPEG,
        [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=25",
          "-f", "lavfi", "-i", "sine=frequency=440",
          "-t", "6", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-keyint_min", "15",
          "-sc_threshold", "0", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart",
          hfSample,
        ],
        { encoding: "utf8" }
      );
      const hfNoFast = path.join(FULL_DIR, "sample-hf-nofast.mp4");
      const genHfNoFast = spawnSync(
        FFMPEG,
        [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15",
          "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-keyint_min", "15",
          "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k",
          hfNoFast,
        ],
        { encoding: "utf8" }
      );
      const hfGroupSample = path.join(FULL_DIR, "sample-hf-group.mp4");
      const genHfGroup = spawnSync(
        FFMPEG,
        [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
          "-f", "lavfi", "-i", "sine=frequency=440",
          "-t", "24", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-keyint_min", "25",
          "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k",
          "-movflags", "+faststart",
          hfGroupSample,
        ],
        { encoding: "utf8" }
      );
      check(
        genHf.status === 0 &&
          fs.existsSync(hfSample) &&
          genHfNoFast.status === 0 &&
          fs.existsSync(hfNoFast) &&
          genHfGroup.status === 0 &&
          fs.existsSync(hfGroupSample),
        "Échantillons HF générés : vidéo Fast Start (6 s), vidéo à index final (2 s) et vidéo groupée (24 s)"
      );
      const DIR_HF = path.join(FULL_DIR, "run-hf");
      const DIR_HF_WORKER = path.join(FULL_DIR, "worker-hf");
      const DIR_HF_LOCAL = path.join(FULL_DIR, "run-hf-local");
      fs.rmSync(DIR_HF, { recursive: true, force: true });
      fs.rmSync(DIR_HF_WORKER, { recursive: true, force: true });
      fs.rmSync(DIR_HF_LOCAL, { recursive: true, force: true });
      fs.mkdirSync(DIR_HF, { recursive: true });
      fs.mkdirSync(DIR_HF_WORKER, { recursive: true });
      fs.mkdirSync(DIR_HF_LOCAL, { recursive: true });
      const hfEnv = {
        HF_TOKEN: HF_MOCK_TOKEN,
        HF_REPO: HF_DEFAULT_REPO,
        // ad-site reste configuré pour vérifier que Hugging Face est prioritaire.
        TIKTOK_ADSITE_UPLOAD_URL:
          "https://ads.tiktok.com/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0",
        TIKTOK_ADSITE_COOKIE: "sessionid_ads=adsite-session; sid_tt_ads=adsite-sid; csrftoken=adsitecsrf",
        TIKTOK_ADSITE_ADVERTISER_ID: "7721009989862866996",
        TIKTOK_ADSITE_CDN_HOSTS: "mockcdn.tiktok.test",
        TIKTOK_ADSITE_BUNDLE_SEGMENTS: "2",
        TIKTOK_ADSITE_BUNDLE_MB: "1",
      };
      serverHf = await startServer(DIR_HF, 3360, hfEnv);
      const adminHf = makeClient(serverHf.base);
      const anonHf = makeClient(serverHf.base);
      eq((await adminHf.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur Hugging Face");
      const wHf = await adminHf.request("POST", "/api/workers", { json: { name: "Worker Hugging Face", concurrency: 1 } });
      const tokenW = wHf.data?.token || "";
      const workerIdHf = wHf.data?.worker?.id || "";
      check(wHf.status === 201 && Boolean(tokenW), "Worker créé pour le stockage Hugging Face");
      workerHf = await startWorkerProcess(DIR_HF_WORKER, {
        WORKER_SERVER_URL: serverHf.base,
        WORKER_TOKEN: tokenW,
        WORKER_NAME: "Worker Hugging Face",
        WORKER_CONCURRENCY: "1",
        WORKER_POLL_MS: "150",
        WORKER_HEARTBEAT_MS: "400",
        // HF_TOKEN volontairement absent : le serveur transmet la config HF avec le job.
      });
      await waitFor(
        async () => {
          const view = (await adminHf.request("GET", "/api/workers")).data?.workers?.find((w) => w.id === workerIdHf);
          return view?.online;
        },
        10_000,
        "connexion du worker Hugging Face"
      );
      const jobHf = await uploadMedia(adminHf, serverHf.base, hfSample, "Film secret Hugging Face.mp4", 2);
      const idHf = jobHf.id;
      const jHf = jobHf.job;
      const dirHfOut = path.join(DIR_HF, "outputs", idHf);
      const diskHf = JSON.parse(fs.readFileSync(path.join(dirHfOut, "job.json"), "utf8"));
      const stateHf = await mockState();
      check(
        jHf.status === "done" &&
          jHf.segmentsTotal >= 2 &&
          jHf.workerName === "Worker Hugging Face" &&
          diskHf.storage === "hf" &&
          diskHf.segments.length === jHf.segmentsTotal &&
          diskHf.segments.every(
            (segment) =>
              segment.storage === "hf" &&
              HF_PATH_RE.test(segment.hfPath) &&
              !segment.webUri &&
              !segment.bundle &&
              Number.isInteger(segment.bytes) &&
              segment.bytes > 0 &&
              segment.name === `${idHf}-${String(segment.segment).replace(/\.ts$/, "")}`
          ) &&
          new Set(diskHf.segments.map((segment) => segment.hfPath)).size === diskHf.segments.length &&
          diskHf.segments.every(
            (segment) =>
              !segment.hfPath.includes(idHf) &&
              !/\.ts$|\.mp4$|\.m3u8$|film|secret|video|hugging/i.test(segment.hfPath)
          ),
        "Job Hugging Face terminé par le worker : un fichier par segment chiffré, chemins neutres aléatoires, aucun webUri/bundle"
      );
      const storedHf = fs.readFileSync(path.join(dirHfOut, "master.m3u8"), "utf8");
      check(
        storedHf.startsWith("#EXTM3U") &&
          storedHf.includes("#EXT-X-KEY:METHOD=AES-128") &&
          storedHf.includes("seg_00000.ts") &&
          !/https?:\/\//.test(storedHf) &&
          !storedHf.includes(".bin") &&
          !storedHf.includes("huggingface") &&
          !storedHf.includes("hfPath"),
        "Playlist stockée : HLS standard chiffrée AES-128 (seg_XXXXX.ts), aucune URL ni chemin Hugging Face"
      );
      const totalBytesHf = diskHf.segments.reduce((sum, segment) => sum + segment.bytes, 0);
      check(
        stateHf.hfFiles.length === diskHf.segments.length &&
          stateHf.hfFiles.every(
            (file) => HF_PATH_RE.test(file.path) && !/\.(ts|mp4|m3u8)$/i.test(file.path) && !/film|secret/i.test(file.path)
          ) &&
          diskHf.segments.every((segment) =>
            stateHf.hfFiles.some((file) => file.path === segment.hfPath && file.size === segment.bytes)
          ) &&
          stateHf.hfFiles.reduce((sum, file) => sum + file.size, 0) === totalBytesHf &&
          stateHf.hits.hfUpload === 0 &&
          stateHf.hits.hfLfsBatch === 1 &&
          stateHf.hits.hfLfsPut === diskHf.segments.length &&
          stateHf.hits.hfCommit === 1 &&
          stateHf.hits.hfCommitFiles === diskHf.segments.length &&
          diskHf.segments.length > 1 &&
          stateHf.hits.hfCommit < diskHf.segments.length &&
          stateHf.hits.adSiteUpload === 0 &&
          stateHf.adSiteFiles.length === 0 &&
          stateHf.images.length === 0,
        "Stockage Hugging Face prioritaire sur ad-site : segments regroupés (1 lot LFS, 1 commit NDJSON pour tous les segments, jamais un commit par segment, aucun envoi direct), aucun envoi ad-site ni image Creative"
      );
      const localFilesHf = fs.readdirSync(dirHfOut);
      check(
        localFilesHf.every((name) => !/\.(ts|mp4|bin)$/i.test(name)) &&
          !localFilesHf.includes("source") &&
          !fs.existsSync(path.join(dirHfOut, "source")) &&
          !fs.existsSync(path.join(DIR_HF_WORKER, "outputs", idHf)),
        "Aucune vidéo source ni segment .ts conservé sur le disque : pipeline en flux, un seul fichier par segment sur HF"
      );
      const contentsHf = await adminHf.request("GET", "/api/contents");
      const contentHf = contentsHf.data?.contents?.find((content) => content.id === idHf);
      const shareHf = new URL(contentHf?.publicPlayerUrl || "/", "http://x/").searchParams.get("t") || "";
      const openHf = await openPublicPlayer(anonHf, idHf, shareHf);
      const playTokHf = openHf.play?.token || "";
      check(
        openHf.res.status === 200 && openHf.play?.state === "ready" && Boolean(playTokHf),
        "Player public : média Hugging Face prêt avec jeton éphémère lié à l'IP"
      );
      const servedHf = await anonHf.request(
        "GET",
        `/api/public/player/${idHf}/master.m3u8?t=${encodeURIComponent(playTokHf)}`
      );
      const servedHfText = String(servedHf.data || "");
      const urlsHf = [...new Set(cdnSegmentUrls(servedHfText))];
      const encPlayTokHf = encodeURIComponent(playTokHf);
      check(
        servedHf.status === 200 &&
          String(servedHf.headers.get("cache-control") || "").includes("no-store") &&
          servedHfText.includes(
            `#EXT-X-KEY:METHOD=AES-128,URI="/api/public/player/${idHf}/key?t=${encPlayTokHf}"`
          ) &&
          urlsHf.length === diskHf.segments.length &&
          urlsHf.every((url) => {
            const segName = url.split("/").pop().split("?")[0];
            return (
              /^\/api\/public\/player\/[^/]+\/seg_\d{5}\.ts\?t=/.test(url) &&
              url === `/api/public/player/${idHf}/${segName}?t=${encPlayTokHf}`
            );
          }) &&
          !/huggingface|\.bin|hf_mock|hfPath/i.test(servedHfText),
        "Playlist publique HF : segments et clé pointent uniquement vers tk-cdn avec le jeton éphémère, aucune URL/chemin/jeton Hugging Face"
      );
      const keyHf = await anonHf.request(
        "GET",
        `/api/public/player/${idHf}/key?t=${encodeURIComponent(playTokHf)}`
      );
      check(
        keyHf.status === 200 && Buffer.isBuffer(keyHf.data) && keyHf.data.length === 16,
        "Clé AES-HF servie séparément par /key avec le jeton de lecture éphémère"
      );
      const firstSeg = diskHf.segments[0];
      const firstUrl = urlsHf.find((url) => url.includes(`/${firstSeg.segment}?`)) || "";
      const rangeHf = await anonHf.request("GET", firstUrl, { headers: { Range: "bytes=0-99" } });
      const rangeHeadersHf = JSON.stringify([...rangeHf.headers.entries()]);
      check(
        rangeHf.status === 206 &&
          String(rangeHf.headers.get("content-type") || "") === "video/mp2t" &&
          String(rangeHf.headers.get("cache-control") || "").includes("no-store") &&
          String(rangeHf.headers.get("content-range") || "") === `bytes 0-99/${firstSeg.bytes}` &&
          String(rangeHf.headers.get("x-robots-tag") || "").includes("noindex") &&
          Buffer.isBuffer(rangeHf.data) &&
          rangeHf.data.length === 100 &&
          !/hf_mock|huggingface/i.test(rangeHeadersHf),
        "Proxy de segment HF : Range relayé (206 + Content-Range), video/mp2t, no-store, aucun en-tête Hugging Face"
      );
      let proxyOkHf =
        keyHf.status === 200 && Buffer.isBuffer(keyHf.data) && keyHf.data.length === 16;
      const decHf = [];
      for (let i = 0; i < urlsHf.length && proxyOkHf; i++) {
        const url = urlsHf[i];
        const servedSeg = await anonHf.request("GET", url);
        const storedSeg = diskHf.segments.find((segment) => url.includes(`/${segment.segment}?`));
        if (
          servedSeg.status !== 200 ||
          String(servedSeg.headers.get("content-type") || "") !== "video/mp2t" ||
          String(servedSeg.headers.get("cache-control") || "").includes("no-store") === false ||
          !Buffer.isBuffer(servedSeg.data) ||
          servedSeg.data.length !== storedSeg?.bytes
        ) {
          proxyOkHf = false;
          break;
        }
        try {
          const iv = Buffer.alloc(16);
          iv.writeUInt32BE(i, 12);
          const decipher = crypto.createDecipheriv("aes-128-cbc", keyHf.data, iv);
          const ts = Buffer.concat([decipher.update(servedSeg.data), decipher.final()]);
          if (ts.length < 100 || ts[0] !== 0x47) proxyOkHf = false;
          else decHf.push(ts);
        } catch {
          proxyOkHf = false;
        }
      }
      const afterHfState = await mockState();
      check(
        proxyOkHf &&
          decHf.length === diskHf.segments.length &&
          urlsHf.every((url) => !url.includes("huggingface")) &&
          afterHfState.hits.hfResolve >= diskHf.segments.length + 1 &&
          afterHfState.hits.hfRange >= 1,
        "Lecture publique : chaque segment est lu sur HF par tk-cdn avec le jeton serveur, relayé en flux, déchiffré AES-128 par le lecteur (en-tête TS valide)"
      );
      const hfDecTsPath = path.join(FULL_DIR, "hf-decrypted.ts");
      if (decHf.length === diskHf.segments.length) {
        // Comme pour les bundles ad-site : retire les paquets PSI de tête de
        // chaque segment (FFmpeg 7 plante sur un TS reconstitué sinon).
        const cleanedHf = decHf.map((ts) => {
          let offset = 0;
          while (offset + 188 <= ts.length && ts[offset] === 0x47) {
            const pid = ((ts[offset + 1] & 0x1f) << 8) | ts[offset + 2];
            if (pid === 0 || pid === 17 || pid === 4096) offset += 188;
            else break;
          }
          return ts.subarray(offset);
        });
        fs.writeFileSync(hfDecTsPath, Buffer.concat(cleanedHf));
      }
      const sourceHashHf = ffmpegDecodedVideoHash(hfSample);
      const tsHashHf = ffmpegDecodedVideoHash(hfDecTsPath);
      check(
        Boolean(sourceHashHf) && tsHashHf === sourceHashHf,
        "TS de bout en bout : les segments déchiffrés via le proxy tk-cdn donnent exactement les mêmes trames vidéo que la source"
      );
      const noTokHf = await anonHf.request("GET", `/api/public/player/${idHf}/${firstSeg.segment}`);
      const badTokHf = await anonHf.request(
        "GET",
        `/api/public/player/${idHf}/${firstSeg.segment}?t=jeton-invalide-0123456789`
      );
      const noAuthHls = await anonHf.request("GET", `/hls/${idHf}/${firstSeg.segment}`);
      check(
        [noTokHf.status, badTokHf.status].every((status) => status === 401 || status === 403) &&
          (noAuthHls.status === 401 || noAuthHls.status === 403 || noAuthHls.status === 302),
        "Protection conservée : segment HF refusé sans jeton de lecture ou avec un mauvais jeton, /hls privé refusé sans session"
      );
      const anonHfDirect = await fetch(
        `${MOCK_BASE}/hf/datasets/${HF_DEFAULT_REPO}/resolve/main/${firstSeg.hfPath}`
      );
      check(
        anonHfDirect.status === 401,
        "Dépôt Hugging Face privé (simulé) : un accès anonyme au segment est refusé (401)"
      );
      const jobHfRes = await adminHf.request("GET", `/api/jobs/${idHf}`);
      const logsHf = `${serverHf.logs.join("")}\n${workerHf.logs.join("")}`;
      check(
        !JSON.stringify(contentsHf.data).includes(HF_MOCK_TOKEN) &&
          !JSON.stringify(jobHfRes.data).includes(HF_MOCK_TOKEN) &&
          !openHf.html.includes(HF_MOCK_TOKEN) &&
          !servedHfText.includes(HF_MOCK_TOKEN) &&
          !rangeHeadersHf.includes(HF_MOCK_TOKEN) &&
          !logsHf.includes(HF_MOCK_TOKEN) &&
          !logsHf.includes("adsite-session") &&
          !/Unhandled|ERR_UNHANDLED/i.test(logsHf),
        "Jeton HF jamais exposé : absent des réponses (contenus, job, player, playlist, en-têtes proxy) et des journaux serveur/worker, aucune erreur non gérée"
      );

      // ----- C) Groupe Hugging Face : plusieurs commits pour plusieurs groupes, progression segmentsUploaded -----
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ hfToken: HF_MOCK_TOKEN, hfCommitDelayMs: 500 });
      const groupUp = startUploadRequest(
        adminHf,
        serverHf.base,
        hfGroupSample,
        "Film groupe Hugging Face.mp4",
        2
      );
      let groupResponseAt = 0;
      let groupDoneAt = 0;
      let groupSourceAt202 = null;
      const groupResponsePromise = groupUp.promise.then((result) => {
        groupResponseAt = Date.now();
        try {
          groupSourceAt202 = fs.statSync(path.join(DIR_HF_WORKER, "outputs", groupUp.id, "source")).size;
        } catch {
          groupSourceAt202 = null;
        }
        return result;
      });
      const observedUploaded = [];
      const groupDeadline = Date.now() + 90_000;
      let groupSeenDone = false;
      while (Date.now() < groupDeadline) {
        const res = await adminHf.request("GET", `/api/jobs/${groupUp.id}`);
        const value = Number(res.data?.segmentsUploaded) || 0;
        if (observedUploaded.length === 0 || observedUploaded[observedUploaded.length - 1] !== value) {
          observedUploaded.push(value);
        }
        if (res.data?.status === "done" || res.data?.status === "error") {
          groupSeenDone = true;
          groupDoneAt = Date.now();
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      const groupUpRes = await groupResponsePromise;
      const groupFinal = groupSeenDone
        ? (await adminHf.request("GET", `/api/jobs/${groupUp.id}`)).data
        : await waitJob(adminHf, groupUp.id);
      const diskGroup = JSON.parse(
        fs.readFileSync(path.join(DIR_HF, "outputs", groupUp.id, "job.json"), "utf8")
      );
      const stateGroup = await mockState();
      const groupSegCount = diskGroup.segments.length;
      const expectedGroupCommits = Math.ceil(groupSegCount / 8);
      const observedIntermediate = observedUploaded.some((value) => value > 0 && value < groupSegCount);
      const observedMonotonic = observedUploaded.every(
        (value, index) => index === 0 || value >= observedUploaded[index - 1]
      );
      check(
        groupUpRes.status === 202 &&
          groupFinal?.status === "done" &&
          groupSegCount > 8 &&
          expectedGroupCommits === 2 &&
          Number(groupFinal?.segmentsUploaded) === groupSegCount &&
          stateGroup.hits.hfUpload === 0 &&
          stateGroup.hits.hfLfsBatch === expectedGroupCommits &&
          stateGroup.hits.hfLfsPut === groupSegCount &&
          stateGroup.hits.hfCommit === expectedGroupCommits &&
          stateGroup.hits.hfCommitFiles === groupSegCount &&
          stateGroup.hits.hfCommit < groupSegCount &&
          observedIntermediate &&
          observedMonotonic &&
          observedUploaded[observedUploaded.length - 1] === groupSegCount,
        "Envoi HF groupé par le worker (plus de 8 segments) : un lot LFS et un commit NDJSON par groupe (2 commits pour 2 groupes, jamais un par segment), segmentsUploaded progresse par paliers jusqu'au total"
      );
      check(
        groupResponseAt > 0 &&
          groupDoneAt > 0 &&
          groupResponseAt < groupDoneAt &&
          groupSourceAt202 === fs.statSync(hfGroupSample).size &&
          !fs.existsSync(path.join(DIR_HF, "outputs", groupUp.id, "source")),
        "Réponse 202 rendue dès la source spoolée : avant la fin de la conversion et des commits HF ralentis (500 ms), fichier source complet (taille exacte) sur le disque du worker, job poursuivi jusqu'à done, aucune source sur Wispbyte"
      );
      const groupCommitLog = workerHf.logs.join("");
      check(
        /groupe Hugging Face envoyé \(8 segment\(s\), .*1 commit\)/.test(groupCommitLog) &&
          diskGroup.segments.every((segment) => HF_PATH_RE.test(segment.hfPath)),
        "Journal worker du groupe HF : groupe de 8 segments envoyé en 1 commit, chemins neutres conservés"
      );
      // Reprise après redémarrage logique : la source spoolée est nettoyée à la
      // fin réussie (déjà vérifié ci-dessus : plus de fichier source worker).
      await mockConfig({ hfCommitDelayMs: 0 });

      // Refus Wispbyte : une vidéo MP4 à index final (moov en fin de fichier)
      // ne doit jamais être spoolée sur le disque du serveur en mode HF.
      serverHfLocal = await startServer(DIR_HF_LOCAL, 3361, hfEnv);
      const adminHfLocal = makeClient(serverHfLocal.base);
      eq((await adminHfLocal.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur HF local");
      const noFastId = crypto.randomUUID();
      const noFastForm = new FormData();
      noFastForm.append("seg", "2");
      noFastForm.append("video", new Blob([fs.readFileSync(hfNoFast)], { type: "video/mp4" }), "Index final Wispbyte.mp4");
      const noFastRes = await fetch(`${serverHfLocal.base}/upload?id=${encodeURIComponent(noFastId)}&seg=2`, {
        method: "POST",
        headers: { cookie: adminHfLocal.cookie },
        body: noFastForm,
      });
      const noFastData = await noFastRes.json().catch(() => ({}));
      const noFastDir = path.join(DIR_HF_LOCAL, "outputs", noFastId);
      const noFastNames = fs.existsSync(noFastDir) ? fs.readdirSync(noFastDir) : [];
      let noFastJob = null;
      try {
        noFastJob = JSON.parse(fs.readFileSync(path.join(noFastDir, "job.json"), "utf8"));
      } catch {
        noFastJob = null;
      }
      check(
        noFastRes.status === 422 &&
          /Impossible|traitement/i.test(String(noFastData.error || "")) &&
          !/Fast Start|FFmpeg|Hugging Face|TikTok|Dropbox|PNG/i.test(String(noFastData.error || "")) &&
          noFastJob?.status === "error" &&
          Array.isArray(noFastJob?.segments) &&
          noFastJob.segments.length === 0 &&
          !noFastNames.includes("source") &&
          noFastNames.every((name) => name === "job.json"),
        "Upload Wispbyte en mode HF : vidéo MP4 à index final refusée (422, Fast Start/worker FFmpeg), aucun spool ni fichier source écrit (job en erreur, job.json seul)"
      );
    } finally {
      globalThis.fetch = savedFetch2;
      appConfig.hf = savedHfConfig;
      await stopProcess(workerHf?.child);
      await stopServer(serverHf);
      await stopServer(serverHfLocal);
      await mockConfig({ hfToken: HF_MOCK_TOKEN, hfDirectFail: false, hfUploadFail: false, hfResolveFail: false }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z2. Nettoyage des anciens médias (tk-cdn + Creative Library TikTok Ads)");
  {
    await mockCall("/__mock/reset", { method: "POST", json: {} });
    const DIR30 = path.join(FULL_DIR, "run30");
    fs.rmSync(DIR30, { recursive: true, force: true });
    fs.mkdirSync(DIR30, { recursive: true });
    createUserInDir(DIR30, BOB_USER, BOB_PASS);
    const legacyA = crypto.randomUUID();
    const legacyB = crypto.randomUUID();
    const activeC = crypto.randomUUID();
    const adsiteD = crypto.randomUUID();
    const now30 = Date.now();
    const writeJob30 = (id, extra) => {
      const dir = path.join(DIR30, "outputs", id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir, "job.json"),
        JSON.stringify({ id, name: id, owner: "Rafael", token: `tok-${id}`, createdAt: now30, ...extra }),
        { mode: 0o600 }
      );
      fs.writeFileSync(path.join(dir, "master.m3u8"), "#EXTM3U\n", { mode: 0o600 });
    };
    writeJob30(legacyA, {
      name: "Ancien film A",
      status: "done",
      stage: "done",
      finishedAt: now30,
      segmentsTotal: 3,
      segmentsUploaded: 3,
      segments: [
        { segment: "seg_00000.ts", name: `${legacyA}-seg_00000`, webUri: "legacyA_uri0", fileId: "7001" },
        { segment: "seg_00001.ts", name: `${legacyA}-seg_00001`, webUri: "legacyA_uri1", fileId: "7002" },
        { segment: "seg_00002.ts", name: `${legacyA}-seg_00002`, webUri: "legacyA_uri2", fileId: "7003" },
      ],
    });
    writeJob30(legacyB, {
      name: "Ancien film B",
      status: "done",
      stage: "done",
      finishedAt: now30,
      segmentsTotal: 1,
      segmentsUploaded: 1,
      segments: [
        { segment: "seg_00000.ts", name: `${legacyB}-seg_00000`, webUri: "legacyB_uri0", fileId: "7005" },
      ],
    });
    const activeJobSpec30 = {
      name: "Conversion en cours C",
      queue: "distributed",
      status: "converting",
      stage: "uploading",
      workerId: "worker-test",
      leaseExpiresAt: now30 + 3600_000,
      segmentsTotal: 1,
      segmentsUploaded: 1,
      segments: [
        { segment: "seg_00000.ts", name: `${activeC}-seg_00000`, webUri: "activeC_uri0", fileId: "7006" },
      ],
    };
    writeJob30(adsiteD, {
      name: "Film ad-site D",
      status: "done",
      stage: "done",
      finishedAt: now30,
      storage: "adsite",
      segmentsTotal: 1,
      segmentsUploaded: 1,
      segments: [
        { segment: "seg_00000.ts", storage: "adsite", bundle: "bundle_00000", offset: 0, length: 123 },
      ],
      bundles: [
        {
          id: "bundle_00000",
          name: `${adsiteD}-bundle_00000.image`,
          url: "https://mockcdn.tiktok.test/ad-site-i18n-sg/adsiteD_bundle~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51&x-expires=1893456000&x-signature=abc",
          expiresAt: now30 + 300 * 86_400_000,
          bytes: 123,
          segments: [{ segment: "seg_00000.ts", offset: 0, length: 123 }],
        },
      ],
    });
    const mediaPath30 = path.join(DIR30, "data", "media.json");
    fs.mkdirSync(path.dirname(mediaPath30), { recursive: true });
    const mediaItem30 = (cover) => ({
      folderId: null,
      description: "",
      trashedAt: null,
      createdAt: now30,
      updatedAt: now30,
      cover,
    });
    fs.writeFileSync(
      mediaPath30,
      JSON.stringify({
        version: 1,
        users: {
          Rafael: {
            seeded: true,
            folders: [],
            items: {
              [legacyA]: mediaItem30({ imageName: `${legacyA}-cover-abcd`, webUri: "legacyA_cover_uri", fileId: "7004", source: "upload", updatedAt: now30 }),
              [legacyB]: mediaItem30(null),
              [activeC]: mediaItem30({ imageName: `${activeC}-cover-beef`, webUri: "activeC_cover", fileId: "7007", source: "upload", updatedAt: now30 }),
              [adsiteD]: mediaItem30({ imageName: `${adsiteD}-cover-cafe`, webUri: "adsiteD_cover", fileId: "7008", source: "upload", updatedAt: now30 }),
            },
          },
        },
      })
    );
    await mockCall("/__mock/seed-images", {
      method: "POST",
      json: {
        images: [
          { webUri: "legacyA_uri0", fileId: "7001", name: `${legacyA}-seg_00000` },
          { webUri: "legacyA_uri1", fileId: "7002", name: `${legacyA}-seg_00001` },
          { webUri: "legacyA_uri2", fileId: "7003", name: `${legacyA}-seg_00002` },
          { webUri: "legacyA_cover_uri", fileId: "7004", name: `${legacyA}-cover-abcd` },
          { webUri: "legacyB_uri0", fileId: "7005", name: `${legacyB}-seg_00000` },
          { webUri: "activeC_uri0", fileId: "7006", name: `${activeC}-seg_00000` },
          { webUri: "activeC_cover", fileId: "7007", name: `${activeC}-cover-beef` },
          { webUri: "adsiteD_cover", fileId: "7008", name: `${adsiteD}-cover-cafe` },
          { webUri: "orphan_classic", fileId: "7009", name: "autre-image" },
        ],
      },
    });
    await mockCall("/__mock/seed-creative", {
      method: "POST",
      json: {
        images: [
          { id: "cl_a0", name: `${legacyA}-seg_00000`, webUri: "legacyA_uri0" },
          { id: "cl_a1", name: `${legacyA}-seg_00001.png`, webUri: "other_uri_a1" },
          { id: "cl_a2", name: "renamed-image", webUri: "legacyA_uri2~tplv-d5opwmad15-ttam-origin.image" },
          { id: "cl_acover", name: `${legacyA}-cover-abcd`, webUri: "legacyA_cover_uri" },
          { id: "cl_b0", name: `${legacyB}-seg_00000`, webUri: "legacyB_uri0" },
          { id: "cl_adsite_bundle", name: `${adsiteD}-bundle_00000.image`, webUri: "ad-site-i18n-sg/adsiteD_bundle" },
          { id: "cl_adsite_cover", name: `${adsiteD}-cover-cafe`, webUri: "adsiteD_cover" },
          { id: "cl_active", name: `${activeC}-seg_00000`, webUri: "activeC_uri0" },
          { id: "cl_other", name: "autre-image-creative", webUri: "other_creative_uri" },
        ],
      },
    });
    const cleanupEnv30 = {
      TIKTOK_ADSITE_UPLOAD_URL:
        "https://ads.tiktok.com/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0",
      TIKTOK_ADSITE_COOKIE: "sessionid_ads=adsite-session; sid_tt_ads=adsite-sid; csrftoken=adsitecsrf",
      TIKTOK_ADSITE_ADVERTISER_ID: "7721009989862866996",
      TIKTOK_ADSITE_CDN_HOSTS: "mockcdn.tiktok.test",
      TIKTOK_ADSITE_LIST_PAGE_SIZE: "2",
      TIKTOK_ADSITE_LIST_DELAY_MS: "0",
      TIKTOK_ADSITE_DELETE_DELAY_MS: "0",
      TIKTOK_ADSITE_DELETE_BATCH_SIZE: "3",
      TIKTOK_ADSITE_RETRY_DELAYS_MS: "0,0",
    };
    let server30 = null;
    try {
      server30 = await startServer(DIR30, 3335, cleanupEnv30);
      // Conversion en cours : créée après le démarrage pour que le gestionnaire
      // des workers ne la marque pas « interrompue par le redémarrage ».
      writeJob30(activeC, activeJobSpec30);
      const admin30 = makeClient(server30.base);
      const anon30 = makeClient(server30.base);
      const bob30 = makeClient(server30.base);
      eq((await admin30.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin pour le nettoyage des anciens médias");
      eq((await bob30.login(BOB_USER, BOB_PASS)).status, 200, "Connexion du compte non-admin pour le nettoyage");
      eq((await anon30.request("GET", "/api/legacy-cleanup/inventory?remote=0")).status, 401, "GET /api/legacy-cleanup/inventory sans session refusé (401)");
      eq((await bob30.request("GET", "/api/legacy-cleanup/inventory?remote=0")).status, 403, "GET /api/legacy-cleanup/inventory refusé à un non-admin (403)");
      eq((await bob30.request("GET", "/api/legacy-cleanup/state")).status, 403, "GET /api/legacy-cleanup/state refusé à un non-admin (403)");
      eq((await bob30.request("POST", "/api/legacy-cleanup/start", { json: { mode: "full", confirmation: "SUPPRIMER" } })).status, 403, "POST /api/legacy-cleanup/start refusé à un non-admin (403)");

      const invLocal30 = await admin30.request("GET", "/api/legacy-cleanup/inventory?remote=0");
      const local30 = invLocal30.data || {};
      check(
        invLocal30.status === 200 &&
          local30.legacy?.mediaCount === 2 &&
          local30.counts?.segments === 4 &&
          local30.counts?.images === 5 &&
          local30.counts?.activeMedia === 1 &&
          local30.counts?.protectedMedia === 1 &&
          local30.remoteStore?.pending === true &&
          local30.config?.remoteConfigured === true,
        "Inventaire local : 2 anciens médias, 4 segments, 5 images (dont couverture), 1 contenu ad-site et 1 conversion en cours protégés"
      );

      await mockConfig({ adsListFail: true });
      const invFail30 = await admin30.request("GET", "/api/legacy-cleanup/inventory");
      check(
        invFail30.status === 200 &&
          invFail30.data?.remoteStore?.available === false &&
          /indisponible/i.test(invFail30.data?.remoteStore?.error || "") &&
          invFail30.data?.counts?.media === 2,
        "Creative Library indisponible : l'inventaire local reste servi avec une erreur claire"
      );

      const pagesBefore30 = (await mockState()).hits.adsListPages.length;
      await mockConfig({ adsListFail: false, adsListRateLimitOnce: true });
      const inv30 = await admin30.request("GET", "/api/legacy-cleanup/inventory");
      const data30 = inv30.data || {};
      check(
        inv30.status === 200 &&
          data30.remoteStore?.available === true &&
          data30.remoteStore.total === 9 &&
          data30.remoteStore.protected === 3 &&
          data30.remoteStore.legacyMatches === 5 &&
          data30.remoteStore.wipeTargets === 6 &&
          data30.remoteStore.pagesRead === 5,
        "Inventaire Creative Library : 9 images, 3 protégées ad-site/en cours, 5 images anciennes correspondantes, 6 à vider"
      );
      const stateInv30 = await mockState();
      const pages30 = stateInv30.hits.adsListPages.slice(pagesBefore30);
      check(
        pages30.join(",") === "1,1,2,3,4,5",
        `Pagination lente Creative Library : pages ${pages30.join(", ")} (page 1 retentée après un code 10009 simulé)`
      );
      const reqPage1 = [...stateInv30.hits.adsListRequests].filter((r) => r.page === 1).pop() || {};
      check(
        reqPage1.pageSize === 2 &&
          reqPage1.csrf === "adsitecsrf" &&
          String(reqPage1.cookie || "").includes("adsite-session") &&
          reqPage1.aadvid === "7721009989862866996" &&
          reqPage1.reqSrc === "ad_creation" &&
          reqPage1.origin === "https://ads.tiktok.com" &&
          /creative-library\/own\/image/.test(reqPage1.referer || "") &&
          /material_source_alias/.test(reqPage1.body || "") &&
          /image_material_id/.test(reqPage1.body || ""),
        "Requête Creative Library : session Ads, csrf, aadvid, referer et filtres d'images réels"
      );

      const bad30 = await admin30.request("POST", "/api/legacy-cleanup/start", {
        json: { mode: "full", confirmation: "supprimer" },
      });
      const stateAfterBad30 = await mockState();
      check(
        bad30.status === 400 &&
          stateAfterBad30.hits.adsDelete === 0 &&
          stateAfterBad30.creativeImages.length === 9 &&
          stateAfterBad30.images.length === 9,
        "Double confirmation : sans SUPPRIMER exact, aucune suppression n'est lancée"
      );

      await mockConfig({ adsDeleteFailId: "cl_b0" });
      const start30 = await admin30.request("POST", "/api/legacy-cleanup/start", {
        json: { mode: "full", confirmation: "SUPPRIMER" },
      });
      check(
        start30.status === 202 &&
          start30.data?.state?.running === true &&
          start30.data?.state?.mode === "full",
        "Nettoyage complet lancé en arrière-plan (HTTP 202, état en cours)"
      );
      const final30 = await waitFor(
        async () => {
          const res = await admin30.request("GET", "/api/legacy-cleanup/state");
          const st = res.data?.state;
          return st && !st.running && st.result && st.mode === "full" ? st : null;
        },
        20_000,
        "fin du nettoyage complet"
      );
      const result30 = final30.result || {};
      check(
        final30.phase === "done" &&
          result30.mediaDeleted === 2 &&
          result30.mediaFailed === 0 &&
          result30.remoteDeleted === 4 &&
          result30.remoteFailed === 1 &&
          result30.remoteSkippedProtected === 3 &&
          result30.classicDeleted === 5 &&
          result30.classicFailed === 0 &&
          result30.classicUnresolved === 0 &&
          Array.isArray(result30.failures) &&
          result30.failures.some((f) => f.id === "cl_b0"),
        "Nettoyage complet : 2 médias tk-cdn, 5 images classiques, 4/5 images Creative Library supprimées (1 échec signalé), 3 protégées ignorées"
      );
      check(
        final30.progress?.remoteDone === 4 &&
          final30.progress?.remoteTotal === 5 &&
          final30.progress?.classicDone === 5 &&
          final30.progress?.classicTotal === 5 &&
          final30.progress?.mediaDone === 2 &&
          final30.progress?.mediaTotal === 2 &&
          final30.progress?.remoteFailed === 1,
        "Progression enregistrée : X images supprimées sur Y pour la Creative Library, la bibliothèque classique et les médias"
      );
      check(
        Array.isArray(final30.log) &&
          final30.log.length >= 6 &&
          final30.log.some((line) => /stockage distant/.test(line.text || "")) &&
          final30.log.some((line) => /Média/.test(line.text || "")) &&
          final30.log.some((line) => /Nettoyage terminé/.test(line.text || "")),
        "Journal clair du nettoyage : lots Creative Library, médias supprimés et résultat final"
      );
      const after30 = await mockState();
      const remainingCreative30 = after30.creativeImages.map((image) => image.id).sort();
      check(
        remainingCreative30.join(",") === ["cl_active", "cl_adsite_bundle", "cl_adsite_cover", "cl_b0", "cl_other"].sort().join(","),
        "Creative Library après nettoyage complet : images ad-site/en cours et non concernée conservées, seule l'image en échec reste"
      );
      const deleted30 = [...new Set(after30.hits.adsDeleteIds)];
      check(
        ["cl_a0", "cl_a1", "cl_a2", "cl_acover", "cl_b0"].every((id) => deleted30.includes(id)) &&
          !deleted30.includes("cl_adsite_bundle") &&
          !deleted30.includes("cl_adsite_cover") &&
          !deleted30.includes("cl_active") &&
          !deleted30.includes("cl_other") &&
          after30.hits.adsDeleteRequests.every(
            (r) =>
              r.path === "/ads/api/v3/i18n/material/image/delete/" &&
              r.csrf === "adsitecsrf" &&
              String(r.cookie || "").includes("adsite-session") &&
              r.aadvid === "7721009989862866996" &&
              r.reqSrc === "ad_creation"
          ),
        "Suppression Creative Library : appel réel POST /api/v3/i18n/material/image/delete/ avec { ids }, session Ads et repli image par image"
      );
      const classicRemaining30 = after30.images.map((image) => String(image.fileId)).sort();
      check(
        classicRemaining30.join(",") === ["7006", "7007", "7008", "7009"].join(","),
        "Bibliothèque TikTok classique : images des anciens médias supprimées, celles des contenus ad-site/en cours et isolée conservées"
      );
      check(
        !fs.existsSync(path.join(DIR30, "outputs", legacyA)) &&
          !fs.existsSync(path.join(DIR30, "outputs", legacyB)) &&
          fs.existsSync(path.join(DIR30, "outputs", activeC, "job.json")) &&
          fs.existsSync(path.join(DIR30, "outputs", adsiteD, "job.json")),
        "tk-cdn : anciens contenus supprimés, contenu ad-site et conversion en cours conservés"
      );
      const adsiteAfter30 = JSON.parse(
        fs.readFileSync(path.join(DIR30, "outputs", adsiteD, "job.json"), "utf8")
      );
      check(
        adsiteAfter30.storage === "adsite" &&
          Array.isArray(adsiteAfter30.bundles) &&
          adsiteAfter30.bundles.length === 1 &&
          adsiteAfter30.segments?.[0]?.bundle === "bundle_00000",
        "Contenu ad-site intact : bundles et segments BYTERANGE non modifiés"
      );
      const mediaAfter30 = JSON.parse(fs.readFileSync(mediaPath30, "utf8"));
      check(
        !mediaAfter30.users?.Rafael?.items?.[legacyA] &&
          !mediaAfter30.users?.Rafael?.items?.[legacyB] &&
          Boolean(mediaAfter30.users?.Rafael?.items?.[activeC]) &&
          Boolean(mediaAfter30.users?.Rafael?.items?.[adsiteD]),
        "Fiches Médias : anciens contenus retirés, fiches ad-site et en cours conservées"
      );
      const saved30 = JSON.parse(fs.readFileSync(path.join(DIR30, "data", "legacy-cleanup.json"), "utf8"));
      check(
        saved30.running === false &&
          saved30.result?.mediaDeleted === 2 &&
          Array.isArray(saved30.log) &&
          saved30.log.length > 0 &&
          !JSON.stringify(saved30).includes("adsite-session") &&
          !JSON.stringify(saved30).includes("adsitecsrf"),
        "Journal du nettoyage enregistré sur disque, sans cookie ni jeton en clair"
      );
      const invAfterFull30 = await admin30.request("GET", "/api/legacy-cleanup/inventory?remote=0");
      check(
        invAfterFull30.status === 200 &&
          invAfterFull30.data?.counts?.media === 0 &&
          invAfterFull30.data?.counts?.activeMedia === 1 &&
          invAfterFull30.data?.counts?.protectedMedia === 1,
        "Inventaire après nettoyage : plus d'ancien média à supprimer, protections ad-site/en cours toujours comptées"
      );

      // Option 2 : vider seulement la Creative Library (sans toucher à tk-cdn
      // ni à la bibliothèque classique, images ad-site protégées ignorées).
      await mockCall("/__mock/seed-creative", {
        method: "POST",
        json: { images: [{ id: "cl_new", name: "nouvelle-image", webUri: "new_uri" }] },
      });
      await mockConfig({ adsDeleteFailId: "" });
      const beforeLib30 = await mockState();
      const startLib30 = await admin30.request("POST", "/api/legacy-cleanup/start", {
        json: { mode: "library", confirmation: "SUPPRIMER" },
      });
      check(
        startLib30.status === 202 && startLib30.data?.state?.mode === "library",
        "Vidage de la Creative Library seule lancé (mode library)"
      );
      const finalLib30 = await waitFor(
        async () => {
          const res = await admin30.request("GET", "/api/legacy-cleanup/state");
          const st = res.data?.state;
          return st && !st.running && st.result && st.mode === "library" ? st : null;
        },
        20_000,
        "fin du vidage Creative Library"
      );
      const resultLib30 = finalLib30.result || {};
      check(
        finalLib30.phase === "done" &&
          resultLib30.remoteDeleted === 3 &&
          resultLib30.remoteFailed === 0 &&
          resultLib30.mediaDeleted === 0 &&
          resultLib30.classicDeleted === 0,
        "Mode bibliothèque seule : 3 images Creative Library supprimées (dont l'image en échec), aucun média ni image classique touchés"
      );
      const afterLib30 = await mockState();
      const remainingLib30 = afterLib30.creativeImages.map((image) => image.id).sort();
      check(
        remainingLib30.join(",") === ["cl_active", "cl_adsite_bundle", "cl_adsite_cover"].join(","),
        "Vidage Creative Library : seules les images ad-site et de conversion en cours restent"
      );
      const deletedLib30 = [...new Set(afterLib30.hits.adsDeleteIds)];
      check(
        ["cl_other", "cl_b0", "cl_new"].every((id) => deletedLib30.includes(id)) &&
          afterLib30.images.length === beforeLib30.images.length &&
          fs.existsSync(path.join(DIR30, "outputs", activeC, "job.json")) &&
          fs.existsSync(path.join(DIR30, "outputs", adsiteD, "job.json")),
        "Mode bibliothèque seule : bibliothèque classique, contenus tk-cdn et bundles ad-site inchangés"
      );
      const logs30 = server30.logs.join("");
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(logs30) &&
          !logs30.includes("adsite-session") &&
          !logs30.includes("adsitecsrf") &&
          !logs30.includes("test-session"),
        "Journaux serveur du nettoyage : aucune erreur non gérée, aucun cookie ni csrf en clair"
      );
    } finally {
      await stopServer(server30);
      await mockConfig({ adsListFail: false, adsListRateLimitOnce: false, adsDeleteFail: false, adsDeleteFailId: "" }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z3. Pipeline local : copie sans perte et conversion d'une vidéo pivotée");
  {
    await mockCall("/__mock/reset", { method: "POST", json: {} });
    const DIR31 = path.join(FULL_DIR, "run31");
    fs.rmSync(DIR31, { recursive: true, force: true });
    fs.mkdirSync(DIR31, { recursive: true });
    const pipeDir = path.join(FULL_DIR, "pipeline-encode");
    fs.rmSync(pipeDir, { recursive: true, force: true });
    fs.mkdirSync(pipeDir, { recursive: true });
    const copyPath = path.join(pipeDir, "copy.mp4");
    const genPipeCopy = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=15:duration=12",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-keyint_min", "15",
        "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
        "-movflags", "+faststart", copyPath,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    const rotPath = path.join(pipeDir, "rotated.mp4");
    const genPipeRot = spawnSync(
      FFMPEG,
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-display_rotation", "90", "-i", copyPath, "-t", "2", "-c", "copy",
        "-movflags", "+faststart", rotPath,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    let server31 = null;
    try {
      server31 = await startServer(DIR31, 3336);
      const admin31 = makeClient(server31.base);
      eq((await admin31.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin pour le test copie / conversion");
      check(genPipeCopy.status === 0 && genPipeRot.status === 0, "Échantillons pipeline générés (copie H.264/AAC et vidéo pivotée)");
      const copied31 = await uploadMedia(admin31, server31.base, copyPath, "Copie sans perte pipeline.mp4", 10);
      const copiedPlaylist = fs.readFileSync(path.join(DIR31, "outputs", copied31.id, "master.m3u8"), "utf8");
      const copiedDurations = [...copiedPlaylist.matchAll(/#EXTINF:([\d.]+)/g)].map((match) => Number(match[1]));
      check(
        copied31.job.encodeMode === "copy" &&
          copied31.job.videoAction === "copy" &&
          copied31.job.audioAction === "copy" &&
          /Copié sans perte/.test(copied31.job.encodeLabel || "") &&
          copiedDurations.length >= 2 &&
          copiedDurations[0] >= 9.5 && copiedDurations[0] <= 10.5,
        "Pipeline local (flux navigateur) : H.264/AAC copié sans perte, segments HLS d'environ 10 s"
      );
      const rotated31 = await uploadMedia(admin31, server31.base, rotPath, "Vidéo pivotée pipeline.mp4", 2);
      const contents31 = await admin31.request("GET", "/api/contents");
      const rotContent31 = contents31.data?.contents?.find((content) => content.id === rotated31.id);
      check(
        rotated31.job.encodeMode === "convert" &&
          rotated31.job.videoAction === "convert" &&
          rotated31.job.audioAction === "copy" &&
          /Converti en H.264 \(CRF 19\)/.test(rotated31.job.encodeLabel || "") &&
          rotContent31?.encodeMode === "convert" &&
          /Converti/.test(rotContent31?.encodeLabel || "") &&
          server31.logs.join("").includes("vidéo pivotée"),
        "Pipeline local : vidéo pivotée convertie en H.264 CRF 19, son AAC copié, état « Converti » exposé dans Contenus"
      );
      const status31 = await admin31.request("GET", "/api/status");
      const jobStatus31 = (status31.data?.jobs || []).find((job) => job.id === copied31.id);
      check(
        jobStatus31?.encodeMode === "copy" && /Copié sans perte/.test(jobStatus31?.encodeLabel || ""),
        "Onglet Status : information « Copié sans perte » exposée pour le job terminé"
      );
      check(
        !/Unhandled|ERR_UNHANDLED/i.test(server31.logs.join("")),
        "Journaux du pipeline copie / conversion : aucune erreur non gérée"
      );
    } finally {
      await stopServer(server31);
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z5. Liste publique : clé API obligatoire, refus par défaut et limite par IP");
  {
    const DIR33 = path.join(FULL_DIR, "run33");
    fs.rmSync(DIR33, { recursive: true, force: true });
    fs.mkdirSync(DIR33, { recursive: true });
    let server33 = null;
    let server34 = null;
    try {
      const KEY33 = "cle-limite-test-0123456789abcdef";
      server33 = await startServer(DIR33, 3338, {
        PUBLIC_STATUS_KEY: KEY33,
        PUBLIC_STATUS_RATE_LIMIT: "3",
      });
      const client33 = makeClient(server33.base, "192.0.2.150");
      const noKey = await client33.request("GET", "/api/public/status");
      const badKey = await client33.request("GET", "/api/public/status", {
        headers: { "X-API-Key": "mauvaise-cle" },
      });
      const goodKey = await client33.request("GET", "/api/public/status", {
        headers: { "X-API-Key": KEY33 },
      });
      const overLimit = await client33.request("GET", "/api/public/status", {
        headers: { "X-API-Key": KEY33 },
      });
      check(
        noKey.status === 401 &&
          badKey.status === 401 &&
          goodKey.status === 200 &&
          overLimit.status === 429 &&
          overLimit.data?.ok === false &&
          noKey.headers.get("ratelimit-limit") === "3" &&
          noKey.headers.get("ratelimit-remaining") === "2" &&
          badKey.headers.get("ratelimit-remaining") === "1" &&
          goodKey.headers.get("ratelimit-remaining") === "0" &&
          /^\d+$/.test(String(overLimit.headers.get("retry-after") || "")) &&
          /^\d+$/.test(String(overLimit.headers.get("ratelimit-reset") || "")),
        "Liste publique : clé absente/mauvaise (401) comptées dans la limite, bonne clé OK, 4e appel 429 avec Retry-After et en-têtes RateLimit"
      );
      const otherClient33 = makeClient(server33.base, "192.0.2.151");
      const otherIp = await otherClient33.request("GET", "/api/public/status", {
        headers: { "X-API-Key": KEY33 },
      });
      check(otherIp.status === 200, "Liste publique : la limite est par adresse IP, une autre IP reste autorisée");
      await stopServer(server33);
      server33 = null;
      server34 = await startServer(DIR33, 3339, { PUBLIC_STATUS_KEY: "" });
      const client34 = makeClient(server34.base, "192.0.2.152");
      const withoutVar = await client34.request("GET", "/api/public/status", {
        headers: { "X-API-Key": KEY33 },
      });
      check(
        withoutVar.status === 401,
        "PUBLIC_STATUS_KEY non définie : la liste publique est refusée par défaut (401)"
      );
    } finally {
      await stopServer(server33);
      await stopServer(server34);
    }
  }

  console.log("7z6. Nettoyage des archives restantes et purge Dropbox");
  {
    const DIR34 = path.join(FULL_DIR, "run34");
    fs.rmSync(DIR34, { recursive: true, force: true });
    fs.mkdirSync(path.join(DIR34, "outputs"), { recursive: true });
    fs.mkdirSync(path.join(DIR34, "data"), { recursive: true });
    const uid34 = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const arc1 = uid34(1);
    const arc2 = uid34(2);
    const recJob = uid34(3);
    const keepId = uid34(4);
    const old1 = uid34(5);
    const old2 = uid34(6);
    const old3 = uid34(7);
    // Archive ancienne située au-delà des 1 000 premières images TikTok
    // (page 21) : invisible avec la lecture courte de 20 pages.
    const oldDeep = uid34(8);
    const token34 = (name) => `${name}Token_0123456789abcdefghijklmnopqrstuv`;
    let server34 = null;
    try {
      createUserInDir(DIR34, BOB_USER, BOB_PASS);
      const writeJob34 = (id, job) => {
        const dir = path.join(DIR34, "outputs", id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ id, ...job }, null, 2));
      };
      writeJob34(recJob, {
        status: "recovered",
        stage: "recovered",
        name: "Ancienne archive HLS",
        owner: ADMIN_USER,
        createdAt: Date.now() - 86_400_000,
        segments: [],
      });
      writeJob34(keepId, {
        status: "done",
        stage: "done",
        name: "Vidéo conservée",
        owner: ADMIN_USER,
        createdAt: Date.now() - 3600_000,
        segments: [],
        segmentsTotal: 1,
        segmentsUploaded: 1,
      });
      fs.writeFileSync(path.join(DIR34, "outputs", keepId, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(DIR34, "outputs", keepId, "enc.key"), Buffer.alloc(16, 0x4b));
      fs.writeFileSync(path.join(DIR34, "outputs", keepId, "public-token"), token34("keep"));
      fs.mkdirSync(path.join(DIR34, "outputs", arc1), { recursive: true });
      fs.writeFileSync(path.join(DIR34, "outputs", arc1, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(DIR34, "outputs", arc1, "enc.key"), Buffer.alloc(16, 0x41));
      fs.writeFileSync(path.join(DIR34, "outputs", arc1, "seg_00000.ts"), Buffer.from("segment"));
      fs.writeFileSync(path.join(DIR34, "outputs", arc1, "public-token"), token34("arc1"));
      fs.writeFileSync(path.join(DIR34, "outputs", recJob, "public-token"), token34("recjob"));
      const mediaStore34 = {
        version: 1,
        users: {
          [ADMIN_USER]: {
            seeded: true,
            folders: [],
            items: {
              [arc1]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Archive fdc5cfff", publicToken: token34("arc1") },
              [arc2]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Archive 5afc6fb4", publicToken: token34("arc2") },
              [recJob]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Archive 56fbe681", publicToken: token34("recjob") },
              [keepId]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Vidéo conservée", publicToken: token34("keep") },
              [old3]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Ancienne fiche orpheline", publicToken: token34("old3") },
            },
          },
          [BOB_USER]: { seeded: true, folders: [], items: {} },
        },
      };
      fs.writeFileSync(path.join(DIR34, "data", "media.json"), JSON.stringify(mediaStore34));
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      // Images les plus anciennes (insérées en premier) : l'archive oldDeep
      // passe en page 21 derrière 1 002 images récentes sans rapport.
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { webUri: "olddeep_0", name: `${oldDeep}-seg_00000`, fileId: "942001" },
            { webUri: "olddeep_1", name: `${oldDeep}-seg_00001`, fileId: "942002" },
          ],
        },
      });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: Array.from({ length: 1002 }, (_, index) => ({
            webUri: `filler_${index}`,
            name: `filler_${String(index).padStart(4, "0")}`,
            fileId: String(800000 + index),
          })),
        },
      });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { webUri: "arc1_0", name: `${arc1}-seg_00000`, fileId: "943001" },
            { webUri: "arc1_1", name: `${arc1}-seg_00001`, fileId: "943002" },
            { webUri: "arc1_cov", name: `${arc1}-cover-ab12`, fileId: "943003" },
            { webUri: "arc2_0", name: `${arc2}-seg_00000`, fileId: "943004" },
            { webUri: "arc2_1", name: `${arc2}-seg_00001`, fileId: "943005" },
            { webUri: "recjob_0", name: `${recJob}-seg_00000`, fileId: "943006" },
            { webUri: "keep_0", name: `${keepId}-seg_00000`, fileId: "943007" },
          ],
        },
      });
      await mockCall("/__mock/seed-dropbox", {
        method: "POST",
        json: {
          files: [
            { path: "/tk-cdn/tkcdn-state.zip", data: "ancienne sauvegarde" },
            { path: `/tk-cdn/${keepId}.zip`, data: "archive conservee" },
            { path: `/tk-cdn/${arc1}.zip`, data: "archive a supprimer" },
            { path: `/tk-cdn/${old1}.zip`, data: "archive ancienne" },
            { path: `/tk-cdn/${old2}/playlist.m3u8`, data: "#EXTM3U" },
            { path: `/tk-cdn/${old2}/seg_00000.ts`, data: "segment" },
            { path: `/tk-cdn/${old2}/enc.key`, data: "1234567890abcdef" },
            { path: "/tk-cdn/notes-important.txt", data: "a conserver" },
            { path: "/content.json", data: "{\"site\":\"visionary\"}" },
            { path: "/Autres/backup-comptes.zip", data: "comptes" },
          ],
        },
      });

      server34 = await startServer(DIR34, 3340, {});
      const admin34 = makeClient(server34.base);
      const anon34 = makeClient(server34.base);
      const bob34 = makeClient(server34.base);
      eq((await admin34.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 34 (nettoyage archives)");
      eq((await bob34.login(BOB_USER, BOB_PASS)).status, 200, "Connexion bob sur le serveur 34 (nettoyage archives)");
      const anonInv34 = await anon34.request("GET", "/api/archive-cleanup/inventory?remote=0");
      const bobInv34 = await bob34.request("GET", "/api/archive-cleanup/inventory?remote=0");
      const bobStart34 = await bob34.request("POST", "/api/archive-cleanup/start", {
        json: { confirmation: "SUPPRIMER" },
      });
      check(
        [401, 403].includes(anonInv34.status) &&
          bobInv34.status === 403 &&
          bobStart34.status === 403,
        "Nettoyage des archives réservé à l'administrateur (401/403 sans session ou compte non-admin)"
      );

      const localInv34 = await admin34.request("GET", "/api/archive-cleanup/inventory?remote=0");
      check(
        localInv34.status === 200 &&
          localInv34.data?.catalog &&
          localInv34.data.catalog.full === false &&
          typeof localInv34.data.catalog.source === "string" &&
          localInv34.data.backup?.pending === true,
        "Inventaire local rapide (?remote=0) : réponse depuis l'instantané mémoire sans attendre TikTok, Dropbox en attente"
      );

      const freshStart34 = await admin34.request("GET", "/api/archive-cleanup/inventory?fresh=1");
      check(
        freshStart34.status === 200 &&
          freshStart34.data?.catalog?.pending === true &&
          freshStart34.data?.backup?.pending === true,
        "Inventaire de confirmation (?fresh=1) : la lecture complète TikTok démarre en arrière-plan sans bloquer la réponse"
      );
      const freshDone34 = await waitFor(
        async () => {
          const res = await admin34.request("GET", "/api/archive-cleanup/inventory?fresh=1");
          const data = res.data;
          if (!data?.catalog || data.catalog.pending) return null;
          return data;
        },
        30_000,
        "lecture complète de la bibliothèque TikTok"
      );
      check(
        freshDone34.catalog.full === true &&
          freshDone34.catalog.source === "full" &&
          freshDone34.catalog.pages >= 21 &&
          freshDone34.counts?.media === 7 &&
          freshDone34.counts?.images === 8 &&
          freshDone34.media?.some((item) => item.id === oldDeep && item.imageCount === 2),
        "Lecture complète de TikTok : l'archive ancienne au-delà des 1 000 premières images (page 21) est trouvée (7 médias, 8 images)"
      );
      const logs34 = server34.logs.join("");
      check(
        logs34.includes("[archive-cleanup] lecture complète de la bibliothèque TikTok démarrée") &&
          logs34.includes("[archive-cleanup] lecture complète TikTok :") &&
          logs34.includes("[archive-cleanup] lecture complète TikTok terminée") &&
          /\d+ page\(s\) lue\(s\), \d+ image\(s\)/.test(logs34),
        "Console serveur : la lecture complète TikTok est journalisée (démarrage, progression, fin avec pages et images)"
      );
      const inv34 = await admin34.request("GET", "/api/archive-cleanup/inventory");
      const invData34 = inv34.data || {};
      const invDropbox34 = invData34.backup || {};
      check(
        inv34.status === 200 &&
          invData34.counts?.media === 7 &&
          invData34.counts?.images === 8 &&
          invData34.counts?.backupEntries === 3 &&
          invData34.counts?.backupFiles === 5 &&
          invData34.counts?.protectedJobs === 1 &&
          invDropbox34.protected?.some((entry) => entry.path === `/tk-cdn/${keepId}.zip`) &&
          invDropbox34.protected?.some((entry) => entry.path === "/tk-cdn/tkcdn-state.zip") &&
          invDropbox34.ignored?.some((entry) => entry.path === "/tk-cdn/notes-important.txt") &&
          invDropbox34.targets?.some((entry) => entry.path === `/tk-cdn/${old2}` && entry.type === "folder" && entry.files === 3),
        "Inventaire avant : 7 archives/anciens médias, 8 images TikTok (dont l'archive ancienne), 3 entrées Dropbox (5 fichiers), protections keepId et tkcdn-state.zip"
      );
      check(
        !JSON.stringify(invData34).includes("content.json") &&
          !JSON.stringify(invData34).includes("backup-comptes") &&
          (await mockState()).files.some((f) => f.path === `/tk-cdn/${arc1}.zip`) &&
          fs.existsSync(path.join(DIR34, "outputs", arc1, "enc.key")),
        "Inventaire en lecture seule : rien n'est supprimé, et les fichiers Dropbox hors /tk-cdn ne sont jamais listés"
      );

      const badArchiveStart34 = await admin34.request("POST", "/api/archive-cleanup/start", {
        json: { confirmation: "oui" },
      });
      eq(badArchiveStart34.status, 400, "Confirmation incorrecte refusée (400), aucun nettoyage lancé");

      const startArchive34 = await admin34.request("POST", "/api/archive-cleanup/start", {
        json: { confirmation: "SUPPRIMER" },
      });
      check(
        startArchive34.status === 202 && startArchive34.data?.state?.mode === "archives",
        "Nettoyage des archives et de Dropbox lancé avec confirmation SUPPRIMER (202)"
      );
      const finalArchive34 = await waitFor(
        async () => {
          const res = await admin34.request("GET", "/api/archive-cleanup/state");
          const st = res.data?.state;
          return st && !st.running && st.result ? st : null;
        },
        30_000,
        "fin du nettoyage des archives"
      );
      const result34 = finalArchive34.result || {};
      check(
        finalArchive34.phase === "done" &&
          result34.mediaDeleted === 7 &&
          result34.mediaFailed === 0 &&
          result34.imagesDeleted === 8 &&
          result34.imagesFailed === 0 &&
          result34.backupEntriesDeleted === 3 &&
          result34.backupEntriesFailed === 0 &&
          result34.backupFilesDeleted === 5 &&
          result34.backupBytesDeleted > 0 &&
          result34.stateBackup?.updated === true &&
          result34.inventoryAfter?.counts?.media === 0 &&
          result34.inventoryAfter?.counts?.images === 0 &&
          result34.inventoryAfter?.counts?.backupEntries === 0 &&
          result34.inventoryAfter?.backup?.stateBackup?.present === true,
        "Nettoyage terminé : 7 médias/archives supprimés (dont l'archive au-delà de la page 20), 8 images TikTok, 3 entrées Dropbox (5 fichiers), inventaire après vide et tkcdn-state.zip présent"
      );

      const mockAfter34 = await mockState();
      const remotePaths34 = mockAfter34.files.map((file) => file.path);
      check(
        !remotePaths34.includes(`/tk-cdn/${arc1}.zip`) &&
          !remotePaths34.includes(`/tk-cdn/${old1}.zip`) &&
          !remotePaths34.some((p) => p.startsWith(`/tk-cdn/${old2}/`)) &&
          remotePaths34.includes(`/tk-cdn/${keepId}.zip`) &&
          remotePaths34.includes("/tk-cdn/tkcdn-state.zip") &&
          remotePaths34.includes("/tk-cdn/notes-important.txt") &&
          remotePaths34.includes("/content.json") &&
          remotePaths34.includes("/Autres/backup-comptes.zip"),
        "Dropbox après : archives des anciens médias et dossier supprimés ; keepId, tkcdn-state.zip, fichier inconnu et données hors /tk-cdn intacts"
      );
      const deletedDropbox34 = [...new Set(mockAfter34.hits.dropboxDeletePaths || [])].sort();
      check(
        deletedDropbox34.join(",") === [`/tk-cdn/${arc1}.zip`, `/tk-cdn/${old1}.zip`, `/tk-cdn/${old2}`].sort().join(","),
        "Appels de suppression Dropbox limités aux seules cibles sous /tk-cdn (jamais tkcdn-state.zip ni keepId.zip)"
      );
      check(
        !mockAfter34.images.some((image) => [arc1, arc2, recJob, oldDeep].some((id) => image.name.startsWith(`${id}-`))) &&
          mockAfter34.images.some((image) => image.name === `${keepId}-seg_00000`) &&
          Math.max(...(mockAfter34.hits.materialListPages || [1])) >= 21,
        "Images TikTok des archives supprimées (y compris l'archive ancienne de la page 21) ; image de la vidéo conservée intacte"
      );

      check(
        !fs.existsSync(path.join(DIR34, "outputs", arc1)) &&
          !fs.existsSync(path.join(DIR34, "outputs", arc2)) &&
          !fs.existsSync(path.join(DIR34, "outputs", recJob)) &&
          fs.existsSync(path.join(DIR34, "outputs", keepId, "master.m3u8")) &&
          fs.existsSync(path.join(DIR34, "outputs", keepId, "enc.key")) &&
          fs.existsSync(path.join(DIR34, "outputs", keepId, "job.json")),
        "Fichiers locaux des archives supprimés (playlist, segments, clé, jeton public, job) ; vidéo conservée intacte"
      );
      const mediaDisk34 = JSON.parse(fs.readFileSync(path.join(DIR34, "data", "media.json"), "utf8"));
      const mediaItems34 = mediaDisk34.users?.[ADMIN_USER]?.items || {};
      check(
        ![arc1, arc2, recJob, old3].some((id) => Object.prototype.hasOwnProperty.call(mediaItems34, id)) &&
          Boolean(mediaItems34[keepId]) &&
          ![arc1, arc2, recJob, old3].some((id) => JSON.stringify(mediaDisk34).includes(token34(id === arc1 ? "arc1" : id === arc2 ? "arc2" : id === recJob ? "recjob" : "old3"))),
        "Fiches Médias et jetons publics des archives retirés ; fiche et jeton de la vidéo conservée intacts"
      );
      const mediaApi34 = await admin34.request("GET", "/api/media?light=1");
      const mediaItemsApi34 = Array.isArray(mediaApi34.data?.items) ? mediaApi34.data.items : [];
      check(
        ![arc1, arc2, recJob, old3, oldDeep].some((id) => mediaItemsApi34.some((item) => item.id === id)) &&
          mediaItemsApi34.some((item) => item.id === keepId),
        "Onglet Médias après nettoyage : plus aucune archive ciblée ni archive ancienne, vidéo conservée toujours présente"
      );

      const stateZip34 = await mockDownload("/tk-cdn/tkcdn-state.zip");
      const zipEntries34 = new Map((readZip(stateZip34) || []).map((entry) => [entry.name, entry.data]));
      const usersSaved34 = JSON.parse(zipEntries34.get("users.json")?.toString("utf8") || "{}");
      const mediaSaved34 = JSON.parse(zipEntries34.get("media.json")?.toString("utf8") || "{}");
      const manifestSaved34 = JSON.parse(zipEntries34.get("manifest.json")?.toString("utf8") || "{}");
      const savedItems34 = mediaSaved34.users?.[ADMIN_USER]?.items || {};
      const savedJobNames34 = [...zipEntries34.keys()].filter((name) => name.startsWith("jobs/"));
      check(
        manifestSaved34.format === "tkcdn-state" &&
          Array.isArray(usersSaved34.users) &&
          usersSaved34.users.some((user) => user.username === ADMIN_USER) &&
          usersSaved34.users.some((user) => user.username === BOB_USER) &&
          zipEntries34.has("workers.json") &&
          !savedJobNames34.some((name) => name.includes(arc1) || name.includes(recJob)) &&
          savedJobNames34.some((name) => name.includes(keepId)) &&
          Object.keys(savedItems34).includes(keepId) &&
          ![arc1, arc2, recJob, old3].some((id) => Object.prototype.hasOwnProperty.call(savedItems34, id)),
        "tkcdn-state.zip reconstruit et sain : comptes (admin + bob), workers et vidéo conservée gardés ; archives supprimées absentes (restauration sans résurrection)"
      );
      const journalDisk34 = JSON.parse(fs.readFileSync(path.join(DIR34, "data", "archive-cleanup.json"), "utf8"));
      const storageJs34 = fs.readFileSync(path.join(ROOT, "public", "js", "storage.js"), "utf8");
      check(
        /AbortController/.test(storageJs34) &&
          /fetchJsonWithTimeout/.test(storageJs34) &&
          /dialogPending/.test(storageJs34) &&
          /archive\.inventoryError/.test(storageJs34) &&
          /archiveCleanupDialogRetry/.test(storageJs34) &&
          /archiveCleanupDialogPlanB/.test(storageJs34) &&
          /ARCHIVE_DIALOG_MAX_WAIT_MS/.test(storageJs34) &&
          /libraryMode: planB \? "snapshot" : "full"/.test(storageJs34) &&
          /query\.set\("retry", "1"\)/.test(storageJs34),
        "Dashboard Stockage : délai maximal, réessai de la lecture complète et plan B sur les cibles confirmées (jamais de blocage définitif)"
      );
      check(
        journalDisk34.result?.inventoryBefore?.counts?.media === 7 &&
          journalDisk34.result?.inventoryAfter?.counts?.media === 0 &&
          Array.isArray(journalDisk34.log) &&
          journalDisk34.log.some((line) => line.text.includes("Inventaire avant")) &&
          journalDisk34.log.some((line) => line.text.includes("Inventaire après")) &&
          journalDisk34.log.some((line) => line.text.includes("supprimé")) &&
          !JSON.stringify(journalDisk34).includes(token34("arc1")) &&
          !JSON.stringify(journalDisk34).includes(token34("keep")),
        "Journal du nettoyage conservé sur disque : inventaire avant/après et éléments supprimés, sans jeton public en clair"
      );
    } finally {
      await stopServer(server34);
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }

    // TikTok lent puis en échec : l'inventaire local doit répondre tout de suite
    // et le nettoyage doit s'arrêter proprement avec un message clair.
    let server34b = null;
    try {
      await mockConfig({ tiktokListFail: true, tiktokListDelayMs: 2500 });
      server34b = await startServer(DIR34, 3341, {});
      const admin34b = makeClient(server34b.base);
      eq((await admin34b.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 34b (TikTok indisponible)");
      const started34b = Date.now();
      const quick34b = await admin34b.request("GET", "/api/archive-cleanup/inventory?remote=0");
      const elapsed34b = Date.now() - started34b;
      check(
        quick34b.status === 200 &&
          elapsed34b < 2000 &&
          Boolean(quick34b.data?.catalog) &&
          quick34b.data.catalog.pending === true,
        "TikTok lent ou indisponible : l'inventaire local répond immédiatement (moins de 2 s) sans attendre TikTok"
      );
      const failedFresh34b = await waitFor(
        async () => {
          const res = await admin34b.request("GET", "/api/archive-cleanup/inventory?fresh=1");
          const data = res.data;
          if (!data?.catalog || data.catalog.pending) return null;
          return data.catalog.error ? data : null;
        },
        30_000,
        "erreur de lecture complète TikTok"
      );
      check(
        Boolean(failedFresh34b.catalog.error) &&
          /TikTok|indisponible|refus/i.test(failedFresh34b.catalog.error) &&
          failedFresh34b.catalog.pending === false,
        "TikTok indisponible : message clair dans l'inventaire (library.error), sans blocage de l'interface"
      );
      const startFail34b = await admin34b.request("POST", "/api/archive-cleanup/start", {
        json: { confirmation: "SUPPRIMER" },
      });
      const failState34b = await waitFor(
        async () => {
          const res = await admin34b.request("GET", "/api/archive-cleanup/state");
          const st = res.data?.state;
          return st && !st.running && st.result ? st : null;
        },
        30_000,
        "abandon du nettoyage si TikTok est illisible"
      );
      check(
        startFail34b.status === 202 &&
          failState34b.phase === "error" &&
          /stockage|indisponible/i.test(failState34b.error || "") &&
          !/TikTok/i.test(failState34b.error || "") &&
          fs.existsSync(path.join(DIR34, "outputs", keepId, "job.json")),
        "Nettoyage abandonné sans aucune suppression quand la lecture complète TikTok échoue"
      );
    } finally {
      await stopServer(server34b);
      await mockConfig({ tiktokListFail: false, tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }

    // Lecture complète trop lente : délai maximal respecté, erreur affichée,
    // aucun redémarrage en boucle, puis plan B sur les cibles confirmées par
    // la lecture courte sans toucher au média du tableau de bord.
    const DIR34C = path.join(FULL_DIR, "run34c");
    fs.rmSync(DIR34C, { recursive: true, force: true });
    fs.mkdirSync(path.join(DIR34C, "outputs"), { recursive: true });
    fs.mkdirSync(path.join(DIR34C, "data"), { recursive: true });
    let server34c = null;
    try {
      const uid34c = (n) => `c0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const keepC = uid34c(1);
      const arcC = uid34c(2);
      const tokenC = (name) => `${name}Token_0123456789abcdefghijklmnopqrstuv`;
      createUserInDir(DIR34C, BOB_USER, BOB_PASS);
      const writeJobC = (id, job) => {
        const dir = path.join(DIR34C, "outputs", id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ id, ...job }, null, 2));
      };
      writeJobC(keepC, {
        status: "done",
        stage: "done",
        name: "Vidéo du tableau de bord",
        owner: ADMIN_USER,
        createdAt: Date.now() - 3600_000,
        segments: [],
        segmentsTotal: 1,
        segmentsUploaded: 1,
      });
      fs.writeFileSync(path.join(DIR34C, "outputs", keepC, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(DIR34C, "outputs", keepC, "enc.key"), Buffer.alloc(16, 0x4b));
      fs.writeFileSync(path.join(DIR34C, "outputs", keepC, "public-token"), tokenC("keep"));
      writeJobC(arcC, {
        status: "recovered",
        stage: "recovered",
        name: "Archive confirmée par la lecture courte",
        owner: ADMIN_USER,
        createdAt: Date.now() - 86_400_000,
        segments: [],
      });
      fs.writeFileSync(path.join(DIR34C, "outputs", arcC, "public-token"), tokenC("arc"));
      fs.writeFileSync(
        path.join(DIR34C, "data", "media.json"),
        JSON.stringify({
          version: 1,
          users: {
            [ADMIN_USER]: {
              seeded: true,
              folders: [],
              items: {
                [arcC]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Archive c", publicToken: tokenC("arc") },
                [keepC]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Vidéo du tableau de bord", publicToken: tokenC("keep") },
              },
            },
            [BOB_USER]: { seeded: true, folders: [], items: {} },
          },
        })
      );
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListFail: false });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { webUri: "arcc_0", name: `${arcC}-seg_00000`, fileId: "944001" },
            { webUri: "arcc_1", name: `${arcC}-seg_00001`, fileId: "944002" },
            { webUri: "keepc_0", name: `${keepC}-seg_00000`, fileId: "944003" },
          ],
        },
      });
      await mockCall("/__mock/seed-dropbox", {
        method: "POST",
        json: {
          files: [
            { path: "/tk-cdn/tkcdn-state.zip", data: "ancienne sauvegarde" },
            { path: `/tk-cdn/${keepC}.zip`, data: "archive conservee" },
          ],
        },
      });
      server34c = await startServer(DIR34C, 3342, { ARCHIVE_DEEP_LIBRARY_TIMEOUT_MS: "900" });
      const admin34c = makeClient(server34c.base);
      eq((await admin34c.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 34c (lecture complète lente et plan B)");
      const snapshot34c = await waitFor(
        async () => {
          const res = await admin34c.request("GET", "/api/archive-cleanup/inventory?remote=0");
          const lib = res.data?.catalog;
          return lib?.loaded && lib?.source === "snapshot" ? res.data : null;
        },
        15_000,
        "instantané court de la bibliothèque TikTok"
      );
      check(
        snapshot34c.counts?.media === 1 &&
          snapshot34c.counts?.images === 2 &&
          snapshot34c.media?.some((item) => item.id === arcC),
        "Lecture courte : l'archive confirmée (2 images) est visible avant toute lecture complète"
      );
      await mockConfig({ tiktokListDelayMs: 2500 });
      const slowStart34c = await admin34c.request("GET", "/api/archive-cleanup/inventory?fresh=1");
      check(
        slowStart34c.status === 200 && slowStart34c.data?.catalog?.pending === true,
        "Lecture complète TikTok lente : l'inventaire répond tout de suite en attente (pending)"
      );
      const timedOut34c = await waitFor(
        async () => {
          const res = await admin34c.request("GET", "/api/archive-cleanup/inventory?fresh=1");
          const lib = res.data?.catalog;
          return lib && !lib.pending && lib.error ? res.data : null;
        },
        10_000,
        "délai maximal de la lecture complète TikTok"
      );
      check(
        timedOut34c.catalog.timedOut === true &&
          /interrompue|délai maximal|indisponible/i.test(timedOut34c.catalog.error || "") &&
          !/TikTok|bibliothèque/i.test(timedOut34c.catalog.error || "") &&
          timedOut34c.catalog.pending === false,
        "Lecture complète TikTok trop lente : arrêt au délai maximal (900 ms en test), erreur claire et pending libéré"
      );
      const hits34cBefore = (await mockState()).hits.materialList;
      await sleep(400);
      const replay34cA = await admin34c.request("GET", "/api/archive-cleanup/inventory?fresh=1");
      const replay34cB = await admin34c.request("GET", "/api/archive-cleanup/inventory?fresh=1");
      const hits34cAfter = (await mockState()).hits.materialList;
      check(
        replay34cA.data?.catalog?.pending === false &&
          Boolean(replay34cA.data?.catalog?.error) &&
          replay34cB.data?.catalog?.pending === false &&
          Boolean(replay34cB.data?.catalog?.error) &&
          hits34cAfter === hits34cBefore,
        "Après un échec, le sondage automatique (?fresh=1) ne relance plus la lecture en boucle (aucun nouvel appel TikTok, erreur conservée)"
      );
      const logs34c = server34c.logs.join("");
      check(
        logs34c.includes("[archive-cleanup] lecture complète de la bibliothèque TikTok démarrée") &&
          logs34c.includes("[archive-cleanup] lecture complète TikTok échouée") &&
          logs34c.includes("budget"),
        "Console serveur : démarrage et échec (délai dépassé) de la lecture complète journalisés"
      );
      const planBStart34c = await admin34c.request("POST", "/api/archive-cleanup/start", {
        json: { confirmation: "SUPPRIMER", libraryMode: "snapshot" },
      });
      check(
        planBStart34c.status === 202 && planBStart34c.data?.state?.planB === true,
        "Plan B accepté (202) sur les cibles confirmées par la lecture courte"
      );
      const planBEnd34c = await waitFor(
        async () => {
          const res = await admin34c.request("GET", "/api/archive-cleanup/state");
          const st = res.data?.state;
          return st && !st.running && st.result ? st : null;
        },
        15_000,
        "fin du nettoyage plan B"
      );
      check(
        planBEnd34c.phase === "done" &&
          planBEnd34c.result?.planB === true &&
          planBEnd34c.result?.mediaDeleted === 1 &&
          planBEnd34c.result?.imagesDeleted === 2 &&
          planBEnd34c.result?.mediaFailed === 0 &&
          planBEnd34c.result?.inventoryAfter?.counts?.media === 0 &&
          planBEnd34c.result?.inventoryAfter?.counts?.images === 0,
        "Plan B terminé sans lecture complète : archive confirmée supprimée (2 images), inventaire après vide"
      );
      const mockAfter34c = await mockState();
      check(
        !mockAfter34c.images.some((image) => image.name.startsWith(`${arcC}-`)) &&
          mockAfter34c.images.some((image) => image.name === `${keepC}-seg_00000`) &&
          fs.existsSync(path.join(DIR34C, "outputs", keepC, "job.json")) &&
          fs.existsSync(path.join(DIR34C, "outputs", keepC, "master.m3u8")) &&
          !fs.existsSync(path.join(DIR34C, "outputs", arcC)) &&
          mockAfter34c.files.some((file) => file.path === `/tk-cdn/${keepC}.zip`) &&
          mockAfter34c.files.some((file) => file.path === "/tk-cdn/tkcdn-state.zip") &&
          planBEnd34c.log?.some((line) => /Plan B/i.test(line.text || "")),
        "Plan B sûr : archive supprimée ; vidéo du tableau de bord (job, playlist, image TikTok, Dropbox) et tkcdn-state.zip intacts"
      );
      const retry34c = await admin34c.request("GET", "/api/archive-cleanup/inventory?fresh=1&retry=1");
      check(
        retry34c.status === 200 && retry34c.data?.catalog?.pending === true,
        "Bouton Réessayer (?fresh=1&retry=1) : la lecture complète redémarre après un échec"
      );
    } finally {
      await stopServer(server34c);
      await mockConfig({ tiktokListFail: false, tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }

    // Lecture complète réussie une fois : le sondage répété de la fenêtre
    // (?fresh=1), même au-delà du TTL de sondage, ne doit jamais relancer
    // TikTok ni remettre pending=true ; le bouton de la fenêtre reste actif.
    const DIR34D = path.join(FULL_DIR, "run34d");
    fs.rmSync(DIR34D, { recursive: true, force: true });
    fs.mkdirSync(path.join(DIR34D, "outputs"), { recursive: true });
    fs.mkdirSync(path.join(DIR34D, "data"), { recursive: true });
    let server34d = null;
    try {
      const uid34d = (n) => `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const keepD = uid34d(1);
      const arcD = uid34d(2);
      const tokenD = (name) => `${name}Token_0123456789abcdefghijklmnopqrstuv`;
      createUserInDir(DIR34D, BOB_USER, BOB_PASS);
      const writeJobD = (id, job) => {
        const dir = path.join(DIR34D, "outputs", id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ id, ...job }, null, 2));
      };
      writeJobD(keepD, {
        status: "done",
        stage: "done",
        name: "Vidéo du tableau de bord",
        owner: ADMIN_USER,
        createdAt: Date.now() - 3600_000,
        segments: [],
        segmentsTotal: 1,
        segmentsUploaded: 1,
      });
      fs.writeFileSync(path.join(DIR34D, "outputs", keepD, "master.m3u8"), "#EXTM3U\n");
      fs.writeFileSync(path.join(DIR34D, "outputs", keepD, "enc.key"), Buffer.alloc(16, 0x4b));
      fs.writeFileSync(path.join(DIR34D, "outputs", keepD, "public-token"), tokenD("keep"));
      writeJobD(arcD, {
        status: "recovered",
        stage: "recovered",
        name: "Archive confirmée par la lecture complète",
        owner: ADMIN_USER,
        createdAt: Date.now() - 86_400_000,
        segments: [],
      });
      fs.writeFileSync(path.join(DIR34D, "outputs", arcD, "public-token"), tokenD("arc"));
      fs.writeFileSync(
        path.join(DIR34D, "data", "media.json"),
        JSON.stringify({
          version: 1,
          users: {
            [ADMIN_USER]: {
              seeded: true,
              folders: [],
              items: {
                [arcD]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Archive d", publicToken: tokenD("arc") },
                [keepD]: { folderId: null, description: "", trashedAt: null, createdAt: 1, updatedAt: 1, title: "Vidéo du tableau de bord", publicToken: tokenD("keep") },
              },
            },
            [BOB_USER]: { seeded: true, folders: [], items: {} },
          },
        })
      );
      await mockCall("/__mock/reset", { method: "POST", json: {} });
      await mockConfig({ tiktokListDelayMs: 0, tiktokListFail: false });
      await mockCall("/__mock/seed-images", {
        method: "POST",
        json: {
          images: [
            { webUri: "arcd_0", name: `${arcD}-seg_00000`, fileId: "954001" },
            { webUri: "arcd_1", name: `${arcD}-seg_00001`, fileId: "954002" },
            { webUri: "keepd_0", name: `${keepD}-seg_00000`, fileId: "954003" },
          ],
        },
      });
      await mockCall("/__mock/seed-dropbox", {
        method: "POST",
        json: {
          files: [
            { path: "/tk-cdn/tkcdn-state.zip", data: "ancienne sauvegarde" },
            { path: `/tk-cdn/${keepD}.zip`, data: "archive conservee" },
          ],
        },
      });
      server34d = await startServer(DIR34D, 3343, {});
      const admin34d = makeClient(server34d.base);
      eq((await admin34d.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 34d (sondage sans relance de la lecture complète)");
      const freshStart34d = await admin34d.request("GET", "/api/archive-cleanup/inventory?fresh=1");
      check(
        freshStart34d.status === 200 && freshStart34d.data?.catalog?.pending === true,
        "Sondage 34d : le premier inventaire ?fresh=1 démarre la lecture complète (pending=true)"
      );
      const freshDone34d = await waitFor(
        async () => {
          const res = await admin34d.request("GET", "/api/archive-cleanup/inventory?fresh=1");
          const data = res.data;
          return data?.catalog && !data.catalog.pending && data.catalog.full ? data : null;
        },
        20_000,
        "lecture complète réussie sur 34d"
      );
      check(
        freshDone34d.catalog.full === true &&
          freshDone34d.catalog.pending === false &&
          !freshDone34d.catalog.error &&
          freshDone34d.counts?.media === 1 &&
          freshDone34d.counts?.images === 2,
        "Sondage 34d : lecture complète réussie (1 archive, 2 images), pending=false, aucune erreur"
      );
      const hits34dBefore = (await mockState()).hits.materialList;
      const startsBefore34d = (server34d.logs.join("").match(/lecture complète de la bibliothèque TikTok démarrée/g) || []).length;
      // Attend au-delà de l'ancien TTL de 90 s qui relançait la lecture : avec
      // le TTL de sondage de 10 min, la lecture réussie doit être réutilisée.
      await sleep(91_000);
      const polled34d = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await admin34d.request("GET", "/api/archive-cleanup/inventory?fresh=1");
        polled34d.push(res.data);
        if (i < 2) await sleep(300);
      }
      const hits34dAfter = (await mockState()).hits.materialList;
      const startsAfter34d = (server34d.logs.join("").match(/lecture complète de la bibliothèque TikTok démarrée/g) || []).length;
      check(
        polled34d.every(
          (data) =>
            data?.catalog?.pending === false &&
            data?.catalog?.full === true &&
            !data?.catalog?.error &&
            data?.counts?.media === 1 &&
            data?.counts?.images === 2
        ) &&
          hits34dAfter === hits34dBefore &&
          startsBefore34d === 1 &&
          startsAfter34d === 1,
        "Après une lecture complète réussie, les ?fresh=1 espacés au-delà de l'ancien TTL de 90 s réutilisent le résultat (pending=false, full=true) sans aucun nouvel appel TikTok ni nouveau démarrage"
      );
      const storageJs34d = fs.readFileSync(path.join(ROOT, "public", "js", "storage.js"), "utf8");
      check(
        storageJs34d.includes("Boolean(lib.full) && !lib.pending && !lib.error") &&
          storageJs34d.includes("archive.dialogReadStartedAt = serverStartedAt") &&
          storageJs34d.includes("archiveDialogPlanB.hidden = !canPlanB") &&
          /réessayer la lecture complète[\s\S]{0,160}cible\(s\) confirmée\(s\)/.test(storageJs34d),
        "Fenêtre de confirmation : bouton actif dès que la lecture complète est prête, délai basé sur la lecture en cours, erreur + bouton plan B visibles après échec"
      );
    } finally {
      await stopServer(server34d);
      await mockConfig({ tiktokListFail: false, tiktokListDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z7. Textes neutres : pages publiques, dashboard, fichiers servis et réponses d'état");
  {
    const DIR_NEUTRAL = path.join(FULL_DIR, "run-neutral");
    fs.rmSync(DIR_NEUTRAL, { recursive: true, force: true });
    fs.mkdirSync(DIR_NEUTRAL, { recursive: true });
    let serverNeutral = null;
    try {
      serverNeutral = await startServer(DIR_NEUTRAL, 3344);
      const anonNeutral = makeClient(serverNeutral.base);
      const adminNeutral = makeClient(serverNeutral.base);
      eq((await adminNeutral.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur de contrôle des textes neutres");
      const forbiddenServed =
        /tiktok|hugging|dropbox|ad[-_\s]?site|adsite|creative[ _-]?library|biblioth|\bpng\b|\bbmp\b/i;
      const landingNeutral = await fetch(`${serverNeutral.base}/`, { headers: { Accept: "text/html" } });
      const loginNeutral = await anonNeutral.request("GET", "/login");
      const statusPageNeutral = await anonNeutral.request("GET", "/status.html");
      const playerPageNeutral = await anonNeutral.request("GET", "/player.html");
      const dashboardNeutral = await adminNeutral.request("GET", "/");
      const pagesNeutral = [
        ["landing", landingNeutral.status, await landingNeutral.text()],
        ["login", loginNeutral.status, String(loginNeutral.data || "")],
        ["status.html", statusPageNeutral.status, String(statusPageNeutral.data || "")],
        ["player.html", playerPageNeutral.status, String(playerPageNeutral.data || "")],
        ["dashboard", dashboardNeutral.status, String(dashboardNeutral.data || "")],
      ];
      const leaksPages = pagesNeutral.filter(([, , body]) => forbiddenServed.test(body)).map(([name]) => name);
      check(
        pagesNeutral.every(([, status]) => [200, 400, 401, 403, 404].includes(status)) &&
          pagesNeutral.every(([, , body]) => body.length > 0) &&
          leaksPages.length === 0,
        `Pages publiques et Dashboard sans aucun motif interdit (fuites : ${leaksPages.join(", ") || "aucune"})`
      );

      const walkPublic = (dir) => {
        const files = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) files.push(...walkPublic(abs));
          else if (/\.(html|css|js)$/i.test(entry.name)) files.push(abs);
        }
        return files;
      };
      const publicFilesNeutral = walkPublic(path.join(ROOT, "public"));
      const leaksSource = publicFilesNeutral
        .filter((abs) => forbiddenServed.test(fs.readFileSync(abs, "utf8")))
        .map((abs) => path.relative(ROOT, abs));
      check(
        publicFilesNeutral.length >= 15 && leaksSource.length === 0,
        `Tous les fichiers servis sous public/** (HTML, CSS, JS, commentaires et identifiants) sans motif interdit (fuites : ${leaksSource.join(", ") || "aucune"})`
      );

      const stateRoutesNeutral = [
        ["GET /api/auth/me", await adminNeutral.request("GET", "/api/auth/me")],
        ["GET /api/config", await adminNeutral.request("GET", "/api/config")],
        ["GET /api/status", await adminNeutral.request("GET", "/api/status")],
        ["GET /api/contents", await adminNeutral.request("GET", "/api/contents")],
        ["GET /api/media", await adminNeutral.request("GET", "/api/media")],
        ["GET /api/workers", await adminNeutral.request("GET", "/api/workers")],
        ["GET /api/storage", await adminNeutral.request("GET", "/api/storage")],
        ["GET /api/catalog/sweep", await adminNeutral.request("GET", "/api/catalog/sweep")],
        ["GET /api/archive-cleanup/inventory?remote=0", await adminNeutral.request("GET", "/api/archive-cleanup/inventory?remote=0")],
        ["GET /api/archive-cleanup/state", await adminNeutral.request("GET", "/api/archive-cleanup/state")],
        ["GET /api/legacy-cleanup/inventory?remote=0", await adminNeutral.request("GET", "/api/legacy-cleanup/inventory?remote=0")],
        ["GET /api/legacy-cleanup/state", await adminNeutral.request("GET", "/api/legacy-cleanup/state")],
      ];
      const collectBadKeys = (value, prefix, out) => {
        if (Array.isArray(value)) {
          value.forEach((entry, index) => collectBadKeys(entry, `${prefix}[${index}]`, out));
          return;
        }
        if (!value || typeof value !== "object") return;
        for (const [key, entry] of Object.entries(value)) {
          if (forbiddenServed.test(key)) out.push(`${prefix}.${key}`);
          collectBadKeys(entry, `${prefix}.${key}`, out);
        }
      };
      const badStatusNeutral = stateRoutesNeutral
        .filter(([, res]) => res.status !== 200 || !res.data || typeof res.data !== "object")
        .map(([label, res]) => `${label} (${res.status})`);
      const jsonKeyLeaksNeutral = [];
      const jsonValueLeaksNeutral = [];
      for (const [label, res] of stateRoutesNeutral) {
        const badKeys = [];
        collectBadKeys(res.data, label, badKeys);
        if (badKeys.length > 0) jsonKeyLeaksNeutral.push(...badKeys);
        const serialized = JSON.stringify(res.data ?? "");
        if (forbiddenServed.test(serialized)) {
          const match = serialized.match(forbiddenServed);
          jsonValueLeaksNeutral.push(`${label} (${match ? match[0] : "motif"})`);
        }
      }
      check(
        badStatusNeutral.length === 0 &&
          jsonKeyLeaksNeutral.length === 0 &&
          jsonValueLeaksNeutral.length === 0,
        `Réponses JSON des routes de config et d'état (config, status, contents, media, workers, storage, sweep, nettoyages) sans clé ni valeur interdite (HTTP : ${badStatusNeutral.join(", ") || "ok"} ; clés : ${jsonKeyLeaksNeutral.slice(0, 6).join(", ") || "aucune"} ; valeurs : ${jsonValueLeaksNeutral.slice(0, 6).join(", ") || "aucune"})`
      );

      const badTokenUuid = "00000000-0000-4000-8000-000000000000";
      const errorResponsesNeutral = [
        await anonNeutral.request("GET", `/api/public/status/${badTokenUuid}`),
        await anonNeutral.request("GET", "/api/public/status/invalide"),
        await anonNeutral.request("GET", `/api/public/player/${badTokenUuid}/master.m3u8?t=invalide`),
        await anonNeutral.request("POST", "/api/auth/login", { json: {} }),
        await anonNeutral.request("GET", `/player.html?job=${badTokenUuid}&t=invalide`),
        await anonNeutral.request("GET", "/partage/invalide"),
      ];
      const errorLeakRe = /tiktok|hugging\s*face|dropbox|ad[-_\s]?site|\bpng\b|\bbmp\b|biblioth|library|segment|ffmpeg|\bhls\b|aes(?:-128)?|tiktok_|dropbox_/i;
      const errorBodiesNeutral = errorResponsesNeutral.map((res) =>
        typeof res.data === "string" ? res.data : JSON.stringify(res.data || "")
      );
      check(
        errorResponsesNeutral.every((res) => res.status >= 400 && res.status < 500) &&
          errorBodiesNeutral.every((body) => body.length > 0 && !errorLeakRe.test(body)),
        "Réponses d'erreur publiques (player, statut, connexion, partage) génériques, sans nom de service, format ni détail interne"
      );
      const decoderNeutral = await anonNeutral.request("GET", "/js/png-payload.js");
      check(
        [401, 404].includes(decoderNeutral.status) &&
          !fs.existsSync(path.join(ROOT, "public", "js", "png-payload.js")),
        "Ancien décodeur interne retiré des fichiers publics (aucun indice sur le format de stockage)"
      );
    } finally {
      await stopServer(serverNeutral);
    }
  }

  console.log("7z8. Annulation d'une conversion en cours : worker arrêté, nettoyage, listes et interface");
  {
    const HF_MOCK_TOKEN = "hf_mock_token_test_0123456789";
    const DIR_CANCEL = path.join(FULL_DIR, "run-cancel");
    const DIR_CANCEL_WORKER = path.join(FULL_DIR, "worker-cancel");
    const PORT_CANCEL = 3345;
    const forbiddenCancel =
      /tiktok|hugging|dropbox|ad[-_\s]?site|adsite|creative[ _-]?library|biblioth|\bpng\b|\bbmp\b/i;
    const errorLeakCancel =
      /tiktok|hugging\s*face|dropbox|ad[-_\s]?site|\bpng\b|\bbmp\b|biblioth|library|segment|ffmpeg|\bhls\b|aes(?:-128)?|tiktok_|dropbox_/i;
    let serverCancel = null;
    let workerCancel = null;
    try {
      fs.rmSync(DIR_CANCEL, { recursive: true, force: true });
      fs.rmSync(DIR_CANCEL_WORKER, { recursive: true, force: true });
      fs.mkdirSync(DIR_CANCEL, { recursive: true });
      fs.mkdirSync(DIR_CANCEL_WORKER, { recursive: true });
      createUserInDir(DIR_CANCEL, BOB_USER, BOB_PASS);
      const cancelSample = path.join(FULL_DIR, "sample-cancel.mp4");
      const genCancel = spawnSync(
        FFMPEG,
        [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
          "-f", "lavfi", "-i", "sine=frequency=440",
          "-t", "24", "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-keyint_min", "25",
          "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k",
          "-movflags", "+faststart",
          cancelSample,
        ],
        { encoding: "utf8" }
      );
      check(
        genCancel.status === 0 && fs.existsSync(cancelSample),
        "Échantillon 24 s généré pour le test d'annulation"
      );
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
      await mockConfig({ hfToken: HF_MOCK_TOKEN, hfCommitDelayMs: 1200 });
      serverCancel = await startServer(DIR_CANCEL, PORT_CANCEL, {
        WORKER_LOCAL: "0",
        WORKER_DISTRIBUTED: "on",
        WORKER_LEASE_SECONDS: "20",
        HF_TOKEN: HF_MOCK_TOKEN,
        HF_REPO: HF_DEFAULT_REPO,
      });
      const adminC = makeClient(serverCancel.base);
      const bobC = makeClient(serverCancel.base);
      const anonC = makeClient(serverCancel.base);
      eq((await adminC.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur d'annulation");
      eq((await bobC.login(BOB_USER, BOB_PASS)).status, 200, "Connexion bob sur le serveur d'annulation");
      const wC = await adminC.request("POST", "/api/workers", {
        json: { name: "Worker annulation", concurrency: 1 },
      });
      const tokenC = wC.data?.token || "";
      const workerIdC = wC.data?.worker?.id || "";
      check(wC.status === 201 && Boolean(tokenC), "Worker créé pour le test d'annulation");
      workerCancel = await startWorkerProcess(DIR_CANCEL_WORKER, {
        WORKER_SERVER_URL: serverCancel.base,
        WORKER_TOKEN: tokenC,
        WORKER_NAME: "Worker annulation",
        WORKER_CONCURRENCY: "1",
        WORKER_POLL_MS: "100",
        WORKER_HEARTBEAT_MS: "300",
      });
      await waitFor(
        async () => {
          const view = (await adminC.request("GET", "/api/workers")).data?.workers?.find(
            (w) => w.id === workerIdC
          );
          return view?.online;
        },
        10_000,
        "connexion du worker d'annulation"
      );
      const callWorkerC = async (pathname, { method = "POST", body } = {}) => {
        const res = await fetch(`${serverCancel.base}${pathname}`, {
          method,
          headers: {
            Authorization: `Bearer ${tokenC}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
      };

      // ----- A) Job réel sur le worker : annulation en pleine conversion -----
      const up = startUploadRequest(
        adminC,
        serverCancel.base,
        cancelSample,
        "Film à annuler.mp4",
        2
      );
      const upRes = await up.promise;
      check(
        upRes.status === 202 && upRes.data?.jobId === up.id,
        "Envoi relayé accepté (202) pour le job à annuler"
      );
      const midJob = await waitFor(
        async () => {
          const res = await adminC.request("GET", `/api/jobs/${up.id}`);
          const job = res.data;
          return ["converting", "uploading"].includes(job?.status) &&
            job?.workerName === "Worker annulation" &&
            Number(job?.segmentsUploaded) >= 1
            ? job
            : null;
        },
        30_000,
        "premier groupe de segments du job à annuler"
      );
      check(
        midJob.active === true && ["converting", "uploading"].includes(midJob.status),
        "Le job tourne réellement sur le worker avant l'annulation"
      );
      const mainDir = path.join(DIR_CANCEL, "outputs", up.id);
      const midDisk = JSON.parse(fs.readFileSync(path.join(mainDir, "job.json"), "utf8"));
      const leaseMain = midDisk.leaseId;
      const stateBeforeCancel = await mockState();
      check(
        Boolean(leaseMain) &&
          midDisk.workerName === "Worker annulation" &&
          fs.existsSync(path.join(mainDir, "enc.key")) &&
          stateBeforeCancel.hfFiles.length >= 1 &&
          stateBeforeCancel.hfFiles.every((file) => HF_PATH_RE.test(file.path)),
        "Avant annulation : bail actif, clé locale présente et segments déjà envoyés sur le stockage"
      );

      const bobDeny = await bobC.request("POST", `/api/contents/${up.id}/cancel`);
      check(
        bobDeny.status === 404 && !fs.existsSync(path.join(DIR_CANCEL, "outputs", up.id, "master.m3u8")),
        "Un autre utilisateur ne peut pas annuler la conversion (404)"
      );
      const anonDeny = await anonC.request("POST", `/api/contents/${up.id}/cancel`);
      eq(anonDeny.status, 401, "Annulation sans session refusée (401)");
      const badIdCancel = await adminC.request("POST", "/api/contents/pas-un-identifiant/cancel");
      eq(badIdCancel.status, 400, "Annulation avec identifiant invalide refusée (400)");

      const cancelRes = await adminC.request("POST", `/api/contents/${up.id}/cancel`);
      check(
        cancelRes.status === 200 &&
          cancelRes.data?.ok === true &&
          cancelRes.data?.id === up.id &&
          cancelRes.data?.status === "cancelled" &&
          /annulée/i.test(cancelRes.data?.message || "") &&
          !errorLeakCancel.test(JSON.stringify(cancelRes.data)),
        "Annulation réussie (200) : statut terminal cancelled et message neutre « Conversion annulée »"
      );
      const cancelledJobRes = await adminC.request("GET", `/api/jobs/${up.id}`);
      const cancelledJob = cancelledJobRes.data || {};
      check(
        cancelledJobRes.status === 200 &&
          cancelledJob.status === "cancelled" &&
          cancelledJob.stage === "cancelled" &&
          cancelledJob.active === false &&
          cancelledJob.stageLabel === "Conversion annulée" &&
          cancelledJob.stageHint === "La conversion a été annulée." &&
          cancelledJob.error === "Conversion annulée." &&
          cancelledJob.percent == null,
        "Vue du job annulé : statut terminal distinct de error, libellé clair « Conversion annulée »"
      );
      const diskCancelled = JSON.parse(fs.readFileSync(path.join(mainDir, "job.json"), "utf8"));
      check(
        diskCancelled.status === "cancelled" &&
          diskCancelled.stage === "cancelled" &&
          diskCancelled.leaseId === null &&
          diskCancelled.leasedAt === null &&
          diskCancelled.leaseExpiresAt === null &&
          diskCancelled.workerId === null &&
          diskCancelled.workerName === null &&
          diskCancelled.retry === null &&
          Array.isArray(diskCancelled.segments) &&
          diskCancelled.segments.length === 0 &&
          Array.isArray(diskCancelled.bundles) &&
          diskCancelled.bundles.length === 0 &&
          diskCancelled.segmentsUploaded === 0 &&
          diskCancelled.segmentsTotal === 0 &&
          diskCancelled.error === "Conversion annulée.",
        "Bail libéré et état nettoyé dans job.json (leaseId/workerId/retry/segments vides, statut cancelled)"
      );
      const localAfterCancel = fs.existsSync(mainDir) ? fs.readdirSync(mainDir) : [];
      check(
        localAfterCancel.length === 1 && localAfterCancel[0] === "job.json" &&
          !fs.existsSync(path.join(mainDir, "enc.key")) &&
          !fs.existsSync(path.join(mainDir, "master.m3u8")) &&
          !fs.existsSync(path.join(mainDir, "source")),
        "Sortie partielle locale supprimée (seul job.json reste, plus de clé, playlist ni source)"
      );
      const contentsAfter = await adminC.request("GET", "/api/contents");
      const mediaAfter = await adminC.request("GET", "/api/media");
      const statusAfter = await adminC.request("GET", "/api/status");
      const statusEntry = statusAfter.data?.jobs?.find((job) => job.id === up.id);
      check(
        !contentsAfter.data?.contents?.some((content) => content.id === up.id) &&
          !mediaAfter.data?.items?.some((item) => item.id === up.id) &&
          statusEntry?.status === "cancelled" &&
          statusEntry?.active === false &&
          statusEntry?.stageLabel === "Conversion annulée" &&
          statusAfter.data?.activeCount === 0,
        "Média retiré des listes Médias et Contenus, job annulé visible dans Status hors conversions actives"
      );
      const segAfterCancel = await adminC.request("GET", `/api/media/${up.id}/segments`);
      eq(segAfterCancel.status, 404, "Fichiers d'un média annulé introuvables (404)");
      const cancelAgain = await adminC.request("POST", `/api/contents/${up.id}/cancel`);
      check(
        cancelAgain.status === 409 && !errorLeakCancel.test(JSON.stringify(cancelAgain.data || {})),
        "Annuler un job déjà annulé est refusé proprement (409, message neutre)"
      );

      const progressAfter = await callWorkerC(`/api/workers/jobs/${up.id}/progress`, {
        body: { leaseId: leaseMain, status: "converting", stage: "converting", convertOutTime: 12 },
      });
      const segmentAfter = await callWorkerC(`/api/workers/jobs/${up.id}/segment`, {
        body: { leaseId: leaseMain },
      });
      const bundleAfter = await callWorkerC(`/api/workers/jobs/${up.id}/bundle`, {
        body: { leaseId: leaseMain },
      });
      const completeAfter = await callWorkerC(`/api/workers/jobs/${up.id}/complete`, {
        body: { leaseId: leaseMain, playlist: "#EXTM3U" },
      });
      const failAfter = await callWorkerC(`/api/workers/jobs/${up.id}/fail`, {
        body: { leaseId: leaseMain, error: "test" },
      });
      const sourceAfter = await fetch(`${serverCancel.base}/api/workers/jobs/${up.id}/source`, {
        headers: { Authorization: `Bearer ${tokenC}`, "X-Worker-Lease": leaseMain },
      });
      const heartbeatAfter = await callWorkerC("/api/workers/heartbeat", {
        body: {
          name: "Worker annulation",
          concurrency: 1,
          running: [{ jobId: up.id, leaseId: leaseMain }],
        },
      });
      check(
        progressAfter.status === 410 &&
          segmentAfter.status === 410 &&
          bundleAfter.status === 410 &&
          completeAfter.status === 410 &&
          failAfter.status === 410 &&
          sourceAfter.status === 410 &&
          progressAfter.data?.error === "Traitement annulé." &&
          segmentAfter.data?.error === "Traitement annulé." &&
          heartbeatAfter.status === 200 &&
          Array.isArray(heartbeatAfter.data?.invalidLeases) &&
          heartbeatAfter.data.invalidLeases.includes(up.id),
        "Après annulation, le worker reçoit 410 « Traitement annulé. » sur progression, segment, bundle, finalisation, échec et source ; le heartbeat signale le bail invalide"
      );

      await waitFor(
        () => workerCancel.logs.join("").includes(`job ${up.id} arrêté`),
        15_000,
        "arrêt du job côté worker"
      );
      const workerLogC = workerCancel.logs.join("");
      check(
        new RegExp(`job ${up.id} arrêté`).test(workerLogC) &&
          !/Unhandled|ERR_UNHANDLED/i.test(workerLogC),
        "Le worker réel s'arrête sur le job annulé (arrêt FFmpeg, aucune erreur non gérée)"
      );
      await waitFor(
        async () => {
          const state = await mockState();
          return state.hfFiles.length === 0 ? state : null;
        },
        15_000,
        "suppression des fichiers distants du job annulé"
      );
      const stateAfterCancel = await mockState();
      check(
        stateAfterCancel.hfFiles.length === 0 &&
          stateAfterCancel.hits.hfDelete >= 1 &&
          stateAfterCancel.hits.hfDeleteFiles >= 1,
        "Segments déjà envoyés supprimés du stockage (commit de suppression, dépôt vide pour ce job)"
      );
      await waitFor(
        () => !fs.existsSync(path.join(DIR_CANCEL_WORKER, "outputs", up.id)),
        10_000,
        "nettoyage du dossier local du worker"
      );
      check(
        !fs.existsSync(path.join(DIR_CANCEL_WORKER, "outputs", up.id)),
        "Dossier de travail local du worker nettoyé après annulation"
      );
      await sleep(900);
      const finalDisk = JSON.parse(fs.readFileSync(path.join(mainDir, "job.json"), "utf8"));
      const lateClaim = await callWorkerC("/api/workers/claim", {
        body: { name: "Worker annulation", concurrency: 1 },
      });
      check(
        finalDisk.status === "cancelled" &&
          finalDisk.leaseId === null &&
          Number(finalDisk.attempts) === Number(midDisk.attempts) &&
          lateClaim.status === 200 &&
          lateClaim.data?.job === null &&
          !/remis en file/i.test(serverCancel.logs.join("")),
        "Un job annulé n'est jamais repris ni remis en file (aucun nouveau bail, aucun retry, claim vide)"
      );

      // ----- B) Propriétaire non-admin et admin : droits, sortie locale, refus 409 -----
      const writeActiveJob = (id, owner, overrides = {}) => {
        const dir = path.join(DIR_CANCEL, "outputs", id);
        fs.mkdirSync(dir, { recursive: true });
        const now = Date.now();
        const job = {
          id,
          owner,
          name: "Conversion en cours.mp4",
          status: "converting",
          stage: "converting",
          queue: "distributed",
          sourceMode: "relay",
          storage: "hf",
          createdAt: now,
          segments: [],
          bundles: [],
          segmentsTotal: 12,
          segmentsUploaded: 3,
          leaseId: `bail-${id.slice(0, 8)}`,
          leasedAt: now,
          leaseExpiresAt: now + 3600_000,
          workerId: "worker-test",
          workerName: "Worker test",
          attempts: 1,
          ...overrides,
        };
        fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job, null, 2));
        fs.writeFileSync(path.join(dir, "master.m3u8"), "#EXTM3U\n");
        fs.writeFileSync(path.join(dir, "enc.key"), Buffer.alloc(16, 7));
        fs.writeFileSync(path.join(dir, "source"), "source partielle");
        fs.writeFileSync(path.join(dir, "seg_00000.ts"), "segment partiel");
        return job;
      };
      const adminOwnedId = crypto.randomUUID();
      writeActiveJob(adminOwnedId, ADMIN_USER, { name: "Film admin en cours.mp4" });
      const bobOnAdmin = await bobC.request("POST", `/api/contents/${adminOwnedId}/cancel`);
      check(
        bobOnAdmin.status === 404 && fs.existsSync(path.join(DIR_CANCEL, "outputs", adminOwnedId, "source")),
        "Un non-propriétaire non-admin ne peut pas annuler le job d'un autre (404, fichiers intacts)"
      );
      const adminOwnCancel = await adminC.request("POST", `/api/contents/${adminOwnedId}/cancel`);
      const adminOwnDir = path.join(DIR_CANCEL, "outputs", adminOwnedId);
      const contentsAfterManual = await adminC.request("GET", "/api/contents");
      check(
        adminOwnCancel.status === 200 &&
          adminOwnCancel.data?.status === "cancelled" &&
          fs.readdirSync(adminOwnDir).every((name) => name === "job.json") &&
          !contentsAfterManual.data?.contents?.some((content) => content.id === adminOwnedId),
        "Le propriétaire annule sa propre conversion : statut cancelled et fichiers partiels locaux supprimés"
      );

      const bobOwnedId = crypto.randomUUID();
      writeActiveJob(bobOwnedId, BOB_USER, { name: "Film de bob en cours.mp4" });
      const adminCancelBob = await adminC.request("POST", `/api/contents/${bobOwnedId}/cancel`);
      const bobOwnDir = path.join(DIR_CANCEL, "outputs", bobOwnedId);
      const bobView = await bobC.request("GET", "/api/contents");
      check(
        adminCancelBob.status === 200 &&
          adminCancelBob.data?.status === "cancelled" &&
          fs.readdirSync(bobOwnDir).every((name) => name === "job.json") &&
          !bobView.data?.contents?.some((content) => content.id === bobOwnedId),
        "Un admin peut annuler la conversion d'un autre utilisateur ; elle disparaît aussi de ses listes"
      );
      const bobOwnedId2 = crypto.randomUUID();
      writeActiveJob(bobOwnedId2, BOB_USER, { name: "Film de bob 2.mp4" });
      const bobCancelOwn = await bobC.request("POST", `/api/contents/${bobOwnedId2}/cancel`);
      check(
        bobCancelOwn.status === 200 && bobCancelOwn.data?.status === "cancelled",
        "Un utilisateur non-admin peut annuler sa propre conversion"
      );

      const doneId = crypto.randomUUID();
      writeActiveJob(doneId, ADMIN_USER, {
        name: "Film terminé.mp4",
        status: "done",
        stage: "done",
        leaseId: null,
        leasedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        workerName: null,
      });
      const doneCancel = await adminC.request("POST", `/api/contents/${doneId}/cancel`);
      const doneDisk = JSON.parse(fs.readFileSync(path.join(DIR_CANCEL, "outputs", doneId, "job.json"), "utf8"));
      check(
        doneCancel.status === 409 &&
          doneDisk.status === "done" &&
          fs.existsSync(path.join(DIR_CANCEL, "outputs", doneId, "master.m3u8")),
        "Annuler un job terminé est refusé (409) sans toucher à ses fichiers"
      );
      fs.rmSync(path.join(DIR_CANCEL, "outputs", doneId), { recursive: true, force: true });

      // ----- C) Interface : boutons Convertir et fiche Média, confirmation, rafraîchissement, style -----
      const indexSrc = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      const appSrc = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
      const mediaSrc = fs.readFileSync(path.join(ROOT, "public", "js", "media.js"), "utf8");
      const statusSrc = fs.readFileSync(path.join(ROOT, "public", "js", "status.js"), "utf8");
      const styleSrc = fs.readFileSync(path.join(ROOT, "public", "style.css"), "utf8");
      check(
        indexSrc.includes('id="cancelConversionBtn"') &&
          indexSrc.includes("Annuler la conversion") &&
          indexSrc.includes('id="cancelConversionDialog"') &&
          indexSrc.includes('id="cancelConversionKeep"') &&
          indexSrc.includes('id="cancelConversionOk"') &&
          indexSrc.includes("Action définitive"),
        "Onglet Convertir : bouton Annuler la conversion et dialogue de confirmation avant annulation"
      );
      check(
        appSrc.includes("/api/contents/${encodeURIComponent(target.id)}/cancel") &&
          appSrc.includes("window.TkCancelConversion") &&
          appSrc.includes('job.status === "cancelled"') &&
          appSrc.includes("Conversion annulée.") &&
          appSrc.includes("TkStatus?.refresh") &&
          appSrc.includes("TkMedia?.refreshIfLoaded") &&
          appSrc.includes("TkContents?.refreshIfLoaded") &&
          appSrc.includes("forgetActiveJob"),
        "Convertir : appel POST /cancel, gestion du statut cancelled, jeton de suivi arrêté et rafraîchissement Status/Médias/Contenus"
      );
      check(
        mediaSrc.includes('data-action="cancel-conversion"') &&
          mediaSrc.includes('data-action="sel-cancel-item"') &&
          mediaSrc.includes("requestCancelConversion") &&
          mediaSrc.includes("TkCancelConversion") &&
          mediaSrc.includes("Annuler la conversion") &&
          mediaSrc.includes('item.status === "cancelled"') &&
          statusSrc.includes('item.status === "cancelled"') &&
          statusSrc.includes("Annulée"),
        "Médias : bouton Annuler dans la fiche, la sélection et le menu pour une conversion en cours ; statut Annulée géré"
      );
      check(
        styleSrc.includes(".btn.cancel-btn") &&
          styleSrc.includes("139, 124, 255") &&
          styleSrc.includes(".dialog-icon.cancel-icon") &&
          /\.card-head \.btn\s*\{[^}]*width: 100%/.test(styleSrc),
        "Style sombre accent violet #8b7cff conservé (bouton, icône du dialogue, bouton pleine largeur sur mobile)"
      );
      const cancelUiLeaks = [
        ["index.html", indexSrc],
        ["js/app.js", appSrc],
        ["js/media.js", mediaSrc],
        ["js/status.js", statusSrc],
        ["style.css", styleSrc],
      ].filter(([, text]) => forbiddenCancel.test(text)).map(([name]) => name);
      check(
        cancelUiLeaks.length === 0,
        `Interface d'annulation neutre : aucune mention de service, stockage ou format (fuites : ${cancelUiLeaks.join(", ") || "aucune"})`
      );

      // ----- D) Disque du worker : dossiers orphelins nettoyés, source conservée gardée, suppression et hors ligne -----
      const workerOutputsC = path.join(DIR_CANCEL_WORKER, "outputs");
      const workerTmpC = path.join(DIR_CANCEL_WORKER, "tmp");
      fs.mkdirSync(workerTmpC, { recursive: true });
      const orphanWorkerId = crypto.randomUUID();
      const orphanWorkerDir = path.join(workerOutputsC, orphanWorkerId);
      fs.mkdirSync(orphanWorkerDir, { recursive: true });
      fs.writeFileSync(path.join(orphanWorkerDir, "source"), Buffer.alloc(64 * 1024, 1));
      fs.writeFileSync(path.join(orphanWorkerDir, "seg_00000.ts"), Buffer.alloc(4096, 2));
      fs.writeFileSync(path.join(orphanWorkerDir, "enc.key"), Buffer.alloc(16, 3));
      const orphanTmpFile = path.join(workerTmpC, `${orphanWorkerId}-probe.tmp`);
      const staleTmpFile = path.join(workerTmpC, "reste-ancien.tmp");
      fs.writeFileSync(orphanTmpFile, Buffer.alloc(1024, 4));
      fs.writeFileSync(staleTmpFile, Buffer.alloc(2048, 5));
      const staleDate = new Date(Date.now() - 48 * 3600 * 1000);
      fs.utimesSync(staleTmpFile, staleDate, staleDate);
      await waitFor(
        () =>
          !fs.existsSync(orphanWorkerDir) &&
          !fs.existsSync(orphanTmpFile) &&
          !fs.existsSync(staleTmpFile),
        10_000,
        "nettoyage des dossiers orphelins du worker"
      ).catch(() => {});
      check(
        !fs.existsSync(orphanWorkerDir) &&
          !fs.existsSync(orphanTmpFile) &&
          !fs.existsSync(staleTmpFile),
        "Worker : dossier d'un job disparu du serveur et fichiers tmp du job supprimés automatiquement"
      );

      const retainedIdC = crypto.randomUUID();
      const retainedJobDir = path.join(DIR_CANCEL, "outputs", retainedIdC);
      fs.mkdirSync(retainedJobDir, { recursive: true });
      const retainedNow = Date.now();
      fs.writeFileSync(
        path.join(retainedJobDir, "job.json"),
        JSON.stringify(
          {
            id: retainedIdC,
            owner: ADMIN_USER,
            name: "Film source conservée.mp4",
            status: "error",
            stage: "error",
            queue: "distributed",
            sourceMode: "relay",
            storage: "hf",
            createdAt: retainedNow,
            finishedAt: retainedNow,
            error: "Échec temporaire",
            sourceRetained: {
              workerId: workerIdC,
              workerName: "Worker annulation",
              size: 65536,
              at: retainedNow,
            },
            segments: [],
            bundles: [],
            attempts: 1,
          },
          null,
          2
        )
      );
      const keptWorkerDir = path.join(workerOutputsC, retainedIdC);
      fs.mkdirSync(keptWorkerDir, { recursive: true });
      fs.writeFileSync(path.join(keptWorkerDir, "source"), Buffer.alloc(65536, 6));
      fs.writeFileSync(path.join(keptWorkerDir, "seg_00000.ts"), Buffer.alloc(2048, 7));
      fs.writeFileSync(path.join(keptWorkerDir, "source.chunk.0"), Buffer.alloc(2048, 8));
      fs.writeFileSync(path.join(keptWorkerDir, "enc.key"), Buffer.alloc(16, 9));
      fs.writeFileSync(path.join(keptWorkerDir, "master.m3u8"), "#EXTM3U\n");
      const keptTmpFile = path.join(workerTmpC, `${retainedIdC}-probe.tmp`);
      fs.writeFileSync(keptTmpFile, Buffer.alloc(128, 1));
      const hbKeep = await callWorkerC("/api/workers/heartbeat", {
        body: { name: "Worker annulation", concurrency: 1, running: [] },
      });
      check(
        hbKeep.status === 200 &&
          Array.isArray(hbKeep.data?.keepJobs) &&
          hbKeep.data.keepJobs.includes(retainedIdC) &&
          !hbKeep.data.keepJobs.includes(up.id),
        "Heartbeat : liste keepJobs du worker (source conservée incluse, job annulé exclu)"
      );
      await waitFor(
        () => {
          const names = fs.existsSync(keptWorkerDir) ? fs.readdirSync(keptWorkerDir) : [];
          return names.length === 1 && names[0] === "source" && !fs.existsSync(keptTmpFile);
        },
        10_000,
        "nettoyage du dossier conservé (source seule)"
      ).catch(() => {});
      const keptNames = fs.existsSync(keptWorkerDir) ? fs.readdirSync(keptWorkerDir) : [];
      check(
        keptNames.length === 1 &&
          keptNames[0] === "source" &&
          !fs.existsSync(keptTmpFile) &&
          !fs.existsSync(path.join(keptWorkerDir, "seg_00000.ts")) &&
          !fs.existsSync(path.join(keptWorkerDir, "source.chunk.0")),
        "Source conservée gardée sur le worker, segments .ts, morceaux et fichiers tmp du job retirés"
      );

      const delRetained = await adminC.request("DELETE", `/api/contents/${retainedIdC}`);
      await waitFor(
        () => !fs.existsSync(keptWorkerDir),
        10_000,
        "suppression de la source conservée après DELETE du média"
      ).catch(() => {});
      check(
        delRetained.status === 200 && !fs.existsSync(keptWorkerDir),
        "Suppression du média : la source conservée est effacée du worker au heartbeat suivant"
      );

      const cancelRetainedId = crypto.randomUUID();
      const cancelRetainedServerDir = path.join(DIR_CANCEL, "outputs", cancelRetainedId);
      fs.mkdirSync(cancelRetainedServerDir, { recursive: true });
      const cancelRetainedNow = Date.now();
      fs.writeFileSync(
        path.join(cancelRetainedServerDir, "job.json"),
        JSON.stringify(
          {
            id: cancelRetainedId,
            owner: ADMIN_USER,
            name: "Film actif source conservée.mp4",
            status: "converting",
            stage: "converting",
            queue: "distributed",
            sourceMode: "relay",
            storage: "hf",
            createdAt: cancelRetainedNow,
            leaseId: `bail-${cancelRetainedId.slice(0, 8)}`,
            leasedAt: cancelRetainedNow,
            leaseExpiresAt: cancelRetainedNow + 3600_000,
            workerId: workerIdC,
            workerName: "Worker annulation",
            attempts: 1,
            sourceRetained: {
              workerId: workerIdC,
              workerName: "Worker annulation",
              size: 65536,
              at: cancelRetainedNow,
            },
            segments: [],
            bundles: [],
          },
          null,
          2
        )
      );
      const cancelRetainedWorkerDir = path.join(workerOutputsC, cancelRetainedId);
      fs.mkdirSync(cancelRetainedWorkerDir, { recursive: true });
      fs.writeFileSync(path.join(cancelRetainedWorkerDir, "source"), Buffer.alloc(65536, 2));
      const cancelRetainedRes = await adminC.request(
        "POST",
        `/api/contents/${cancelRetainedId}/cancel`
      );
      await waitFor(
        () => !fs.existsSync(cancelRetainedWorkerDir),
        10_000,
        "suppression de la source conservée après annulation"
      ).catch(() => {});
      check(
        cancelRetainedRes.status === 200 &&
          cancelRetainedRes.data?.status === "cancelled" &&
          !fs.existsSync(cancelRetainedWorkerDir),
        "Annulation d'un job actif : la source conservée est effacée du worker au heartbeat suivant"
      );

      // Worker hors ligne au moment de la suppression : au redémarrage, le
      // dossier du job supprimé disparaît et la source d'un job conservé reste.
      await stopProcess(workerCancel.child);
      workerCancel = null;
      const offlineDeletedId = crypto.randomUUID();
      const offlineKeptId = crypto.randomUUID();
      const offlineJob = (id, retained, name) => {
        const dir = path.join(DIR_CANCEL, "outputs", id);
        fs.mkdirSync(dir, { recursive: true });
        const now = Date.now();
        fs.writeFileSync(
          path.join(dir, "job.json"),
          JSON.stringify(
            {
              id,
              owner: ADMIN_USER,
              name,
              status: "error",
              stage: "error",
              queue: "distributed",
              sourceMode: "relay",
              storage: "hf",
              createdAt: now,
              finishedAt: now,
              error: "Échec temporaire",
              sourceRetained: retained
                ? { workerId: workerIdC, workerName: "Worker annulation", size: 65536, at: now }
                : undefined,
              segments: [],
              bundles: [],
              attempts: 1,
            },
            null,
            2
          )
        );
      };
      offlineJob(offlineDeletedId, true, "Film supprimé hors ligne.mp4");
      offlineJob(offlineKeptId, true, "Film conservé hors ligne.mp4");
      const offlineDeletedWorkerDir = path.join(workerOutputsC, offlineDeletedId);
      const offlineKeptWorkerDir = path.join(workerOutputsC, offlineKeptId);
      for (const dir of [offlineDeletedWorkerDir, offlineKeptWorkerDir]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "source"), Buffer.alloc(65536, 3));
        fs.writeFileSync(path.join(dir, "seg_00001.ts"), Buffer.alloc(1024, 4));
      }
      const offlineDelete = await adminC.request("DELETE", `/api/contents/${offlineDeletedId}`);
      check(
        offlineDelete.status === 200 && fs.existsSync(offlineDeletedWorkerDir),
        "Suppression côté serveur pendant que le worker est hors ligne (dossier encore présent sur son disque)"
      );
      workerCancel = await startWorkerProcess(DIR_CANCEL_WORKER, {
        WORKER_SERVER_URL: serverCancel.base,
        WORKER_TOKEN: tokenC,
        WORKER_NAME: "Worker annulation",
        WORKER_CONCURRENCY: "1",
        WORKER_POLL_MS: "100",
        WORKER_HEARTBEAT_MS: "300",
      });
      await waitFor(
        () =>
          !fs.existsSync(offlineDeletedWorkerDir) &&
          fs.existsSync(offlineKeptWorkerDir) &&
          fs.existsSync(path.join(offlineKeptWorkerDir, "source")) &&
          !fs.existsSync(path.join(offlineKeptWorkerDir, "seg_00001.ts")),
        15_000,
        "nettoyage au redémarrage du worker hors ligne"
      ).catch(() => {});
      check(
        !fs.existsSync(offlineDeletedWorkerDir) &&
          fs.existsSync(path.join(offlineKeptWorkerDir, "source")) &&
          !fs.existsSync(path.join(offlineKeptWorkerDir, "seg_00001.ts")) &&
          workerCancel.logs.join("").includes(`dossier local orphelin supprimé : ${offlineDeletedId}`),
        "Worker redémarré après suppression hors ligne : dossier du job supprimé effacé, source conservée d'un autre job intacte"
      );
    } finally {
      await stopProcess(workerCancel?.child);
      await stopServer(serverCancel);
      await mockConfig({ hfCommitDelayMs: 0 }).catch(() => {});
      await mockCall("/__mock/reset", { method: "POST", json: {} }).catch(() => {});
    }
  }

  console.log("7z4. Sécurité : changement du mot de passe admin et invalidation des sessions");
  {
    const DIR32 = path.join(FULL_DIR, "run32");
    fs.rmSync(DIR32, { recursive: true, force: true });
    fs.mkdirSync(DIR32, { recursive: true });
    let server32 = null;
    let server32b = null;
    try {
      server32 = await startServer(DIR32, 3337);
      const admin32 = makeClient(server32.base, "192.0.2.132");
      eq((await admin32.login(ADMIN_USER, ADMIN_PASS)).status, 200, "Connexion admin sur le serveur 32 (rotation mot de passe)");
      const oldCookie = admin32.cookie;
      eq((await admin32.request("GET", "/api/auth/me")).status, 200, "Session admin valide avant changement du mot de passe");
      await stopServer(server32);
      server32 = null;
      const NEW_ADMIN_PASS = "Nouveau-Mot-De-Passe-Test-32!";
      server32b = await startServer(DIR32, 3337, { ADMIN_PASSWORD: NEW_ADMIN_PASS });
      const reused = await fetch(`${server32b.base}/api/auth/me`, { headers: { cookie: oldCookie } });
      const newAdmin32 = makeClient(server32b.base, "192.0.2.133");
      const newLogin = await newAdmin32.login(ADMIN_USER, NEW_ADMIN_PASS);
      check(
        reused.status === 401 && newLogin.status === 200,
        "Changer ADMIN_PASSWORD invalide les cookies existants (même avec SESSION_SECRET) et le nouveau mot de passe fonctionne"
      );
    } finally {
      await stopServer(server32);
      await stopServer(server32b);
    }
  }

  console.log("8. Vérification finale des journaux et du stockage local");
  const allLogs = [...mongooseLogs(mock.logs), ...serverLogs].join("\n");
  check(!allLogs.includes(ADMIN_PASS) && !allLogs.includes(BOB_PASS), "Aucun mot de passe en clair dans les journaux");
  check(!allLogs.includes("dbx_test_refresh") && !allLogs.includes("test-session"), "Aucun secret Dropbox/TikTok en clair dans les journaux");
} catch (err) {
  failures.push(`Erreur inattendue : ${err.message}`);
  console.error("ERREUR TEST :", err);
} finally {
  workerLogs.push(
    ...(worker5?.logs || []),
    ...(worker7?.logs || []),
    ...(worker8?.logs || []),
    ...(worker11?.logs || []),
    ...(worker11Shell?.logs || []),
    ...(worker11Url?.logs || [])
  );
  serverLogs = [
    ...(server1?.logs || []),
    ...(server2?.logs || []),
    ...(server3?.logs || []),
    ...(server4?.logs || []),
    ...(server5?.logs || []),
    ...(server6?.logs || []),
    ...(server7?.logs || []),
    ...(server8?.logs || []),
    ...(server9?.logs || []),
    ...(server10?.logs || []),
    ...(server12?.logs || []),
  ];
  await stopProcess(worker5?.child);
  await stopProcess(worker7?.child);
  await stopProcess(worker8?.child);
  await stopProcess(worker11?.child);
  await stopProcess(worker11Shell?.child);
  await stopProcess(worker11Url?.child);
  for (const dir of [DIR7_WORKER, DIR8_WORKER]) {
    const pid = readPidFile(path.join(dir, "worker.pid"));
    if (pid) await stopPid(pid);
  }
  for (const dir of [
    path.join(FULL_DIR, "worker11-data"),
    path.join(FULL_DIR, "worker11-data-shell"),
    path.join(FULL_DIR, "worker11-data-url"),
  ]) {
    const pid = readPidFile(path.join(dir, "worker.pid"));
    if (pid) await stopPid(pid);
  }
  await stopServer(server1);
  await stopServer(server2);
  await stopServer(server3);
  await stopServer(server4);
  await stopServer(server5);
  await stopServer(server6);
  await stopServer(server7);
  await stopServer(server8);
  await stopServer(server9);
  await stopServer(server10);
  await stopServer(server12);
  if (remoteSourceServer) {
    remoteSourceServer.close();
    remoteSourceServer.closeAllConnections?.();
  }
  try {
    mock.child.kill("SIGTERM");
  } catch {
    // déjà arrêté
  }
  if (telegramMock) {
    telegramMock.close();
    telegramMock.closeAllConnections?.();
  }
}

function mongooseLogs(logs) {
  return logs || [];
}

console.log("");
if (failures.length > 0) {
  console.log(`FULL_TESTS_FAILED (${pass} ok, ${failures.length} échec(s))`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
console.log(`FULL_TESTS_OK (${pass} vérifications)`);
process.exit(0);
