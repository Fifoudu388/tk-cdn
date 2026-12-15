import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Charge le fichier .env s'il existe (fonction native de Node, pas de dépendance).
try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch {
  // Pas de fichier .env : on garde les variables d'environnement existantes.
}

function env(name, fallback = "") {
  const value = process.env[name];
  return value === undefined ? fallback : String(value).trim();
}

function csrfFromCookie(cookie) {
  const match = /(?:^|;\s*)csrftoken=([^;]+)/.exec(cookie);
  return match ? match[1] : "";
}

const tiktok = {
  orgId: env("TIKTOK_ORG_ID"),
  cookie: env("TIKTOK_COOKIE"),
  csrfToken: env("TIKTOK_CSRF_TOKEN") || csrfFromCookie(env("TIKTOK_COOKIE")),
};

export const config = {
  root: ROOT,
  port: Number(env("PORT", "3000")) || 3000,
  publicDir: path.join(ROOT, "public"),
  outputsDir: path.join(ROOT, "outputs"),
  tmpDir: path.join(ROOT, "tmp"),
  ffmpegPath: env("FFMPEG_PATH"), // vide = chemin fourni par ffmpeg-static
  tiktok,
  tiktokConfigured: Boolean(tiktok.orgId && tiktok.cookie),
};
