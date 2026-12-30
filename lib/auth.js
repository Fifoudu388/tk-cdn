// Sessions signées (cookie HttpOnly) et frein contre les essais de mot de passe.
import crypto from "node:crypto";
import { config } from "./config.js";
import { getUserByUsername, publicUser } from "./users.js";

export const SESSION_COOKIE = config.session.cookieName;
export const SESSION_TTL_MS = config.session.ttlMs;
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCK_MS = 5 * 60_000;
const ATTEMPT_WINDOW_MS = 15 * 60_000;

function secretKey() {
  if (config.session.secret) return config.session.secret;
  // Sans SESSION_SECRET, la clé est dérivée du mot de passe admin : les
  // sessions restent valides après un redémarrage et changent si le mot de
  // passe admin change.
  return crypto
    .createHmac("sha256", String(config.admin.password || ""))
    .update("tk-cdn-session-v1")
    .digest("hex");
}

// Version de session du compte : incrémentée quand le mot de passe change.
// Changer le mot de passe (même avec SESSION_SECRET défini) invalide donc
// immédiatement tous les cookies émis avant, sans dépendre du sel scrypt.
function sessionVersion(user) {
  return Math.max(0, Math.round(Number(user?.sessionVersion) || 0));
}

function passwordFingerprint(user) {
  return sessionVersion(user);
}

export function createSessionToken(username, now = Date.now()) {
  const payload = {
    u: username,
    iat: now,
    exp: now + SESSION_TTL_MS,
    n: crypto.randomBytes(8).toString("base64url"),
    p: passwordFingerprint(getUserByUsername(username)),
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", secretKey()).update(body).digest("base64url");
  return `${body}.${signature}`;
}

// Renvoie l'utilisateur public si le jeton est bien signé, non expiré et que
// le compte existe encore ; sinon null.
export function verifySessionToken(token, now = Date.now()) {
  if (typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = crypto.createHmac("sha256", secretKey()).update(body).digest("base64url");
  const suppliedBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload.u !== "string" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= now
  ) {
    return null;
  }
  const revokedUntil = revokedSessions.get(tokenHash(token));
  if (revokedUntil !== undefined) {
    if (revokedUntil > now) return null;
    revokedSessions.delete(tokenHash(token));
  }
  const user = getUserByUsername(payload.u);
  if (!user) return null;
  if (payload.p !== passwordFingerprint(user)) return null;
  return publicUser(user);
}

// Déconnexion réelle : révoque le cookie côté serveur jusqu'à son expiration.
// Un cookie copié avant la déconnexion ne fonctionne plus.
export function revokeSessionFromRequest(req, now = Date.now()) {
  const cookies = parseCookies(req.headers?.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return false;
  if (!verifySessionToken(token, now)) return false;
  let exp = now + SESSION_TTL_MS;
  try {
    const body = token.slice(0, token.indexOf("."));
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (Number.isFinite(payload?.exp)) exp = payload.exp;
  } catch {
    // jeton malformé : il est déjà refusé par verifySessionToken
  }
  revokedSessions.set(tokenHash(token), exp);
  for (const [key, until] of revokedSessions) {
    if (!(until > now)) revokedSessions.delete(key);
  }
  while (revokedSessions.size > 10_000) revokedSessions.delete(revokedSessions.keys().next().value);
  return true;
}

// Lien m3u8 direct : réservé à l'admin, utilisable sans cookie de session
// (VLC, application externe). Jeton signé, limité à un contenu et à 24 h.
export const DIRECT_LINK_TTL_MS = 24 * 3600 * 1000;

function directSecretKey() {
  return crypto.createHmac("sha256", secretKey()).update("tk-cdn-direct-v1").digest("hex");
}

export function createDirectLinkToken(jobId, now = Date.now()) {
  const payload = {
    j: String(jobId),
    iat: now,
    exp: now + DIRECT_LINK_TTL_MS,
    n: crypto.randomBytes(8).toString("base64url"),
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", directSecretKey())
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

// Vrai seulement si le jeton est bien signé, non expiré et lié à ce contenu.
export function verifyDirectLinkToken(token, jobId, now = Date.now()) {
  if (typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return false;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = crypto
    .createHmac("sha256", directSecretKey())
    .update(body)
    .digest("base64url");
  const suppliedBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expected);
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return false;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return false;
  }
  return Boolean(
    payload &&
      payload.j === String(jobId) &&
      Number.isFinite(payload.exp) &&
      payload.exp > now
  );
}

export function parseCookies(header) {
  const result = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(raw);
    } catch {
      result[name] = raw;
    }
  }
  return result;
}

// Le cookie est Secure en production (NODE_ENV=production) et dès que la
// requête arrive en HTTPS (directement ou derrière un proxy comme Railway).
export function secureCookieRequired(req) {
  if (String(process.env.NODE_ENV || "").toLowerCase() === "production") return true;
  if (req?.secure) return true;
  const proto = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return proto === "https";
}

function cookieHeader(req, value, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (maxAgeSeconds <= 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  if (secureCookieRequired(req)) parts.push("Secure");
  return parts.join("; ");
}

export function setSessionCookie(req, res, username) {
  const token = createSessionToken(username);
  res.setHeader(
    "Set-Cookie",
    cookieHeader(req, encodeURIComponent(token), Math.floor(SESSION_TTL_MS / 1000))
  );
}

export function clearSessionCookie(req, res) {
  res.setHeader("Set-Cookie", cookieHeader(req, "", 0));
}

export function getSessionUser(req) {
  const cookies = parseCookies(req.headers?.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  return verifySessionToken(token);
}

// ---------- Frein contre les essais de mot de passe en boucle ----------

const attempts = new Map(); // clé -> { count, firstAt, lockedUntil }
const ipAttempts = new Map(); // IP -> { count, firstAt, lockedUntil }
const LOGIN_IP_MAX_ATTEMPTS = 30;
const LOGIN_IP_LOCK_MS = 10 * 60_000;
const revokedSessions = new Map(); // hash du cookie -> expiration

function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function requestIp(req) {
  return String(req?.ip || req?.socket?.remoteAddress || "inconnu");
}

function pruneAttempts(map, now) {
  if (map.size <= 1000) return;
  for (const [key, value] of map) {
    if (
      (value.lockedUntil && value.lockedUntil <= now) ||
      now - value.firstAt > ATTEMPT_WINDOW_MS
    ) {
      map.delete(key);
    }
  }
  // Plafond dur : une inondation de clés ne doit pas faire grossir la mémoire.
  while (map.size > 5000) map.delete(map.keys().next().value);
}

export function loginAttemptKey(req, username) {
  const ip = requestIp(req);
  const normalized = String(username || "").trim().toLowerCase();
  const userKey =
    normalized.length <= 64
      ? normalized
      : crypto.createHash("sha256").update(normalized).digest("hex");
  return `${ip}|${userKey}`;
}

// Frein global par IP : empêche de contourner le verrou par compte en variant
// les identifiants ou de saturer scrypt avec des comptes inexistants.
export function loginIpRetrySeconds(req, now = Date.now()) {
  const entry = ipAttempts.get(requestIp(req));
  if (!entry) return 0;
  if (entry.lockedUntil) {
    if (entry.lockedUntil > now) return Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
    ipAttempts.delete(requestIp(req));
    return 0;
  }
  if (now - entry.firstAt > ATTEMPT_WINDOW_MS) {
    ipAttempts.delete(requestIp(req));
    return 0;
  }
  return 0;
}

export function recordLoginIpFailure(req, now = Date.now()) {
  const ip = requestIp(req);
  let entry = ipAttempts.get(ip);
  if (
    !entry ||
    now - entry.firstAt > ATTEMPT_WINDOW_MS ||
    (entry.lockedUntil && entry.lockedUntil <= now)
  ) {
    entry = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  entry.count += 1;
  if (entry.count >= LOGIN_IP_MAX_ATTEMPTS) entry.lockedUntil = now + LOGIN_IP_LOCK_MS;
  ipAttempts.set(ip, entry);
  pruneAttempts(ipAttempts, now);
  return entry;
}

export function clearLoginIpFailures(req) {
  ipAttempts.delete(requestIp(req));
}

// Secondes restantes avant de pouvoir réessayer (0 si autorisé).
export function loginRetrySeconds(key, now = Date.now()) {
  const entry = attempts.get(key);
  if (!entry) return 0;
  if (entry.lockedUntil) {
    if (entry.lockedUntil > now) return Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
    attempts.delete(key);
    return 0;
  }
  if (now - entry.firstAt > ATTEMPT_WINDOW_MS) {
    attempts.delete(key);
    return 0;
  }
  return 0;
}

export function recordLoginFailure(key, now = Date.now()) {
  let entry = attempts.get(key);
  if (
    !entry ||
    now - entry.firstAt > ATTEMPT_WINDOW_MS ||
    (entry.lockedUntil && entry.lockedUntil <= now)
  ) {
    entry = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    entry.lockedUntil = now + LOGIN_LOCK_MS;
  }
  attempts.set(key, entry);
  pruneAttempts(attempts, now);
  return entry;
}

export function clearLoginFailures(key) {
  attempts.delete(key);
}
