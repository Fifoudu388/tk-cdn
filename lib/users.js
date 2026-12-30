// Comptes utilisateurs : stockés dans <DATA_DIR>/users.json.
// Chaque compte a un identifiant, un mot de passe haché (scrypt), un rôle
// (admin ou user) et une date de création. L'inscription publique est
// préparée (createUser) mais reste désactivée côté serveur.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const KEY_LEN = 64;
const SALT_LEN = 16;
const USERS_FILE = path.join(config.dataDir, "users.json");
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,64}$/;

let cache = { mtimeMs: null, users: [] };

function scryptOptions(parsed) {
  return {
    N: parsed?.N ?? SCRYPT_N,
    r: parsed?.r ?? SCRYPT_R,
    p: parsed?.p ?? SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  };
}

function encodeHash(salt, hash) {
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function parseHash(stored) {
  if (typeof stored !== "string") return null;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p)) return null;
  try {
    const salt = Buffer.from(parts[4], "base64url");
    const hash = Buffer.from(parts[5], "base64url");
    if (salt.length === 0 || hash.length === 0) return null;
    return { N, r, p, salt, hash };
  } catch {
    return null;
  }
}

export function hashPasswordSync(password) {
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = crypto.scryptSync(String(password), salt, KEY_LEN, scryptOptions());
  return encodeHash(salt, hash);
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = await scryptAsync(String(password), salt, KEY_LEN, scryptOptions());
  return encodeHash(salt, hash);
}

export function verifyPasswordSync(password, stored) {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const candidate = crypto.scryptSync(
    String(password ?? ""),
    parsed.salt,
    parsed.hash.length,
    scryptOptions(parsed)
  );
  return candidate.length === parsed.hash.length && crypto.timingSafeEqual(candidate, parsed.hash);
}

export async function verifyPassword(password, stored) {
  const parsed = parseHash(stored);
  if (!parsed) {
    // Calcul factice pour garder un temps de réponse comparable.
    await scryptAsync(
      String(password ?? ""),
      Buffer.alloc(SALT_LEN, 7),
      KEY_LEN,
      scryptOptions()
    ).catch(() => {});
    return false;
  }
  const candidate = await scryptAsync(
    String(password ?? ""),
    parsed.salt,
    parsed.hash.length,
    scryptOptions(parsed)
  );
  return candidate.length === parsed.hash.length && crypto.timingSafeEqual(candidate, parsed.hash);
}

function loadFileStrict() {
  if (!fs.existsSync(USERS_FILE)) return [];
  const raw = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  if (!raw || !Array.isArray(raw.users)) throw new Error("format inattendu");
  return raw.users.filter(
    (user) => user && typeof user.username === "string" && typeof user.passwordHash === "string"
  );
}

function writeUsersFile(users) {
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
  const tmp = `${USERS_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, users }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, USERS_FILE);
    try {
      fs.chmodSync(USERS_FILE, 0o600);
    } catch {
      // système de fichiers sans chmod : le fichier reste lisible par le serveur
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // fichier temporaire déjà absent
    }
    throw err;
  }
  const stat = fs.statSync(USERS_FILE);
  cache = { mtimeMs: stat.mtimeMs, users };
}

function getAllUsers() {
  try {
    const stat = fs.statSync(USERS_FILE);
    if (cache.mtimeMs !== stat.mtimeMs) {
      const users = loadFileStrict();
      cache = { mtimeMs: stat.mtimeMs, users };
    }
  } catch {
    // fichier absent ou illisible : on garde le dernier cache connu
  }
  return cache.users;
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id || null,
    username: user.username,
    role: user.role === "admin" ? "admin" : "user",
    createdAt: Number.isFinite(user.createdAt) ? user.createdAt : null,
  };
}

// Prépare le fichier users.json et synchronise le compte admin avec ADMIN_USER
// et ADMIN_PASSWORD. Le mot de passe n'est jamais stocké en clair.
export function initUsers() {
  const adminUser = config.admin.user;
  const adminPassword = config.admin.password;
  if (!adminUser || !adminPassword) {
    throw new Error("ADMIN_USER et ADMIN_PASSWORD sont obligatoires.");
  }
  let users;
  try {
    users = loadFileStrict();
  } catch (err) {
    throw new Error(
      `Le fichier des comptes (${USERS_FILE}) est illisible (${err.message}). Corrige-le ou supprime-le pour le recréer.`
    );
  }

  let changed = !fs.existsSync(USERS_FILE);
  let admin = users.find((user) => user.username === adminUser);
  if (!admin) {
    admin = {
      id: crypto.randomUUID(),
      username: adminUser,
      passwordHash: hashPasswordSync(adminPassword),
      role: "admin",
      sessionVersion: 0,
      createdAt: Date.now(),
    };
    users.push(admin);
    changed = true;
  } else {
    const updated = { ...admin };
    if (!updated.id) {
      updated.id = crypto.randomUUID();
      changed = true;
    }
    if (updated.role !== "admin") {
      updated.role = "admin";
      changed = true;
    }
    if (!Number.isFinite(updated.createdAt)) {
      updated.createdAt = Date.now();
      changed = true;
    }
    if (!verifyPasswordSync(adminPassword, updated.passwordHash)) {
      updated.passwordHash = hashPasswordSync(adminPassword);
      updated.sessionVersion = Math.max(0, Math.round(Number(updated.sessionVersion) || 0)) + 1;
      changed = true;
    } else if (!Number.isFinite(Number(updated.sessionVersion))) {
      updated.sessionVersion = 0;
      changed = true;
    }
    admin = updated;
    const index = users.findIndex((user) => user.username === adminUser);
    users[index] = updated;
  }

  if (changed) writeUsersFile(users);
  else cache = { mtimeMs: fs.statSync(USERS_FILE).mtimeMs, users };
  return publicUser(admin);
}

export function getUserByUsername(username) {
  const name = String(username || "");
  return getAllUsers().find((user) => user.username === name) || null;
}

export function getUserById(id) {
  const target = String(id || "");
  return getAllUsers().find((user) => user.id === target) || null;
}

// Vérifie un couple identifiant / mot de passe. Renvoie la vue publique du
// compte ou null. Le hachage scrypt et la comparaison sont en temps constant.
export async function verifyCredentials(username, password) {
  const user = getUserByUsername(username);
  if (!user) {
    await verifyPassword(password, null);
    return null;
  }
  const ok = await verifyPassword(password, user.passwordHash);
  return ok ? publicUser(user) : null;
}

// Crée un compte (usage interne : futur inscription publique, scripts, tests).
// L'inscription HTTP reste fermée tant que registrationEnabled vaut false.
export async function createUser({ username, password, role = "user" }) {
  const name = String(username || "").trim();
  if (!USERNAME_RE.test(name)) {
    throw new Error(
      "Identifiant invalide : 2 à 64 caractères, lettres, chiffres, point, tiret ou souligné."
    );
  }
  if (typeof password !== "string" || password.length < 8) {
    throw new Error("Le mot de passe doit contenir au moins 8 caractères.");
  }
  let users;
  try {
    users = loadFileStrict();
  } catch (err) {
    throw new Error(`Le fichier des comptes est illisible (${err.message}).`);
  }
  if (users.some((user) => user.username === name)) {
    throw new Error("Cet identifiant existe déjà.");
  }
  const user = {
    id: crypto.randomUUID(),
    username: name,
    passwordHash: await hashPassword(password),
    role: role === "admin" ? "admin" : "user",
    sessionVersion: 0,
    createdAt: Date.now(),
  };
  users.push(user);
  writeUsersFile(users);
  return publicUser(user);
}

export function usersFilePath() {
  return USERS_FILE;
}

// Copie complète des comptes (identifiant, hachage scrypt, rôle, dates) pour
// la sauvegarde Dropbox. Jamais renvoyée par une API HTTP.
export function exportUsersSnapshot() {
  let users;
  try {
    users = loadFileStrict();
  } catch (err) {
    throw new Error(`Le fichier des comptes est illisible (${err.message}).`);
  }
  return {
    version: 1,
    users: users.map((user) => ({
      id: user.id || null,
      username: user.username,
      passwordHash: user.passwordHash,
      role: user.role === "admin" ? "admin" : "user",
      sessionVersion: Math.max(0, Math.round(Number(user.sessionVersion) || 0)),
      createdAt: Number.isFinite(user.createdAt) ? user.createdAt : null,
    })),
  };
}

// Restaure les comptes depuis une sauvegarde validée. Le compte admin configuré
// dans les variables d'environnement est toujours conservé pour éviter tout
// verrouillage du serveur. Renvoie le nombre de comptes restaurés.
export function prepareUsersSnapshot(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.users)) {
    throw new Error("Sauvegarde des comptes invalide.");
  }
  const seen = new Set();
  const users = [];
  for (const entry of raw.users) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Sauvegarde des comptes invalide : compte illisible.");
    }
    const username = typeof entry.username === "string" ? entry.username.trim() : "";
    if (!USERNAME_RE.test(username) || seen.has(username)) {
      throw new Error("Sauvegarde des comptes invalide : identifiant refusé.");
    }
    if (!parseHash(entry.passwordHash)) {
      throw new Error(`Sauvegarde des comptes invalide : hachage refusé pour « ${username} ».`);
    }
    seen.add(username);
    users.push({
      id: typeof entry.id === "string" && entry.id ? entry.id.slice(0, 100) : crypto.randomUUID(),
      username,
      passwordHash: entry.passwordHash,
      role: entry.role === "admin" ? "admin" : "user",
      sessionVersion: Math.max(0, Math.round(Number(entry.sessionVersion) || 0)),
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
    });
  }

  const adminUser = config.admin.user;
  if (adminUser) {
    const existing = users.find((user) => user.username === adminUser);
    if (!existing) {
      if (!config.admin.password) throw new Error("ADMIN_PASSWORD manquant pour recréer le compte admin.");
      users.push({
        id: crypto.randomUUID(),
        username: adminUser,
        passwordHash: hashPasswordSync(config.admin.password),
        role: "admin",
        sessionVersion: 0,
        createdAt: Date.now(),
      });
    } else if (existing.role !== "admin") {
      existing.role = "admin";
    }
  }
  return users;
}

export function applyUsersSnapshot(users) {
  writeUsersFile(users);
  return { users: users.length };
}

export function importUsersSnapshot(raw) {
  return applyUsersSnapshot(prepareUsersSnapshot(raw));
}
