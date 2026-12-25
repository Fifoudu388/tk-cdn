// Notifications Telegram (webhooks sortants) : vidéo prête, job en échec,
// cookie TikTok expiré / rétabli, worker perdu.
// - Configuration uniquement par variables d'environnement (voir lib/config.js) :
//   TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID. Sans les deux, tout est désactivé.
// - Aucun envoi ne bloque un job ni une requête : file d'attente en mémoire,
//   délai court et erreurs seulement journalisées (jamais le jeton).
// - Anti-spam : une seule alerte par job (prête / erreur), une alerte TikTok
//   par 24 h tant que le cookie reste invalide, un worker perdu par job et
//   par heure, délai minimal entre deux messages et plafond par minute.
import { config } from "./config.js";

const TIKTOK_ALERT_WINDOW_MS = 24 * 3600 * 1000;
const WORKER_LOST_WINDOW_MS = 60 * 60 * 1000;
const MAX_QUEUE = 20;
const MAX_DEDUPE_ENTRIES = 2000;
export const TELEGRAM_TEST_MESSAGE =
  "🧪 Test tk-cdn : les notifications Telegram fonctionnent.";

const state = {
  queue: [],
  pumping: false,
  lastSentAt: 0,
  windowStartedAt: 0,
  windowCount: 0,
  seen: new Map(), // clé -> { at, ttlMs }
  tiktokFailing: false,
  tiktokLastAlertAt: 0,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isTelegramConfigured() {
  return Boolean(config.telegram.token && config.telegram.chatId);
}

// État public (sans jamais renvoyer le jeton ni l'identifiant du chat).
export function telegramStatus() {
  const t = config.telegram;
  return {
    configured: isTelegramConfigured(),
    ready: Boolean(t.ready),
    errors: Boolean(t.errors),
    tiktok: Boolean(t.tiktok),
    worker: Boolean(t.worker),
  };
}

function sanitize(text) {
  const token = config.telegram.token;
  let out = String(text ?? "");
  if (token) out = out.split(token).join("***");
  return out;
}

function cleanLine(text, maxLength) {
  return sanitize(text)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function mediaName(job) {
  const id = String(job?.id || "");
  const name = cleanLine(job?.name || job?.inputName || job?.originalName || "", 120);
  return name || `Vidéo ${id.slice(0, 8) || "sans nom"}`;
}

function formatDuration(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!(total > 0)) return "";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, "0")} min`;
  if (minutes > 0) return `${minutes} min ${String(secs).padStart(2, "0")} s`;
  return `${secs} s`;
}

// Réserve une clé d'anti-doublon. ttlMs = 0 : une seule fois (pour toujours).
function claim(key, ttlMs) {
  const now = Date.now();
  const existing = state.seen.get(key);
  if (existing) {
    const expired = existing.ttlMs > 0 && now - existing.at >= existing.ttlMs;
    if (!expired) return false;
  }
  state.seen.set(key, { at: now, ttlMs });
  if (state.seen.size > MAX_DEDUPE_ENTRIES) {
    for (const [entryKey, entry] of state.seen) {
      const expired = entry.ttlMs > 0 && now - entry.at >= entry.ttlMs;
      if (expired || state.seen.size > MAX_DEDUPE_ENTRIES) state.seen.delete(entryKey);
      if (state.seen.size <= MAX_DEDUPE_ENTRIES / 2) break;
    }
  }
  return true;
}

// Résultat brut d'un envoi ; ne lève jamais d'erreur.
async function rawSend(text, { timeoutMs } = {}) {
  const t = config.telegram;
  if (!isTelegramConfigured()) return { ok: false, error: "Telegram n'est pas configuré." };
  const payload = {
    chat_id: t.chatId,
    text: String(text || "").slice(0, 4000),
    disable_web_page_preview: true,
  };
  if (Number.isInteger(t.threadId) && t.threadId > 0) payload.message_thread_id = t.threadId;
  const url = `${t.apiBase}/bot${t.token}/sendMessage`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs ?? t.timeoutMs),
    });
    if (!response.ok) {
      let detail = "";
      try {
        const data = await response.json();
        if (data && typeof data.description === "string") detail = data.description;
      } catch {
        // corps illisible : le code HTTP suffit
      }
      return {
        ok: false,
        error: `HTTP ${response.status}${detail ? ` : ${cleanLine(detail, 120)}` : ""}`,
      };
    }
    return { ok: true };
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    const message = timedOut ? "délai dépassé" : cleanLine(err?.message || "erreur réseau", 160);
    return { ok: false, error: message };
  }
}

// Ajoute un message à la file d'envoi (non bloquant). Retourne false si le
// message est ignoré (non configuré, file pleine ou plafond atteint plus tard).
function enqueue(text) {
  if (!isTelegramConfigured()) return false;
  if (state.queue.length >= MAX_QUEUE) {
    console.warn("[telegram] file d'envoi pleine : message ignoré.");
    return false;
  }
  const clean = sanitize(text).slice(0, 4000);
  state.queue.push({ text: clean });
  void pump();
  return true;
}

async function pump() {
  if (state.pumping) return;
  state.pumping = true;
  try {
    while (state.queue.length > 0) {
      const now = Date.now();
      if (!state.windowStartedAt || now - state.windowStartedAt >= 60_000) {
        state.windowStartedAt = now;
        state.windowCount = 0;
      }
      if (state.windowCount >= config.telegram.maxPerMinute) {
        state.queue.shift();
        console.warn("[telegram] message ignoré : limite anti-spam atteinte.");
        continue;
      }
      const wait = state.lastSentAt + config.telegram.minIntervalMs - now;
      if (wait > 0) await sleep(wait);
      const item = state.queue.shift();
      if (!item) break;
      state.windowCount += 1;
      state.lastSentAt = Date.now();
      const result = await rawSend(item.text);
      if (!result.ok) console.warn(`[telegram] envoi impossible : ${result.error}`);
    }
  } finally {
    state.pumping = false;
  }
}

// Attend que la file d'envoi soit vide (tests automatisés).
export async function flushTelegram() {
  while (state.pumping || state.queue.length > 0) await sleep(10);
}

// Envoi immédiat d'un message de test (route admin), sans anti-doublon.
export async function sendTelegramTest() {
  if (!isTelegramConfigured()) {
    return {
      ok: false,
      error:
        "Telegram n'est pas configuré sur le serveur : ajoute TELEGRAM_BOT_TOKEN et TELEGRAM_CHAT_ID dans les variables d'environnement, puis redémarre le serveur.",
    };
  }
  const result = await rawSend(TELEGRAM_TEST_MESSAGE);
  if (!result.ok) return { ok: false, error: `Envoi Telegram impossible (${result.error}).` };
  return { ok: true };
}

// --- Événements ---

// Vidéo prête (job de conversion ou de téléchargement terminé avec succès).
export function notifyJobReady(job) {
  const status = telegramStatus();
  if (!status.configured || !status.ready) return false;
  const id = String(job?.id || "");
  if (!id) return false;
  if (!claim(`ready:${id}`, 0)) return false;
  const lines = [`✅ Vidéo prête : ${mediaName(job)}`];
  const duration = formatDuration(job?.duration || job?.convertDuration);
  if (duration) lines.push(`Durée : ${duration}`);
  lines.push(`ID : ${id}`);
  return enqueue(lines.join("\n"));
}

// Job en échec (un seul message par job).
export function notifyJobError(job, message) {
  const status = telegramStatus();
  if (!status.configured || !status.errors) return false;
  const id = String(job?.id || "");
  if (!id) return false;
  if (!claim(`error:${id}`, 0)) return false;
  const reason = cleanLine(message, 300) || "Le traitement a échoué.";
  const text = [`❌ Échec : ${mediaName(job)}`, reason, `ID : ${id}`].join("\n");
  return enqueue(text);
}

// Worker perdu (bail dépassé) : une alerte par job et par heure.
export function notifyWorkerLost(job, reason) {
  const status = telegramStatus();
  if (!status.configured || !status.worker) return false;
  const id = String(job?.id || "");
  if (!id) return false;
  if (!claim(`worker-lost:${id}`, WORKER_LOST_WINDOW_MS)) return false;
  const workerName = cleanLine(job?.workerName || "externe", 60);
  const lines = [
    `⚠️ Worker perdu : ${workerName}`,
    `Média : ${mediaName(job)}`,
    cleanLine(reason, 200) || "Le worker ne répond plus.",
    `ID : ${id}`,
  ];
  return enqueue(lines.join("\n"));
}

// Cookie TikTok expiré ou invalide : une seule alerte par 24 h.
export function notifyTikTokSessionError(detail) {
  const status = telegramStatus();
  if (!status.configured || !status.tiktok) return false;
  const now = Date.now();
  if (state.tiktokFailing && now - state.tiktokLastAlertAt < TIKTOK_ALERT_WINDOW_MS) {
    return false;
  }
  state.tiktokFailing = true;
  state.tiktokLastAlertAt = now;
  const reason = cleanLine(detail, 200);
  const text = [
    "⚠️ Cookie TikTok expiré ou invalide",
    ...(reason ? [reason] : []),
    "Copie un nouveau cookie dans TIKTOK_COOKIE, puis redémarre le serveur.",
  ].join("\n");
  return enqueue(text);
}

// Retour à la normale quand TikTok répond de nouveau (une seule fois).
export function notifyTikTokSuccess() {
  if (!state.tiktokFailing) return false;
  state.tiktokFailing = false;
  state.tiktokLastAlertAt = 0;
  const status = telegramStatus();
  if (!status.configured || !status.tiktok) return false;
  return enqueue("✅ TikTok répond de nouveau correctement. Le cookie est valide.");
}
