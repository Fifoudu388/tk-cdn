import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./env.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Charge le .env du dossier du projet s'il existe (voir lib/env.js) : les
// variables déjà définies dans l'environnement (Railway, shell) restent
// prioritaires et aucune valeur n'est affichée.
loadEnvFile(ROOT);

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

// Stockage publicitaire « ad-site » de TikTok : envoi réel capturé depuis
// Ads Manager (ads.tiktok.com/mi/api/v2/i18n/material/image/upload/), réponse
// data.url sur p16/p19-ad-site-sign-sg.tiktokcdn.com valable ~1 an, hors
// bibliothèque Creative. Désactivé tant que TIKTOK_ADSITE_UPLOAD_URL n'est pas
// fourni : le pipeline garde alors l'envoi PNG par segment dans la bibliothèque.
const adSiteCookie = env("TIKTOK_ADSITE_COOKIE");
const adSiteAdvertiserId = env("TIKTOK_ADSITE_ADVERTISER_ID");
const adSiteOrigin = (env("TIKTOK_ADSITE_ORIGIN") || "https://ads.tiktok.com").replace(/\/+$/, "");
const adSiteReferer =
  env("TIKTOK_ADSITE_REFERER") ||
  `${adSiteOrigin}/i18n/creative-library/own/image${
    adSiteAdvertiserId ? `?aadvid=${encodeURIComponent(adSiteAdvertiserId)}` : ""
  }`;

const tiktok = {
  orgId: env("TIKTOK_ORG_ID"),
  cookie: env("TIKTOK_COOKIE"),
  csrfToken: env("TIKTOK_CSRF_TOKEN") || csrfFromCookie(env("TIKTOK_COOKIE")),
  adSite: {
    uploadUrl: env("TIKTOK_ADSITE_UPLOAD_URL"),
    // L'API Creative Library (liste et suppression des images Ads Manager) vit
    // sur la même origine que l'URL d'envoi réelle (ads.tiktok.com).
    apiBase: (() => {
      const raw = env("TIKTOK_ADSITE_UPLOAD_URL");
      if (raw) {
        try {
          const parsed = new URL(raw);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
        } catch {
          // URL invalide : on retombe sur TIKTOK_ADSITE_ORIGIN
        }
      }
      return adSiteOrigin;
    })(),
    // Surcharges facultatives des adresses réelles de la Creative Library.
    listUrl: env("TIKTOK_ADSITE_LIST_URL"),
    deleteUrl: env("TIKTOK_ADSITE_DELETE_URL"),
    cookie: adSiteCookie,
    // Jeton CSRF ads.tiktok.com : variable dédiée ou cookie csrftoken du cookie ads.
    csrfToken: env("TIKTOK_ADSITE_CSRF_TOKEN") || csrfFromCookie(adSiteCookie),
    origin: adSiteOrigin,
    referer: adSiteReferer,
    advertiserId: adSiteAdvertiserId,
    accessToken: env("TIKTOK_ADSITE_ACCESS_TOKEN"),
    fileField: env("TIKTOK_ADSITE_FILE_FIELD") || "Filedata",
    cdnHosts: (env(
      "TIKTOK_ADSITE_CDN_HOSTS",
      "p16-ad-site-sign-sg.tiktokcdn.com,p19-ad-site-sign-sg.tiktokcdn.com,tiktokcdn.com,tiktokcdn-sg.com,tiktokcdn-us.com,tiktokcdn-eu.com,tiktokcdn-in.com"
    ) || "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    // Un fichier .image regroupe plusieurs segments (~30 Mo ou 8 segments max) :
    // une poignée de fichiers par film au lieu d'une image par segment.
    bundleTargetBytes: intEnv("TIKTOK_ADSITE_BUNDLE_MB", 30, 1, 200) * 1024 * 1024,
    bundleMaxSegments: intEnv("TIKTOK_ADSITE_BUNDLE_SEGMENTS", 8, 1, 100),
    // Nettoyage lent de la Creative Library : petites pages, pauses entre
    // pages/lots et essais espacés pour éviter le code 10009.
    listPageSize: intEnv("TIKTOK_ADSITE_LIST_PAGE_SIZE", 20, 1, 100),
    listDelayMs: intEnv("TIKTOK_ADSITE_LIST_DELAY_MS", 800, 0, 60_000),
    deleteDelayMs: intEnv("TIKTOK_ADSITE_DELETE_DELAY_MS", 800, 0, 60_000),
    deleteBatchSize: intEnv("TIKTOK_ADSITE_DELETE_BATCH_SIZE", 10, 1, 100),
    listMaxPages: intEnv("TIKTOK_ADSITE_LIST_MAX_PAGES", 500, 1, 5000),
    retryDelaysMs: intListEnv("TIKTOK_ADSITE_RETRY_DELAYS_MS", [5000, 15000, 30000]),
  },
};

const dropbox = {
  appKey: env("DROPBOX_APP_KEY"),
  appSecret: env("DROPBOX_APP_SECRET"),
  refreshToken: env("DROPBOX_REFRESH_TOKEN"),
};
const dropboxConfigured = Boolean(dropbox.appKey && dropbox.appSecret && dropbox.refreshToken);

// Stockage des segments : TikTok réécrit les images qu'il héberge (JPEG), donc
// les octets TS ne peuvent pas être relus via l'ad-site. Par défaut, quand
// Dropbox est configuré, les bundles de segments sont rangés dans
// /tk-cdn/media/<id>/ et servis à la demande par le Dashboard avec Range.
// MEDIA_STORAGE force classic | adsite | dropbox (tests et secours).
const mediaStorageRaw = String(env("MEDIA_STORAGE") || "").trim().toLowerCase();
const mediaMode = ["classic", "adsite", "dropbox"].includes(mediaStorageRaw)
  ? mediaStorageRaw
  : dropboxConfigured
    ? "dropbox"
    : env("TIKTOK_ADSITE_UPLOAD_URL")
      ? "adsite"
      : "classic";
// Taille et nombre de segments par bundle envoyé sur Dropbox. Un envoi simple
// Dropbox est limité à 150 Mo : on plafonne à 140 Mo. Les variables ad-site
// historiques restent lues en repli.
const mediaBundleMbRaw = Number(
  env("MEDIA_BUNDLE_MB") || env("TIKTOK_ADSITE_BUNDLE_MB") || "30"
);
const mediaBundleMb = Number.isFinite(mediaBundleMbRaw)
  ? Math.min(140, Math.max(1, Math.round(mediaBundleMbRaw)))
  : 30;
const mediaBundleSegmentsRaw = Number(
  env("MEDIA_BUNDLE_SEGMENTS") || env("TIKTOK_ADSITE_BUNDLE_SEGMENTS") || "8"
);
const mediaBundleSegments = Number.isFinite(mediaBundleSegmentsRaw)
  ? Math.min(100, Math.max(1, Math.round(mediaBundleSegmentsRaw)))
  : 8;
const media = {
  mode: mediaMode,
  bundleTargetBytes: mediaBundleMb * 1024 * 1024,
  bundleMaxSegments: mediaBundleSegments,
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

// Liste publique de tous les médias (/api/public/status) : protégée par une
// clé secrète (vide = route refusée par défaut) et limitée par IP.
const publicStatus = {
  key: env("PUBLIC_STATUS_KEY"),
  rateLimit: intEnv("PUBLIC_STATUS_RATE_LIMIT", 60, 1, 10_000),
};

// Intervalle du planificateur de sauvegarde Dropbox, en minutes (30 par défaut).
const dropboxBackupRaw = Number(env("DROPBOX_BACKUP_INTERVAL_MINUTES", "30"));
const dropboxBackupIntervalMinutes =
  Number.isFinite(dropboxBackupRaw) && dropboxBackupRaw > 0 ? dropboxBackupRaw : 30;

// Origines autorisées à lire le player public depuis un autre site (CORS).
// CORS_ORIGINS = liste séparée par des virgules. Par défaut : Visionary en
// production et les origines locales utiles aux tests. Une entrée « * » est
// ignorée : ces routes manipulent un jeton de lecture, jamais de joker.
const DEFAULT_CORS_ORIGINS = [
  "https://alpha-visionary.xo.je",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];
function parseCorsOrigins(raw) {
  const entries = raw ? String(raw).split(",") : DEFAULT_CORS_ORIGINS;
  const origins = [];
  for (const entry of entries) {
    const value = String(entry || "").trim();
    if (!value || value.includes("*")) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (!origins.includes(url.origin)) origins.push(url.origin);
    } catch {
      // entrée invalide ignorée
    }
  }
  return origins;
}

// Durée de vie d'un jeton de lecture éphémère du player public : 4 heures.
// PUBLIC_PLAY_TTL_SECONDS permet uniquement de l'ajuster (tests automatisés).
const publicPlayTtlRaw = Number(env("PUBLIC_PLAY_TTL_SECONDS", "14400"));
const publicPlayTtlSeconds =
  Number.isFinite(publicPlayTtlRaw) && publicPlayTtlRaw > 0
    ? Math.min(86400, Math.max(1, publicPlayTtlRaw))
    : 14400;

// Workers FFmpeg : file distribuée facultative. Par défaut le serveur lance
// aussi un worker local pour les jobs mis en file ; WORKER_DISTRIBUTED=auto
// n'utilise la file que si un worker externe est connecté (ou si le worker
// local est désactivé). Le mode direct à un seul serveur reste inchangé.
function boolEnv(name, fallback) {
  const raw = env(name);
  if (!raw) return fallback;
  return !["0", "false", "off", "no", "non"].includes(raw.toLowerCase());
}
function intEnv(name, fallback, min, max) {
  const raw = Number(env(name, String(fallback)));
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}
function intListEnv(name, fallback) {
  const raw = env(name);
  if (!raw) return fallback;
  const values = raw
    .split(",")
    .map((entry) => Number(entry.trim()))
    .filter((value) => Number.isFinite(value) && value >= 0);
  return values.length > 0 ? values : fallback;
}
// Téléchargement d'un média par lien, côté serveur : délai maximal sans
// données reçues (60 s par défaut) et délai total (2 h par défaut), en ms.
const remote = {
  idleTimeoutMs: intEnv("REMOTE_IDLE_TIMEOUT_MS", 60_000, 1000, 3600_000),
  totalTimeoutMs: intEnv("REMOTE_TOTAL_TIMEOUT_MS", 2 * 3600_000, 10_000, 24 * 3600_000),
  // Refuse les liens vers localhost, les IP privées et les services internes
  // (SSRF). À n'activer que pour un lien local maîtrisé.
  allowPrivateHosts: boolEnv("REMOTE_ALLOW_PRIVATE_HOSTS", false),
};
// Délai d'attente d'un worker pour un envoi de fichier en mode distribué :
// le navigateur envoie la vidéo en flux et le worker la récupère en parallèle.
const uploadRelayWaitMs = intEnv("UPLOAD_RELAY_WAIT_MS", 90_000, 2000, 600_000);
const distributedRaw = env("WORKER_DISTRIBUTED", "auto").toLowerCase();
const distributedSetting = ["on", "off", "auto"].includes(distributedRaw)
  ? distributedRaw
  : "auto";
const workers = {
  distributedSetting,
  localEnabled: boolEnv("WORKER_LOCAL", true),
  localName: env("WORKER_NAME") || "Serveur principal",
  localConcurrency: intEnv("WORKER_CONCURRENCY", 1, 1, 8),
  token: env("WORKER_TOKEN"),
  // Bail de 3 minutes par défaut : un worker qui contacte le Dashboard toutes
  // les 60 s (heartbeat par défaut) garde ainsi ses jobs même s'il rate un
  // contact. Ajustable avec WORKER_LEASE_SECONDS (2 à 600 s).
  leaseSeconds: intEnv("WORKER_LEASE_SECONDS", 180, 2, 600),
  maxAttempts: intEnv("WORKER_MAX_ATTEMPTS", 3, 1, 10),
  maxConcurrency: 8,
  // Connexions parallèles par requêtes Range pour les liens qui acceptent
  // Accept-Ranges, envoyées aux workers. 0 = la valeur propre du worker.
  rangeConnections: intEnv("WORKER_RANGE_CONNECTIONS", 0, 0, 8),
};

// Notifications Telegram : activées seulement si le jeton du bot et l'identifiant
// du chat (ou du sujet « chatId:threadId ») sont fournis. Chaque type d'alerte
// peut être coupé avec TELEGRAM_NOTIFY_READY / _ERRORS / _TIKTOK / _WORKER=off.
function parseTelegramChat(raw) {
  const value = String(raw || "").trim();
  const idx = value.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(value.slice(idx + 1))) {
    const threadId = Number(value.slice(idx + 1));
    if (threadId > 0) return { chatId: value.slice(0, idx).trim(), threadId };
  }
  return { chatId: value, threadId: null };
}
const telegramChat = parseTelegramChat(env("TELEGRAM_CHAT_ID"));
const telegram = {
  token: env("TELEGRAM_BOT_TOKEN"),
  chatId: telegramChat.chatId,
  threadId: telegramChat.threadId,
  apiBase: (env("TELEGRAM_API_BASE") || "https://api.telegram.org").replace(/\/+$/, ""),
  ready: boolEnv("TELEGRAM_NOTIFY_READY", true),
  errors: boolEnv("TELEGRAM_NOTIFY_ERRORS", true),
  tiktok: boolEnv("TELEGRAM_NOTIFY_TIKTOK", true),
  worker: boolEnv("TELEGRAM_NOTIFY_WORKER", true),
  // Délai minimal entre deux messages et plafond par minute (anti-spam).
  minIntervalMs: intEnv("TELEGRAM_MIN_INTERVAL_MS", 1000, 0, 60_000),
  maxPerMinute: intEnv("TELEGRAM_MAX_MESSAGES_PER_MINUTE", 10, 1, 100),
  timeoutMs: intEnv("TELEGRAM_TIMEOUT_MS", 5000, 500, 30_000),
};

// Rafraîchissement périodique des liens signés TikTok (battement de cœur) :
// toutes les 30 min, 10 médias maximum par passage, premier passage 2 min
// après le démarrage. Réglable par variables d'environnement ; aucune valeur
// n'est obligatoire.
const mediaUrlRefreshIntervalMinutes = intEnv(
  "TIKTOK_URL_REFRESH_INTERVAL_MINUTES",
  30,
  1,
  24 * 60
);
const mediaUrlRefreshBatchSize = intEnv("TIKTOK_URL_REFRESH_BATCH_SIZE", 10, 1, 100);
const mediaUrlRefreshInitialDelaySeconds = intEnv(
  "TIKTOK_URL_REFRESH_INITIAL_DELAY_SECONDS",
  120,
  0,
  3600
);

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
  // Durée maximale d'un scan de la bibliothèque TikTok (lecture des segments
  // restaurés ou résolution des URLs de lecture), en ms : 15 s par défaut.
  // TIKTOK_SCAN_TIMEOUT_MS permet de l'ajuster (tests automatisés).
  tiktokScanTimeoutMs: intEnv("TIKTOK_SCAN_TIMEOUT_MS", 15_000, 200, 120_000),
  // Pages TikTok demandées en même temps pendant un scan : 1 par défaut
  // (lecture séquentielle pour ne pas déclencher le code 10009), 16 maximum.
  tiktokScanPageConcurrency: intEnv("TIKTOK_SCAN_PAGE_CONCURRENCY", 1, 1, 16),
  // Pause entre deux pages d'un même scan (600 ms par défaut) : évite les
  // rafales de requêtes qui font limiter la bibliothèque par TikTok.
  tiktokScanPageDelayMs: intEnv("TIKTOK_SCAN_PAGE_DELAY_MS", 600, 0, 5000),
  // Délai de base après un code TikTok 10009 (60 s par défaut), doublé à
  // chaque nouvel échec rapproché jusqu'à 15 minutes.
  tiktokScanRateLimitMs: intEnv("TIKTOK_SCAN_RATE_LIMIT_MS", 60_000, 50, 600_000),
  // Lecture complète de la bibliothèque TikTok pour le nettoyage des archives :
  // budget total borné (3 min par défaut), 2 pages lues en parallèle avec une
  // pause de 250 ms pour finir dans le budget sans rafale qui déclenche 10009.
  archiveDeepLibraryTimeoutMs: intEnv("ARCHIVE_DEEP_LIBRARY_TIMEOUT_MS", 180_000, 500, 600_000),
  archiveDeepLibraryConcurrency: intEnv("ARCHIVE_DEEP_LIBRARY_CONCURRENCY", 2, 1, 8),
  archiveDeepLibraryPageDelayMs: intEnv("ARCHIVE_DEEP_LIBRARY_PAGE_DELAY_MS", 250, 0, 5_000),
  // Durée pendant laquelle une lecture complète réussie est réutilisée par le
  // sondage de la fenêtre de confirmation (?fresh=1) : 10 min par défaut,
  // pour ne jamais relancer à chaque sondage une lecture qui vient de réussir.
  archiveDeepLibraryPollTtlMs: intEnv("ARCHIVE_DEEP_LIBRARY_POLL_TTL_MS", 600_000, 200, 3_600_000),
  // Scan complet du catalogue : cadence douce pour éviter les 10009 la nuit.
  // Chaque passage lit au plus 6 pages (TIKTOK_CATALOG_SWEEP_PAGES) puis
  // marque une pause de 8 s (TIKTOK_CATALOG_SWEEP_PAUSE_MS) avant le suivant.
  // Aucune variable obligatoire : le scan ne démarre qu'en cas de nécessité
  // ou avec le bouton Scan manuel.
  tiktokCatalogSweepPages: intEnv("TIKTOK_CATALOG_SWEEP_PAGES", 6, 1, 50),
  tiktokCatalogSweepPauseMs: intEnv("TIKTOK_CATALOG_SWEEP_PAUSE_MS", 8000, 0, 300_000),
  // Un code 10009 sur la première page d'un passage, à un curseur qui a déjà
  // avancé, ressemble à une pagination au-delà de la fin de la bibliothèque.
  // Après ce nombre d'essais sans progresser sur la même page, le scan conclut
  // « fin de bibliothèque atteinte » au lieu de boucler avec des pauses.
  tiktokCatalogSweepStallLimit: intEnv("TIKTOK_CATALOG_SWEEP_STALL_LIMIT", 3, 1, 10),
  dropbox,
  mediaUrlRefreshIntervalMinutes,
  mediaUrlRefreshBatchSize,
  mediaUrlRefreshInitialDelaySeconds,
  uploadRelayWaitMs,
  dropboxConfigured,
  media,
  mediaStorage: media.mode,
  dropboxBackupIntervalMinutes,
  publicPlayTtlSeconds,
  corsOrigins: parseCorsOrigins(env("CORS_ORIGINS")),
  remote,
  workers,
  telegram,
  telegramConfigured: Boolean(telegram.token && telegram.chatId),
  admin,
  adminConfigured: Boolean(admin.user && admin.password),
  session,
  publicStatus,
  // L'inscription publique est préparée dans lib/users.js mais reste fermée.
  registrationEnabled: false,
};
