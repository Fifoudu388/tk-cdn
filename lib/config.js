import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Charge le fichier .env s'il existe (fonction native de Node, pas de dépendance).
// Les variables déjà définies dans l'environnement (Railway, shell) sont conservées.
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

// Dossier unique de toutes les données écrites (outputs/<id> et fichiers
// temporaires). Par défaut la racine du projet : outputs/ et tmp/ ne bougent pas
// en local. Sur Railway, DATA_DIR=/data (volume monté) pour tout garder.
const dataDir = path.resolve(ROOT, env("DATA_DIR") || ".");

const tiktok = {
  orgId: env("TIKTOK_ORG_ID"),
  cookie: env("TIKTOK_COOKIE"),
  csrfToken: env("TIKTOK_CSRF_TOKEN") || csrfFromCookie(env("TIKTOK_COOKIE")),
};

const dropbox = {
  appKey: env("DROPBOX_APP_KEY"),
  appSecret: env("DROPBOX_APP_SECRET"),
  refreshToken: env("DROPBOX_REFRESH_TOKEN"),
};

// Compte administrateur (obligatoire) et signature des cookies de session.
const admin = {
  user: env("ADMIN_USER"),
  password: env("ADMIN_PASSWORD"),
};

const session = {
  secret: env("SESSION_SECRET"),
  ttlMs: 7 * 24 * 3600 * 1000, // 7 jours
  cookieName: "tkcdn_session",
};

// Intervalle du planificateur de sauvegarde Dropbox, en minutes (30 par défaut).
const dropboxBackupRaw = Number(env("DROPBOX_BACKUP_INTERVAL_MINUTES", "30"));
const dropboxBackupIntervalMinutes =
  Number.isFinite(dropboxBackupRaw) && dropboxBackupRaw > 0 ? dropboxBackupRaw : 30;

// Durée de vie d'un jeton de lecture éphémère du player public : 4 heures.
// PUBLIC_PLAY_TTL_SECONDS permet uniquement de l'ajuster (tests automatisés).
const publicPlayTtlRaw = Number(env("PUBLIC_PLAY_TTL_SECONDS", "14400"));
const publicPlayTtlSeconds =
  Number.isFinite(publicPlayTtlRaw) && publicPlayTtlRaw > 0
    ? Math.min(86400, Math.max(1, publicPlayTtlRaw))
    : 14400;

export const config = {
  root: ROOT,
  host: env("HOST") || "0.0.0.0",
  port: Number(env("PORT", "3000")) || 3000,
  dataDir,
  publicDir: path.join(ROOT, "public"),
  outputsDir: path.join(dataDir, "outputs"),
  tmpDir: path.join(dataDir, "tmp"),
  ffmpegPath: env("FFMPEG_PATH"), // vide = chemin fourni par ffmpeg-static
  tiktok,
  tiktokConfigured: Boolean(tiktok.orgId && tiktok.cookie),
  dropbox,
  dropboxConfigured: Boolean(dropbox.appKey && dropbox.appSecret && dropbox.refreshToken),
  dropboxBackupIntervalMinutes,
  publicPlayTtlSeconds,
  admin,
  adminConfigured: Boolean(admin.user && admin.password),
  session,
  // L'inscription publique est préparée dans lib/users.js mais reste fermée.
  registrationEnabled: false,
};
