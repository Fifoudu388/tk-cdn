// Tampon circulaire des derniers messages du serveur, affichés dans le
// Dashboard (onglet Journaux). Aucun fichier n'est écrit : la mémoire est
// bornée (800 lignes par défaut, 2 000 caractères par ligne maximum).
import util from "node:util";

const DEFAULT_MAX_LINES = 800;
const MAX_LINE_CHARS = 2000;
const VALID_LEVELS = new Set(["info", "warn", "error"]);

// Masque tout ce qui pourrait être sensible dans une ligne de journal :
// cookies, jetons de lecture/partage, mots de passe, en-têtes d'authentification,
// secrets d'environnement et identifiants dans une URL.
export function sanitizeLogText(raw) {
  let text = String(raw ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  // Identifiants dans une URL (https://user:pass@hote).
  text = text.replace(/(\/\/[^:/@\s]+):[^@\s/]+@/g, "$1:[masqué]@");
  // Paramètres de requête porteurs de jetons (player?job=...&t=..., clé?k=...).
  text = text.replace(
    /([?&#](?:t|k|token|access_token|key|share|password|secret)=)[^&\s"'<>]+/gi,
    "$1[masqué]"
  );
  // En-têtes de requête/réponse sensibles (syntaxe « nom: valeur », sans
  // espace avant les deux-points) : le reste de la ligne est masqué. Les
  // messages en français comme « cookie : invalide » restent lisibles.
  text = text.replace(
    /\b(cookie|set-cookie|x-csrftoken|authorization|proxy-authorization|x-api-key|x-forwarded-for|x-real-ip|cf-connecting-ip|referer|origin|user-agent):\s*[^\n]+/gi,
    "$1: [masqué]"
  );
  // Jetons Bearer.
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [masqué]");
  // Affectations de secrets connus (variables, cookies, mots de passe, jetons),
  // avec ou sans guillemets autour du nom (objets JavaScript/JSON).
  text = text.replace(
    /(["']?)\b(TIKTOK_COOKIE|TIKTOK_CSRF_TOKEN|SESSION_SECRET|ADMIN_PASSWORD|WORKER_TOKEN|DROPBOX_APP_KEY|DROPBOX_APP_SECRET|DROPBOX_REFRESH_TOKEN|password|passwd|pwd|secret|sessionid|csrftoken|access_token|refresh_token|id_token|api_key|apikey|token|playToken|publicToken|jeton)\b\1\s*[:=]\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;]+)/gi,
    (_match, _quote, key) => `${key}=[masqué]`
  );
  if (text.length > MAX_LINE_CHARS) {
    text = `${text.slice(0, MAX_LINE_CHARS)}…`;
  }
  return text;
}

function formatLogArgs(args) {
  try {
    return util.formatWithOptions(
      { depth: 4, maxArrayLength: 40, maxStringLength: 1000, breakLength: 120 },
      ...args
    );
  } catch {
    try {
      return args.map((value) => String(value)).join(" ");
    } catch {
      return "(message illisible)";
    }
  }
}

// Crée un tampon indépendant (utile aux tests). Chaque entrée a un numéro
// croissant `seq`, une date `at` (ms), un niveau `info|warn|error` et un texte
// déjà assaini.
export function createLogBuffer({ maxLines = DEFAULT_MAX_LINES, now = () => Date.now() } = {}) {
  const limit =
    Number.isFinite(maxLines) && maxLines >= 1
      ? Math.min(2000, Math.max(1, Math.floor(maxLines)))
      : DEFAULT_MAX_LINES;
  const entries = [];
  let nextSeq = 1;
  let installed = false;
  let targetConsole = null;
  let originals = {};

  function record(level, args) {
    const normalized = VALID_LEVELS.has(level) ? level : "info";
    const formatted = formatLogArgs(Array.isArray(args) ? args : [args]);
    const entry = {
      seq: nextSeq++,
      at: now(),
      level: normalized,
      text: sanitizeLogText(formatted),
    };
    entries.push(entry);
    while (entries.length > limit) entries.shift();
    return { ...entry };
  }

  function query({ after = null, level = null, q = "", limit: queryLimit = null } = {}) {
    let list = entries;
    if (after !== null && after !== undefined && Number.isFinite(Number(after))) {
      const cursor = Number(after);
      list = list.filter((entry) => entry.seq > cursor);
    }
    if (level && VALID_LEVELS.has(level)) {
      list = list.filter((entry) => entry.level === level);
    }
    const needle = String(q || "").trim().toLowerCase();
    if (needle) {
      list = list.filter((entry) => entry.text.toLowerCase().includes(needle));
    }
    const count =
      Number.isFinite(Number(queryLimit)) && Number(queryLimit) >= 1
        ? Math.min(2000, Math.floor(Number(queryLimit)))
        : limit;
    if (list.length > count) list = list.slice(-count);
    const latestSeq = entries.length ? entries[entries.length - 1].seq : 0;
    return {
      logs: list.slice().reverse().map((entry) => ({ ...entry })),
      latestSeq,
      size: entries.length,
      maxLines: limit,
    };
  }

  function installConsole(consoleTarget = console) {
    if (installed) return () => {};
    installed = true;
    targetConsole = consoleTarget;
    originals = {};
    const mapping = [
      ["log", "info"],
      ["info", "info"],
      ["warn", "warn"],
      ["error", "error"],
    ];
    for (const [method, level] of mapping) {
      const original = targetConsole[method];
      originals[method] = original;
      if (typeof original !== "function") continue;
      targetConsole[method] = function (...args) {
        try {
          record(level, args);
        } catch {
          // Le journal ne doit jamais casser l'appel d'origine.
        }
        return original.apply(targetConsole, args);
      };
    }
    return uninstall;
  }

  function uninstall() {
    if (!installed || !targetConsole) return;
    for (const [method, original] of Object.entries(originals)) {
      if (typeof original === "function") targetConsole[method] = original;
    }
    installed = false;
    targetConsole = null;
    originals = {};
  }

  return { record, query, installConsole, uninstall, maxLines: limit };
}

export const defaultLogBuffer = createLogBuffer({ maxLines: DEFAULT_MAX_LINES });

// Intercepte console.log/info/warn/error une seule fois pour tout le serveur.
export function installConsoleCapture(consoleTarget = console) {
  return defaultLogBuffer.installConsole(consoleTarget);
}

// Lignes récentes, les plus récentes d'abord, avec filtre niveau/texte et
// curseur `after` (numéro de séquence).
export function queryServerLogs(options = {}) {
  return defaultLogBuffer.query(options);
}

export function recordServerLog(level, ...args) {
  return defaultLogBuffer.record(level, args);
}
