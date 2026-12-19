// Mise à jour d'un worker depuis le Dashboard, sans git ni GitHub : le worker
// interroge l'API authentifiée, télécharge le paquet ZIP, vérifie son empreinte
// SHA-256 et sa version, remplace ses fichiers puis redémarre.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { readZip } from "./archive.js";
import {
  computeWorkerVersionFromFiles,
  sha256Hex,
  WORKER_PACKAGE_FILES,
} from "./worker-package.js";

const MAX_PACKAGE_BYTES = 6 * 1024 * 1024;
const EXECUTABLE_FILES = new Set(["bin/tk.mjs", "scripts/install-tk.sh"]);

export class WorkerUpdateError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkerUpdateError";
  }
}

function authHeaders(token, name) {
  const headers = { Authorization: `Bearer ${token}` };
  if (name) headers["X-Worker-Name"] = name;
  return headers;
}

function baseUrl(serverUrl) {
  return String(serverUrl || "").trim().replace(/\/+$/, "");
}

export async function fetchWorkerPackageInfo({ serverUrl, token, name = "", timeoutMs = 15_000 }) {
  let res;
  try {
    res = await fetch(`${baseUrl(serverUrl)}/api/workers/package`, {
      headers: authHeaders(token, name),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new WorkerUpdateError(`Dashboard injoignable : ${err?.message || err}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new WorkerUpdateError(`Jeton refusé par le serveur (HTTP ${res.status}).`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new WorkerUpdateError(data?.error || `Serveur indisponible (HTTP ${res.status}).`);
  }
  if (!/^[0-9a-f]{12}$/.test(String(data.version || ""))) {
    throw new WorkerUpdateError("Réponse du serveur invalide : version du paquet manquante.");
  }
  if (!/^[0-9a-f]{64}$/.test(String(data.checksum || ""))) {
    throw new WorkerUpdateError("Réponse du serveur invalide : empreinte du paquet manquante.");
  }
  return {
    version: data.version,
    checksum: data.checksum,
    size: Number(data.size) || 0,
    files: Array.isArray(data.files) ? data.files : [],
  };
}

// Vérifie un paquet téléchargé (empreinte SHA-256, liste exacte des fichiers,
// version recalculée). Retourne { version, checksum, files: Map }.
export function verifyWorkerPackage(buffer, { checksum = "", version = "" } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new WorkerUpdateError("Paquet worker vide ou illisible.");
  }
  if (buffer.length > MAX_PACKAGE_BYTES) {
    throw new WorkerUpdateError("Paquet worker trop volumineux.");
  }
  if (!/^[0-9a-f]{64}$/i.test(String(checksum))) {
    throw new WorkerUpdateError("Empreinte du paquet manquante ou invalide.");
  }
  const actual = sha256Hex(buffer);
  if (actual !== String(checksum).toLowerCase()) {
    throw new WorkerUpdateError(
      "Empreinte du paquet invalide : le fichier téléchargé est corrompu ou altéré."
    );
  }
  let entries;
  try {
    entries = readZip(buffer, {
      maxEntries: WORKER_PACKAGE_FILES.length + 8,
      maxBytes: MAX_PACKAGE_BYTES,
    });
  } catch (err) {
    throw new WorkerUpdateError(err?.userMessage || err?.message || "Paquet ZIP invalide.");
  }
  const files = new Map();
  for (const entry of entries) {
    if (!WORKER_PACKAGE_FILES.includes(entry.name)) {
      throw new WorkerUpdateError(`Fichier inattendu dans le paquet : ${entry.name}.`);
    }
    if (files.has(entry.name)) {
      throw new WorkerUpdateError(`Fichier en double dans le paquet : ${entry.name}.`);
    }
    files.set(entry.name, entry.data);
  }
  if (files.size !== WORKER_PACKAGE_FILES.length) {
    throw new WorkerUpdateError("Le paquet worker est incomplet.");
  }
  const computed = computeWorkerVersionFromFiles(files);
  if (!computed) throw new WorkerUpdateError("Le paquet worker est incomplet.");
  if (version && computed !== String(version).toLowerCase()) {
    throw new WorkerUpdateError("Le paquet téléchargé ne correspond pas à la version annoncée.");
  }
  return { version: computed, checksum: actual, files };
}

export async function downloadWorkerPackage({
  serverUrl,
  token,
  name = "",
  expectedVersion = "",
  expectedChecksum = "",
  timeoutMs = 30_000,
}) {
  let res;
  try {
    res = await fetch(`${baseUrl(serverUrl)}/api/workers/package/download`, {
      headers: authHeaders(token, name),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new WorkerUpdateError(`Téléchargement du paquet impossible : ${err?.message || err}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new WorkerUpdateError(`Jeton refusé par le serveur (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new WorkerUpdateError(`Téléchargement du paquet refusé (HTTP ${res.status}).`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const headerChecksum = String(res.headers.get("x-worker-checksum") || "").toLowerCase();
  const headerVersion = String(res.headers.get("x-worker-version") || "").toLowerCase();
  const checksum = expectedChecksum || headerChecksum;
  const version = expectedVersion || headerVersion;
  if (headerChecksum && checksum && headerChecksum !== checksum.toLowerCase()) {
    throw new WorkerUpdateError("L'empreinte du paquet ne correspond pas à celle annoncée par le serveur.");
  }
  if (headerVersion && version && headerVersion !== version.toLowerCase()) {
    throw new WorkerUpdateError("La version du paquet a changé pendant le téléchargement.");
  }
  return verifyWorkerPackage(buffer, { checksum, version });
}

// Remplace les fichiers du worker de façon atomique fichier par fichier : tous
// les nouveaux fichiers sont écrits en .tmp puis renommés. Le .env, les données
// et les autres fichiers du dossier ne sont jamais touchés.
export async function applyWorkerFiles(root, files) {
  const rootResolved = path.resolve(root);
  for (const name of files.keys()) {
    if (!WORKER_PACKAGE_FILES.includes(name)) {
      throw new WorkerUpdateError(`Fichier refusé dans le paquet : ${name}.`);
    }
    const target = path.resolve(rootResolved, name);
    if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
      throw new WorkerUpdateError(`Chemin refusé dans le paquet : ${name}.`);
    }
  }
  const staged = [];
  try {
    for (const [name, data] of files) {
      const target = path.resolve(rootResolved, name);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.update-${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
      await fsp.writeFile(tmp, data, { mode: 0o644 });
      if (EXECUTABLE_FILES.has(name)) await fsp.chmod(tmp, 0o755).catch(() => {});
      staged.push({ tmp, target });
    }
    while (staged.length > 0) {
      const { tmp, target } = staged.shift();
      await fsp.rename(tmp, target);
    }
  } finally {
    for (const { tmp } of staged) await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function performWorkerUpdate({
  serverUrl,
  token,
  name = "",
  root,
  currentVersion = null,
  force = false,
  log = () => {},
}) {
  const info = await fetchWorkerPackageInfo({ serverUrl, token, name });
  if (!force && currentVersion && info.version === currentVersion) {
    return { updated: false, version: currentVersion, latestVersion: info.version };
  }
  log(`mise à jour disponible : ${currentVersion || "version inconnue"} → ${info.version}`);
  const { version, checksum, files } = await downloadWorkerPackage({
    serverUrl,
    token,
    name,
    expectedVersion: info.version,
    expectedChecksum: info.checksum,
  });
  if (version !== info.version) {
    throw new WorkerUpdateError("La version du paquet a changé pendant le téléchargement.");
  }
  await applyWorkerFiles(root, files);
  return {
    updated: true,
    version,
    checksum,
    previousVersion: currentVersion || null,
    latestVersion: info.version,
  };
}

// Lance un nouveau processus worker détaché depuis le dossier installé.
export function spawnWorkerProcess({
  root,
  env = process.env,
  execArgv = process.execArgv,
} = {}) {
  const entry = path.join(root, "worker.js");
  const child = spawn(process.execPath, [...execArgv, entry], {
    cwd: root,
    env: { ...env, TK_WORKER_UPDATED: "1" },
    detached: true,
    stdio: "inherit",
  });
  child.unref();
  return child;
}

export async function writeWorkerPidFile(pidPath, pid = process.pid) {
  await fsp.mkdir(path.dirname(pidPath), { recursive: true });
  await fsp.writeFile(pidPath, `${pid}\n`, { mode: 0o600 });
}

export function removeWorkerPidFile(pidPath, pid = process.pid) {
  try {
    const content = fs.readFileSync(pidPath, "utf8").trim();
    if (content === String(pid)) fs.rmSync(pidPath, { force: true });
  } catch {
    // fichier absent ou illisible
  }
}

async function looksLikeWorker(pid) {
  try {
    const cmdline = await fsp.readFile(`/proc/${pid}/cmdline`, "utf8");
    return cmdline.includes("worker.js");
  } catch {
    // /proc indisponible (système non Linux) : on fait confiance au fichier PID.
    return true;
  }
}

// Arrête le worker dont le PID est dans worker.pid (SIGTERM, puis SIGKILL après
// le délai). Un fichier PID périmé ou pointant sur un autre programme est retiré
// sans tuer le processus.
export async function stopWorkerByPidFile(pidPath, { timeoutMs = 8000 } = {}) {
  let pid = null;
  try {
    pid = Number(String(await fsp.readFile(pidPath, "utf8")).trim());
  } catch {
    return { wasRunning: false, pid: null };
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    await fsp.rm(pidPath, { force: true }).catch(() => {});
    return { wasRunning: false, pid: null };
  }
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (!alive || !(await looksLikeWorker(pid))) {
    await fsp.rm(pidPath, { force: true }).catch(() => {});
    return { wasRunning: false, pid: null };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // déjà arrêté
  }
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
    } catch {
      return { wasRunning: true, pid, stopped: true };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // déjà arrêté
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { wasRunning: true, pid, killed: true };
}
