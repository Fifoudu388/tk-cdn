// Paquet de mise à jour d'un worker FFmpeg : liste exacte des fichiers source
// envoyés par le Dashboard, version calculée à partir de leur contenu et ZIP
// avec empreinte SHA-256. Le paquet ne contient aucun secret (.env, données,
// utilisateurs, jetons) : uniquement le code du worker.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createZip } from "./archive.js";

// Fichiers nécessaires au worker, à la commande `tk` et à son installation.
export const WORKER_PACKAGE_FILES = [
  "worker.js",
  "package.json",
  "package-lock.json",
  "bin/tk.mjs",
  "scripts/install-tk.sh",
  "lib/archive.js",
  "lib/bundle.js",
  "lib/config.js",
  "lib/disk.js",
  "lib/dropbox-store.js",
  "lib/env.js",
  "lib/ffmpeg.js",
  "lib/jobs.js",
  "lib/playlist.js",
  "lib/remote-media.js",
  "lib/png.js",
  "lib/telegram.js",
  "lib/tiktok.js",
  "lib/worker-package.js",
  "lib/worker-runner.js",
  "lib/worker-update.js",
];

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Empreinte stable du contenu des fichiers : identique côté Dashboard (source)
// et côté worker (fichiers installés). La version affichée est ses 12 premiers
// caractères hexadécimaux.
export function computeWorkerVersionFromFiles(files) {
  if (!(files instanceof Map)) return null;
  const hash = crypto.createHash("sha256");
  for (const name of WORKER_PACKAGE_FILES) {
    const data = files.get(name);
    if (!Buffer.isBuffer(data)) return null;
    hash.update(name);
    hash.update("\0");
    hash.update(sha256Hex(data));
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 12);
}

export function readWorkerFiles(root) {
  const files = new Map();
  for (const name of WORKER_PACKAGE_FILES) {
    files.set(name, fs.readFileSync(path.join(root, name)));
  }
  return files;
}

// Version des fichiers actuellement installés dans `root` (null si incomplets,
// par exemple sur une ancienne installation partielle).
export function computeInstalledWorkerVersion(root) {
  try {
    return computeWorkerVersionFromFiles(readWorkerFiles(root));
  } catch {
    return null;
  }
}

let cachedPackage = null;

// Construit (une seule fois par processus serveur) le paquet du worker.
export function getWorkerPackage({ root, refresh = false } = {}) {
  if (cachedPackage && !refresh) return cachedPackage;
  const files = readWorkerFiles(root);
  const version = computeWorkerVersionFromFiles(files);
  if (!version) throw new Error("Paquet worker incomplet : certains fichiers sont introuvables.");
  const entries = WORKER_PACKAGE_FILES.map((name) => ({ name, data: files.get(name) }));
  const buffer = createZip(entries);
  cachedPackage = {
    version,
    checksum: sha256Hex(buffer),
    size: buffer.length,
    files: [...WORKER_PACKAGE_FILES],
    buffer,
  };
  return cachedPackage;
}

export function workerPackageInfo({ root } = {}) {
  const pkg = getWorkerPackage({ root });
  return { version: pkg.version, checksum: pkg.checksum, size: pkg.size, files: pkg.files };
}

export function resetWorkerPackageCache() {
  cachedPackage = null;
}
