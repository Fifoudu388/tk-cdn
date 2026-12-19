#!/usr/bin/env node
// Commande « tk » d'une box worker : « tk update » met à jour le code du worker
// depuis le Dashboard (paquet + empreinte), sans git ni GitHub, puis relance le
// worker s'il tournait.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../lib/env.js";

const BIN_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
const ROOT = path.resolve(path.dirname(BIN_PATH), "..");

// Charge le .env du dossier du worker (résolu depuis le script, pas depuis le
// dossier courant) avant de lire les variables. Le shell reste prioritaire et
// aucune valeur n'est loguée.
loadEnvFile(ROOT);

// Même dossier de travail par défaut que worker.js (fichier worker.pid).
if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = path.join(os.tmpdir(), "tkcdn-worker");
}

const { config } = await import("../lib/config.js");
const { computeInstalledWorkerVersion } = await import("../lib/worker-package.js");
const {
  WorkerUpdateError,
  fetchWorkerPackageInfo,
  performWorkerUpdate,
  spawnWorkerProcess,
  stopWorkerByPidFile,
} = await import("../lib/worker-update.js");

function usage() {
  console.log(`Commandes tk (worker tk-cdn) :
  tk update [--force]   Vérifie la dernière version du worker sur le Dashboard,
                        télécharge le paquet, vérifie son empreinte, remplace le
                        code et relance le worker s'il tournait.
  tk version            Affiche la version installée du worker.
  tk help               Affiche cette aide.

Variables : WORKER_SERVER_URL et WORKER_TOKEN (variables ou fichier .env du
dossier du worker). Le worker est relancé automatiquement si son PID est dans
<DATA_DIR>/worker.pid.`);
}

function readWorkerConfig() {
  const serverUrl = String(process.env.WORKER_SERVER_URL || "").trim().replace(/\/+$/, "");
  const token = String(process.env.WORKER_TOKEN || "").trim();
  const name = String(process.env.WORKER_NAME || "").trim();
  if (!serverUrl || !token) {
    throw new WorkerUpdateError(
      "WORKER_SERVER_URL et WORKER_TOKEN sont obligatoires (variables ou fichier .env)."
    );
  }
  let url;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new WorkerUpdateError("WORKER_SERVER_URL n'est pas une adresse valide.");
  }
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new WorkerUpdateError(
      "WORKER_SERVER_URL doit utiliser HTTPS (HTTP accepté uniquement vers localhost)."
    );
  }
  return { serverUrl, token, name };
}

async function cmdUpdate(args) {
  const force = args.includes("--force");
  const { serverUrl, token, name } = readWorkerConfig();
  const currentVersion = computeInstalledWorkerVersion(ROOT);
  const info = await fetchWorkerPackageInfo({ serverUrl, token, name });
  if (!force && currentVersion && currentVersion === info.version) {
    console.log(`Worker déjà à jour (version ${currentVersion}).`);
    return 0;
  }
  console.log(
    `Mise à jour du worker : ${currentVersion || "version inconnue"} → ${info.version}…`
  );
  const pidPath = path.join(config.dataDir, "worker.pid");
  const stopped = await stopWorkerByPidFile(pidPath);
  if (stopped.wasRunning) console.log(`Worker arrêté (PID ${stopped.pid}).`);
  let result;
  try {
    result = await performWorkerUpdate({
      serverUrl,
      token,
      name,
      root: ROOT,
      currentVersion,
      force,
      log: (message) => console.log(message),
    });
  } catch (err) {
    if (stopped.wasRunning) {
      const child = spawnWorkerProcess({ root: ROOT, env: process.env });
      console.error(
        `Mise à jour impossible ; le worker est relancé avec l'ancienne version (PID ${child.pid}).`
      );
    }
    throw err;
  }
  if (!result.updated) {
    if (stopped.wasRunning) {
      const child = spawnWorkerProcess({ root: ROOT, env: process.env });
      console.log(`Worker relancé (PID ${child.pid}).`);
    }
    console.log(`Worker déjà à jour (version ${result.version}).`);
    return 0;
  }
  if (stopped.wasRunning) {
    const child = spawnWorkerProcess({ root: ROOT, env: process.env });
    console.log(`Worker mis à jour vers ${result.version} et relancé (PID ${child.pid}).`);
  } else {
    console.log(
      `Worker mis à jour vers ${result.version}. Aucun worker en cours : démarre-le avec « node worker.js ».`
    );
  }
  return 0;
}

function cmdVersion() {
  const version = computeInstalledWorkerVersion(ROOT);
  console.log(version ? `tk-cdn worker ${version}` : "tk-cdn worker (version inconnue)");
  return 0;
}

const [command = "help", ...args] = process.argv.slice(2);
try {
  if (command === "update") process.exitCode = await cmdUpdate(args);
  else if (command === "version" || command === "--version" || command === "-v") {
    process.exitCode = cmdVersion();
  } else if (command === "help" || command === "--help" || command === "-h") {
    usage();
  } else {
    console.error(`Commande inconnue : ${command}`);
    usage();
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`[tk] ${err?.message || err}`);
  process.exitCode = 1;
}
