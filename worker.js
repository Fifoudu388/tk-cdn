// Point d'entrée d'un worker FFmpeg externe.
// Variables : WORKER_SERVER_URL, WORKER_TOKEN, WORKER_NAME (facultatif),
// WORKER_CONCURRENCY (1 par défaut). TikTok est fourni par le serveur si le
// worker n'a pas ses propres TIKTOK_ORG_ID / TIKTOK_COOKIE. Dropbox reste géré
// par le serveur principal.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./lib/env.js";

// Dossier du worker, résolu par rapport au script (pas au dossier courant).
const ROOT = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));

// Charge le .env du dossier du worker avant de lire les variables et d'importer
// les modules de configuration. Les variables déjà définies dans l'environnement
// (shell, systemd, Railway) restent prioritaires. Aucune valeur n'est loguée.
const envFile = loadEnvFile(ROOT);
if (envFile.loaded) {
  console.log(
    `[worker] fichier .env chargé depuis ${envFile.file} (${envFile.keys.length} variable(s)).`
  );
}

// Le worker travaille dans son propre dossier temporaire s'il n'est pas fourni.
if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = path.join(os.tmpdir(), "tkcdn-worker");
}

const { runWorkerLoop } = await import("./lib/worker-runner.js");
runWorkerLoop().catch((err) => {
  console.error(`[worker] erreur fatale : ${err?.message || err}`);
  process.exit(1);
});
