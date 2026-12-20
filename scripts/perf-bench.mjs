// Mesure locale des performances du Dashboard avec un vrai serveur et le mock
// TikTok/Dropbox des tests. Crée un jeu de contenus terminés (job.json, clé,
// playlist, jeton public, fiches média), puis mesure :
// - le temps de démarrage ;
// - la latence et la taille des réponses des routes /api ;
// - le nombre d'appels à la bibliothèque TikTok par route ;
// - la taille transférée des fichiers statiques (identité, gzip, brotli) et
//   la prise en charge du cache HTTP (ETag / 304) ;
// - la consommation CPU au repos et pendant un sondage Status chaque seconde ;
// - la mémoire résidente (RSS) du serveur.
// Usage : node scripts/perf-bench.mjs [--jobs=100] [--segments=100] [--out=fichier.json]
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = process.cwd();
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    return match ? [match[1], match[2] ?? "1"] : [arg, "1"];
  })
);
const JOB_COUNT = Math.max(1, Number(args.jobs) || 100);
const SEGMENTS_PER_JOB = Math.max(1, Number(args.segments) || 100);
const PORT = Number(args.port) || 4731;
const MOCK_PORT = Number(args.mock) || 4732;
const PROXY_PORT = Number(args.proxy) || 4733;
const DIR = args.dir || "/tmp/tkcdn-perf-bench";
const OUT = args.out || path.join(DIR, "perf-result.json");
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
const ADMIN_USER = "admin";
const ADMIN_PASS = "bench-admin-pass-123";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mb(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(2));
}
function round(value, digits = 2) {
  return Number(value.toFixed(digits));
}

// ---------- Jeu de données ----------
function seedDataDir() {
  fs.rmSync(DIR, { recursive: true, force: true });
  const outputsDir = path.join(DIR, "outputs");
  const dataDir = path.join(DIR, "data");
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(DIR, "tmp"), { recursive: true });

  const now = Date.now();
  const mediaItems = {};
  const jobIds = [];
  for (let i = 0; i < JOB_COUNT; i++) {
    const id = crypto.randomUUID();
    jobIds.push(id);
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
    const createdAt = now - (JOB_COUNT - i) * 60000;
    const job = {
      id,
      token: crypto.randomBytes(16).toString("hex"),
      status: "done",
      stage: "done",
      name: `Vidéo de test ${i + 1}`,
      owner: ADMIN_USER,
      createdAt,
      finishedAt: createdAt + 45000,
      duration: 600 + i,
      size: 200 * 1024 * 1024,
      height: 720,
      width: 1280,
      segDuration: 6,
      segmentsTotal: segments.length,
      segmentsGenerated: segments.length,
      segmentsUploaded: segments.length,
      playerUrl: `/player.html?job=${id}`,
      segments,
    };
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify(job), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "master.m3u8"), "#EXTM3U\n#EXT-X-VERSION:3\n", { mode: 0o600 });
    const token = crypto.randomBytes(24).toString("base64url");
    fs.writeFileSync(path.join(dir, "enc.key"), crypto.randomBytes(16), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "public-token"), token, { mode: 0o600 });
    mediaItems[id] = {
      folderId: null,
      description: "",
      trashedAt: null,
      title: `Vidéo de test ${i + 1}`,
      createdAt,
      updatedAt: createdAt,
      publicToken: token,
    };
  }
  fs.writeFileSync(
    path.join(dataDir, "media.json"),
    JSON.stringify({ version: 1, users: { [ADMIN_USER]: { seeded: true, folders: [], items: mediaItems } } }),
    { mode: 0o600 }
  );
  return { outputsDir, jobIds };
}

// ---------- Mock + proxy compteur ----------
async function waitForHttp(url, timeoutMs = 20_000) {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // pas encore prêt
    }
    if (Date.now() - start > timeoutMs) throw new Error(`Timeout ${url}`);
    await sleep(25);
  }
}

function startMock() {
  const child = spawn(process.execPath, ["tests/full/mock-server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: "ignore",
  });
  return child;
}

function startCountingProxy() {
  const hits = { total: 0, materialList: 0 };
  const server = http.createServer((req, res) => {
    hits.total++;
    if (String(req.url || "").includes("/material/list/")) hits.materialList++;
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: MOCK_PORT,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end("proxy error");
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(PROXY_PORT, "127.0.0.1", () => resolve({ server, hits }));
  });
}

async function seedLibrary(jobIds) {
  // 3 contenus avec leurs images dans la bibliothèque (280 images = 6 pages
  // TikTok de 50) pour mesurer la pagination et le cache de listLibrary().
  const images = [];
  for (let j = 0; j < 3 && j < jobIds.length; j++) {
    const count = j < 2 ? SEGMENTS_PER_JOB : Math.max(1, SEGMENTS_PER_JOB - 20);
    for (let s = 0; s < count; s++) {
      images.push({ name: `${jobIds[j]}-seg_${String(s).padStart(5, "0")}` });
    }
  }
  if (images.length === 0) return;
  const res = await fetch(`${MOCK_BASE}/__mock/seed-images`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ images }),
  });
  if (!res.ok) throw new Error(`seed-images HTTP ${res.status}`);
}

// ---------- Serveur ----------
function makeServerEnv() {
  return {
    ...process.env,
    DATA_DIR: DIR,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    SESSION_SECRET: "perf-bench-secret-0123456789abcdef",
    TIKTOK_ORG_ID: "org_perf_bench",
    TIKTOK_COOKIE: "csrftoken=benchcsrf; sessionid=bench-session",
    TIKTOK_CSRF_TOKEN: "benchcsrf",
    DROPBOX_APP_KEY: "",
    DROPBOX_APP_SECRET: "",
    DROPBOX_REFRESH_TOKEN: "",
    MOCK_BASE: `http://127.0.0.1:${PROXY_PORT}`,
    NODE_ENV: "production",
  };
}

function startServer() {
  const child = spawn(
    process.execPath,
    ["--import", path.join(ROOT, "tests/full/hook.mjs"), "server.js"],
    { cwd: ROOT, env: makeServerEnv(), stdio: ["ignore", "pipe", "pipe"] }
  );
  const logs = [];
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  return { child, logs };
}

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  const cookie = res.headers.getSetCookie?.()[0] || res.headers.get("set-cookie") || "";
  const match = /tkcdn_session=([^;]+)/.exec(cookie);
  if (!res.ok || !match) throw new Error(`Connexion impossible (HTTP ${res.status})`);
  return `tkcdn_session=${match[1]}`;
}

async function apiGet(cookie, pathname) {
  const start = performance.now();
  const res = await fetch(`${BASE}${pathname}`, { headers: { cookie, "Accept-Encoding": "gzip, br" } });
  const body = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    ms: performance.now() - start,
    bytes: body.length,
    headers: res.headers,
  };
}

async function measureRoute(cookie, pathname, iterations, proxyHits) {
  const before = proxyHits.materialList;
  const durations = [];
  let bytes = 0;
  let status = 0;
  for (let i = 0; i < iterations; i++) {
    const res = await apiGet(cookie, pathname);
    status = res.status;
    durations.push(res.ms);
    bytes = res.bytes;
  }
  durations.sort((a, b) => a - b);
  const avg = durations.reduce((sum, value) => sum + value, 0) / durations.length;
  const p95 = durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))];
  return {
    status,
    iterations,
    avgMs: round(avg),
    p95Ms: round(p95),
    maxMs: round(durations[durations.length - 1]),
    bytes,
    tiktokListCallsPerCall: round((proxyHits.materialList - before) / iterations),
  };
}

// Requête HTTP brute (sans décompression automatique) pour mesurer les octets
// réellement transférés.
function rawGet(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: pathname, method: "GET", headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            wireBytes: Buffer.concat(chunks).length,
            ms: performance.now() - start,
            headers: res.headers,
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function readCpuTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(rest[11]) + Number(rest[12]);
  } catch {
    return 0;
  }
}

function readRssBytes(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return match ? Number(match[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  child.kill("SIGTERM");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// ---------- Déroulement ----------
const { jobIds } = seedDataDir();
const mock = startMock();
const proxy = await startCountingProxy();
let server = null;
try {
  await waitForHttp(`${MOCK_BASE}/__mock/state`);
  await seedLibrary(jobIds);

  const startedAt = performance.now();
  server = startServer();
  await waitForHttp(`${BASE}/login`, 30_000);
  const startupMs = performance.now() - startedAt;
  const pid = server.child.pid;
  const rssAfterStart = readRssBytes(pid);

  const cookie = await login();
  // Laisse la précompression des assets en arrière-plan se terminer pour
  // mesurer les routes au repos (sans concurrence CPU du démarrage).
  await sleep(Number(args.settle) >= 0 ? Number(args.settle) : 1200);

  // Passage à chaud (premier appel /api/status lance le cache de bibliothèque).
  for (const pathname of ["/api/status", "/api/contents", "/api/media", "/api/workers"]) {
    await apiGet(cookie, pathname);
  }
  await apiGet(cookie, `/api/jobs/${jobIds[0]}`);
  await sleep(400);

  const routes = {};
  routes["/api/status"] = await measureRoute(cookie, "/api/status", 15, proxy.hits);
  routes["/api/contents"] = await measureRoute(cookie, "/api/contents", 10, proxy.hits);
  routes["/api/media"] = await measureRoute(cookie, "/api/media", 10, proxy.hits);
  routes[`/api/jobs/:id`] = await measureRoute(cookie, `/api/jobs/${jobIds[0]}`, 15, proxy.hits);
  routes["/api/workers"] = await measureRoute(cookie, "/api/workers", 8, proxy.hits);
  routes["/api/config"] = await measureRoute(cookie, "/api/config", 15, proxy.hits);

  // Taille réellement transférée des réponses JSON (octets sur le réseau).
  const apiWire = {};
  for (const pathname of ["/api/status", "/api/contents"]) {
    const identity = await rawGet(pathname, { cookie, "Accept-Encoding": "identity" });
    const compressed = await rawGet(pathname, { cookie, "Accept-Encoding": "gzip, br" });
    apiWire[pathname] = {
      identityBytes: identity.wireBytes,
      encodedBytes: compressed.wireBytes,
      encoding: compressed.headers["content-encoding"] || "identity",
    };
  }

  const staticPaths = [
    "/",
    "/login",
    "/style.css",
    "/sw.js",
    "/js/library.js",
    "/js/media.js",
    "/js/contents.js",
    "/js/status.js",
    "/js/workers.js",
    "/js/app.js",
    "/vendor/hls.min.js",
  ];
  const assets = {};
  for (const pathname of staticPaths) {
    const auth = pathname === "/login" ? {} : { cookie };
    const identity = await rawGet(pathname, { ...auth, "Accept-Encoding": "identity" });
    const compressed = await rawGet(pathname, { ...auth, "Accept-Encoding": "gzip, br" });
    let conditional = { status: 0, wireBytes: 0 };
    const etag = compressed.headers.etag;
    if (etag) {
      conditional = await rawGet(pathname, {
        ...auth,
        "Accept-Encoding": "gzip, br",
        "If-None-Match": etag,
      });
    }
    assets[pathname] = {
      status: identity.status,
      identityBytes: identity.wireBytes,
      encodedBytes: compressed.wireBytes,
      encoding: compressed.headers["content-encoding"] || "identity",
      cacheControl: compressed.headers["cache-control"] || null,
      etag: etag || null,
      conditionalStatus: conditional.status,
      conditionalBytes: conditional.wireBytes,
    };
  }

  // CPU au repos (aucune requête) pendant 8 s.
  await sleep(2000);
  const idleTicksStart = readCpuTicks(pid);
  const idleStart = performance.now();
  await sleep(8000);
  const idleElapsed = (performance.now() - idleStart) / 1000;
  const idleTicksEnd = readCpuTicks(pid);
  const idleCpuPercent = round(((idleTicksEnd - idleTicksStart) / 100 / idleElapsed) * 100);
  const rssIdle = readRssBytes(pid);

  // Sondage Status chaque seconde pendant 12 s (comme l'onglet Status actif).
  const pollListBefore = proxy.hits.materialList;
  const pollTicksStart = readCpuTicks(pid);
  const pollStart = performance.now();
  const pollDurations = [];
  for (let i = 0; i < 12; i++) {
    const tick = performance.now();
    const res = await apiGet(cookie, "/api/status");
    pollDurations.push(res.ms);
    const wait = Math.max(0, 1000 - (performance.now() - tick));
    await sleep(wait);
  }
  const pollElapsed = (performance.now() - pollStart) / 1000;
  const pollTicksEnd = readCpuTicks(pid);
  const pollCpuPercent = round(((pollTicksEnd - pollTicksStart) / 100 / pollElapsed) * 100);
  const rssAfterPolling = readRssBytes(pid);

  const result = {
    date: new Date().toISOString(),
    seeded: { jobs: JOB_COUNT, segmentsPerJob: SEGMENTS_PER_JOB },
    startupMs: round(startupMs),
    memory: {
      rssAfterStartMb: mb(rssAfterStart),
      rssIdleMb: mb(rssIdle),
      rssAfterPollingMb: mb(rssAfterPolling),
    },
    routes,
    apiWire,
    assets,
    idle: {
      seconds: 8,
      cpuPercent: idleCpuPercent,
      tiktokListCalls: 0,
    },
    statusPolling: {
      seconds: round(pollElapsed),
      requests: pollDurations.length,
      cpuPercent: pollCpuPercent,
      avgMs: round(pollDurations.reduce((a, b) => a + b, 0) / pollDurations.length),
      tiktokListCalls: proxy.hits.materialList - pollListBefore,
    },
  };

  console.log(`\n=== Résultat benchmark (${JOB_COUNT} contenus × ${SEGMENTS_PER_JOB} segments) ===`);
  console.log(`Démarrage : ${result.startupMs} ms`);
  console.log(
    `Mémoire RSS : démarrage ${result.memory.rssAfterStartMb} Mo, repos ${result.memory.rssIdleMb} Mo, après sondages ${result.memory.rssAfterPollingMb} Mo`
  );
  for (const [name, data] of Object.entries(routes)) {
    console.log(
      `${name.padEnd(16)} ${String(data.avgMs).padStart(7)} ms moy. | p95 ${String(data.p95Ms).padStart(6)} ms | ${String(data.bytes).padStart(7)} o | ${data.tiktokListCallsPerCall} appel(s) listTikTok/requête`
    );
  }
  console.log("\nJSON des API (octets sur le réseau) :");
  for (const [name, data] of Object.entries(apiWire)) {
    console.log(
      `${name.padEnd(16)} ${String(data.identityBytes).padStart(8)} o identité | ${String(data.encodedBytes).padStart(8)} o ${data.encoding}`
    );
  }
  console.log("\nFichiers statiques (octets sur le réseau) :");
  for (const [name, data] of Object.entries(assets)) {
    console.log(
      `${name.padEnd(20)} ${String(data.identityBytes).padStart(8)} o identité | ${String(data.encodedBytes).padStart(8)} o ${data.encoding.padEnd(6)} | 304=${data.conditionalStatus} | cache=${data.cacheControl}`
    );
  }
  console.log(
    `\nCPU au repos : ${result.idle.cpuPercent} % | Sondage Status 1 s : ${result.statusPolling.cpuPercent} % CPU, ${result.statusPolling.tiktokListCalls} appel(s) listTikTok en ${result.statusPolling.seconds} s`
  );
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(`Résultats écrits dans ${OUT}`);
} finally {
  await stopChild(server?.child);
  proxy.server.close();
  await stopChild(mock);
}
