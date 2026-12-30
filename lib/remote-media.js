// Téléchargement d'un média depuis un lien HTTP(S) : fichier direct ou
// playlist HLS (M3U8). Le flux obtenu part dans le pipeline habituel
// (startJobFromStream / enqueueJobFromStream), comme un fichier envoyé.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

export const MAX_REMOTE_BYTES = 8 * 1024 * 1024 * 1024;
// Délais du téléchargement d'un lien : le premier protège contre un serveur
// qui ne répond plus, le second contre un flux qui traîne indéfiniment.
export const REMOTE_IDLE_TIMEOUT_MS = 60_000;
export const REMOTE_TOTAL_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_PLAYLIST_VARIANTS = 4;
const MAX_HLS_SEGMENTS = 20_000;
const MAX_REDIRECTS = 5;
const HEADERS_TIMEOUT_MS = 30_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 tk-cdn";

export class RemoteMediaError extends Error {
  constructor(message, { statusCode = 502 } = {}) {
    super(message);
    this.name = "RemoteMediaError";
    this.statusCode = statusCode;
    this.userMessage = message;
  }
}

function fail(message, statusCode = 502) {
  throw new RemoteMediaError(message, { statusCode });
}

export function formatRemoteBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 o";
  if (value < 1024) return `${Math.round(value)} o`;
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1).replace(".", ",")} Ko`;
  }
  if (value < 1024 * 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo`;
  }
  return `${(value / (1024 * 1024 * 1024)).toFixed(2).replace(".", ",")} Go`;
}

export function formatRemoteDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return "0 s";
  const total = Math.round(value);
  if (total < 60) return `${total} s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s ? `${m} min ${String(s).padStart(2, "0")} s` : `${m} min`;
  }
  let h = Math.floor(total / 3600);
  let m = Math.round((total % 3600) / 60);
  if (m === 60) {
    h += 1;
    m = 0;
  }
  return m ? `${h} h ${String(m).padStart(2, "0")} min` : `${h} h`;
}

// URL utilisable dans les journaux : sans paramètres de requête (ils contiennent
// souvent des jetons signés), sans identifiants et sans fragment.
export function remoteUrlForLog(rawUrl) {
  try {
    const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl || "").trim());
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "(lien invalide)";
  }
}

function isPrivateAddress(address) {
  const ip = String(address || "").trim().toLowerCase();
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (mapped) return isPrivateAddress(mapped[1]);
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (hexMapped) {
      const high = parseInt(hexMapped[1], 16);
      const low = parseInt(hexMapped[2], 16);
      return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
    if (/^fe[89ab]/.test(ip)) return true;
    if (ip.startsWith("ff")) return true;
    return false;
  }
  return false;
}

function isPrivateHostname(hostname) {
  const host = String(hostname || "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  return net.isIP(host) ? isPrivateAddress(host) : false;
}

// Refuse les liens vers le serveur lui-même, le réseau local ou les services
// internes (métadonnées cloud, réseau Railway…). Résout le nom une seule fois
// et renvoie l'adresse IP publique validée : la connexion HTTP est ensuite
// épinglée sur cette adresse (lookup contrôlé), ce qui empêche un rebinding
// DNS de faire changer l'IP entre le contrôle et la requête réelle.
// REMOTE_ALLOW_PRIVATE_HOSTS=1 lève ce contrôle (tests locaux uniquement).
export async function resolveAllowedRemoteAddress(parsedUrl, guard, lookup = dns.promises.lookup) {
  if (guard?.allowPrivateHosts) return null;
  const host = String(parsedUrl.hostname || "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (isPrivateHostname(host)) {
    fail("Le lien source pointe vers une adresse interne ou locale (refusé).", 400);
  }
  if (net.isIP(host)) return host;
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    // Nom introuvable : la requête HTTP donnera le message « introuvable ».
    return null;
  }
  if (!Array.isArray(records) || records.length === 0) return null;
  if (records.some((entry) => isPrivateAddress(entry.address))) {
    fail("Le lien source pointe vers une adresse interne ou locale (refusé).", 400);
  }
  return records[0].address;
}

// Fonction lookup passée à http(s).request : renvoie toujours l'adresse IP
// validée, sans nouvelle résolution DNS au moment de la connexion.
export function pinnedLookup(address) {
  const ip = String(address || "");
  const family = net.isIP(ip);
  return (hostname, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    const opts = typeof options === "object" && options ? options : {};
    if (!done) return;
    if (opts.all) done(null, [{ address: ip, family }]);
    else done(null, ip, family);
  };
}

function requestOnce(current, headers, { signal, pinnedAddress } = {}) {
  return new Promise((resolve, reject) => {
    const transport = current.protocol === "https:" ? https : http;
    const options = {
      method: "GET",
      headers,
      lookup: pinnedAddress ? pinnedLookup(pinnedAddress) : undefined,
    };
    let req;
    try {
      req = transport.request(current, options, (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else if (value != null) {
            responseHeaders.set(key, String(value));
          }
        }
        const status = Number(res.statusCode) || 0;
        let body = null;
        if (status !== 204 && status !== 304) {
          body = Readable.toWeb(res);
        } else {
          res.resume();
        }
        resolve(
          new Response(body, {
            status,
            statusText: res.statusMessage || "",
            headers: responseHeaders,
          })
        );
      });
    } catch (err) {
      reject(err);
      return;
    }
    req.on("error", reject);
    if (signal) {
      const abort = () => {
        const err = new Error("Requête interrompue.");
        err.name = "AbortError";
        req.destroy(err);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      req.once("close", () => signal.removeEventListener("abort", abort));
    }
    req.end();
  });
}

export function normalizeRemoteUrl(rawUrl) {
  const value = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!value) fail("Colle un lien vers une vidéo ou une playlist.", 400);
  if (value.length > 2048) fail("Le lien est trop long (2048 caractères maximum).", 400);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail("Le lien n'est pas valide. Il doit commencer par http:// ou https://.", 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("Seuls les liens http:// et https:// sont acceptés.", 400);
  }
  return parsed.toString();
}

function cleanHeaderValue(value, label) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > 2048) fail(`${label} est trop long (2048 caractères maximum).`, 400);
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    fail(`${label} contient des caractères interdits.`, 400);
  }
  return text;
}

// Recopie depuis les DevTools ou un champ de formulaire : retire un éventuel
// préfixe « Referer: » / « Origin: » et les guillemets autour de la valeur.
function cleanCopiedHeader(value, label, name) {
  const text = cleanHeaderValue(value, label);
  if (!text) return null;
  let cleaned = text.replace(new RegExp(`^${name}\\s*:\\s*`, "i"), "").trim();
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned || null;
}

function ensureHttpUrl(text) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return `https://${text.replace(/^\/+/, "")}`;
}

// Le navigateur envoie un Referer sans fragment et avec un schéma. Si Rafael
// colle « source.example/watch » ou une valeur entourée d'espaces, on la rend
// valide au lieu d'envoyer un en-tête qui fera répondre 403.
export function normalizeRefererHeader(value) {
  const cleaned = cleanCopiedHeader(value, "Le Referer", "referer");
  if (!cleaned) return null;
  const text = ensureHttpUrl(cleaned).split("#")[0].trim();
  return text || null;
}

// L'en-tête Origin est toujours « schéma://hôte[:port] » : on retire un slash
// final ou un chemin (« https://site.com/ » ou « https://site.com/page »)
// pour que le site compare la bonne valeur.
export function normalizeOriginHeader(value) {
  const cleaned = cleanCopiedHeader(value, "L'Origin", "origin");
  if (!cleaned) return null;
  const text = ensureHttpUrl(cleaned);
  try {
    const parsed = new URL(text);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.origin;
  } catch {
    // Valeur non analysable : envoyée telle quelle, le site tranchera.
  }
  return text;
}

export function buildRemoteHeaders({ referer, origin, range } = {}) {
  const headers = {
    accept: "*/*",
    "accept-encoding": "identity",
    "user-agent": USER_AGENT,
  };
  const refererValue = normalizeRefererHeader(referer);
  const originValue = normalizeOriginHeader(origin);
  if (refererValue) headers.referer = refererValue;
  if (originValue) headers.origin = originValue;
  if (range) headers.range = range;
  return headers;
}

function translateFetchError(err) {
  if (err?.name === "AbortError" || err?.name === "TimeoutError") {
    return new RemoteMediaError("Le lien source ne répond pas (délai dépassé).");
  }
  const code = err?.cause?.code || err?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new RemoteMediaError("Le lien source est introuvable (nom de domaine inconnu).");
  }
  if (code === "ECONNREFUSED") {
    return new RemoteMediaError("Le lien source refuse la connexion.");
  }
  if (code === "ECONNRESET") {
    return new RemoteMediaError("La connexion au lien source a été interrompue.");
  }
  const message = err?.cause?.message || err?.message || "erreur réseau inconnue";
  return new RemoteMediaError(`Téléchargement du lien impossible : ${message}.`);
}

// Une seule échéance pour tout le téléchargement (en-têtes, redirections,
// corps, segments HLS) : délai sans aucune donnée reçue + délai total.
function createDownloadGuard({
  idleTimeoutMs,
  totalTimeoutMs,
  allowPrivateHosts = false,
  signal: externalSignal = null,
} = {}) {
  const controller = new AbortController();
  const idleMs =
    Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0
      ? Number(idleTimeoutMs)
      : REMOTE_IDLE_TIMEOUT_MS;
  const totalMs =
    Number.isFinite(Number(totalTimeoutMs)) && Number(totalTimeoutMs) > 0
      ? Number(totalTimeoutMs)
      : REMOTE_TOTAL_TIMEOUT_MS;
  let idleTimer = null;
  let totalTimer = null;
  let reason = null;
  let disposed = false;

  const abortWith = (message) => {
    if (disposed || controller.signal.aborted) return;
    reason = message;
    controller.abort();
  };

  const disarm = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  // Le délai sans données ne compte que pendant une attente réelle de données
  // (en-têtes ou lecture du corps). Quand le consommateur ralentit (FFmpeg ou
  // écriture disque plus lents que le réseau), le délai est désarmé : sinon un
  // téléchargement sain serait coupé alors que les données attendent en mémoire.
  const arm = () => {
    disarm();
    if (disposed || controller.signal.aborted) return;
    if (idleMs > 0) {
      idleTimer = setTimeout(() => {
        abortWith(
          `Le lien source n'envoie plus de données (aucune donnée reçue depuis ${formatRemoteDuration(idleMs / 1000)}).`
        );
      }, idleMs);
      idleTimer.unref?.();
    }
  };

  if (totalMs > 0) {
    totalTimer = setTimeout(() => {
      abortWith(
        `Le téléchargement du lien a dépassé le délai total autorisé (${formatRemoteDuration(totalMs / 1000)}).`
      );
    }, totalMs);
    totalTimer.unref?.();
  }

  // Annulation externe (bail perdu, délai du worker) : même chemin que les
  // délais internes pour libérer proprement les connexions.
  const onExternalAbort = () => {
    abortWith("Téléchargement du lien source interrompu.");
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    arm,
    disarm,
    allowPrivateHosts: Boolean(allowPrivateHosts),
    hostCache: new Map(),
    dispose() {
      disposed = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      idleTimer = null;
      totalTimer = null;
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    },
    get reason() {
      return reason;
    },
    get aborted() {
      return controller.signal.aborted;
    },
  };
}

function describeStreamError(err) {
  const cause = err?.cause;
  const code = cause?.code || err?.code || "";
  const raw = String(cause?.message || err?.message || "").trim();
  if (
    /terminated|socket|other side closed|ECONNRESET|UND_ERR_SOCKET|premature close/i.test(
      `${raw} ${code}`
    )
  ) {
    return "la connexion au lien source a été coupée avant la fin du fichier";
  }
  if (/aborted|abort/i.test(`${err?.name || ""} ${raw}`)) {
    return "le téléchargement a été interrompu";
  }
  return raw || "connexion perdue";
}

async function readGuardedChunk(reader, guard, label = "") {
  guard?.arm();
  try {
    return await reader.read();
  } catch (err) {
    if (err instanceof RemoteMediaError) throw err;
    if (guard?.reason) throw new RemoteMediaError(guard.reason);
    const suffix = label ? ` (${label})` : "";
    throw new RemoteMediaError(`Téléchargement interrompu${suffix} : ${describeStreamError(err)}.`);
  } finally {
    guard?.disarm();
  }
}

async function fetchWithRedirects(rawUrl, headers, guard) {
  let current;
  try {
    current = new URL(rawUrl);
  } catch {
    fail("Le lien n'est pas valide. Il doit commencer par http:// ou https://.", 400);
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      fail("Seuls les liens http:// et https:// sont acceptés.", 400);
    }
    if (guard?.aborted) {
      throw new RemoteMediaError(guard.reason || "Téléchargement interrompu.");
    }
    const pinnedAddress = await resolveAllowedRemoteAddress(current, guard);
    const headersController = new AbortController();
    let headersTimedOut = false;
    const timer = setTimeout(() => {
      headersTimedOut = true;
      headersController.abort();
    }, HEADERS_TIMEOUT_MS);
    timer.unref?.();
    const signal = guard
      ? AbortSignal.any([guard.signal, headersController.signal])
      : headersController.signal;
    let res;
    guard?.arm();
    try {
      res = await requestOnce(current, headers, { signal, pinnedAddress });
    } catch (err) {
      if (guard?.reason) throw new RemoteMediaError(guard.reason);
      if (headersTimedOut) throw new RemoteMediaError("Le lien source ne répond pas (délai dépassé).");
      throw translateFetchError(err);
    } finally {
      clearTimeout(timer);
      guard?.disarm();
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      try {
        await res.body?.cancel?.();
      } catch {
        // corps déjà consommé ou vide
      }
      if (!location) {
        fail(`Le lien source a renvoyé une redirection sans destination (HTTP ${res.status}).`);
      }
      if (hop === MAX_REDIRECTS) fail("Le lien source fait trop de redirections.");
      try {
        current = new URL(location, current);
      } catch {
        fail("Le lien source a renvoyé une redirection invalide.");
      }
      continue;
    }
    return { res, url: current };
  }
  fail("Le lien source fait trop de redirections.");
}

function checkResponse(res) {
  if (res.status === 403) {
    fail(
      "Le lien source a refusé le téléchargement (HTTP 403). Ajoute un Referer ou un Origin si le site les demande, puis réessaie."
    );
  }
  if (res.status === 401) {
    fail("Le lien source demande une authentification (HTTP 401). Utilise un lien public ou ajoute les en-têtes demandés.");
  }
  if (res.status === 404 || res.status === 410) {
    fail(`Le lien source est introuvable (HTTP ${res.status}).`);
  }
  if (res.status === 204) {
    fail("Le lien source a répondu sans contenu (HTTP 204).");
  }
  if (!res.ok) {
    fail(`Le lien source a répondu HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`);
  }
}

function checkRemoteBytes(total) {
  if (total > MAX_REMOTE_BYTES) {
    fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
  }
}

function filenameFromDisposition(header) {
  if (!header) return null;
  const extended = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (extended) {
    const raw = extended[1].trim().replace(/^"|"$/g, "");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
  if (!plain) return null;
  return (plain[1] || plain[2] || "").trim();
}

function filenameFromUrl(url) {
  const raw = url.pathname.split("/").filter(Boolean).pop() || "";
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sanitizeName(name) {
  return String(name || "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
}

function hlsDisplayName(urlName) {
  const base = sanitizeName(urlName);
  if (!base) return "Flux HLS.ts";
  return base.replace(/\.m3u8?$/i, "") + ".ts";
}

async function readGuardedText(res, guard, maxBytes) {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await readGuardedChunk(reader, guard, "playlist");
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        fail("La playlist M3U8 est trop volumineuse.");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function resolveMediaPlaylist(initialUrl, headers, guard, depth = 0, prefetched = null) {
  if (depth > MAX_PLAYLIST_VARIANTS) {
    fail("La playlist M3U8 contient trop de niveaux de variantes.");
  }
  const { res, url } = prefetched || (await fetchWithRedirects(initialUrl, headers, guard));
  checkResponse(res);
  const lengthHeader = Number(res.headers.get("content-length"));
  if (Number.isFinite(lengthHeader) && lengthHeader > MAX_PLAYLIST_BYTES) {
    try {
      await res.body?.cancel?.();
    } catch {}
    fail("La playlist M3U8 est trop volumineuse.");
  }
  let text;
  try {
    text = await readGuardedText(res, guard, MAX_PLAYLIST_BYTES);
  } catch (err) {
    if (err instanceof RemoteMediaError) throw err;
    fail(`Lecture de la playlist M3U8 impossible : ${err?.message || "connexion interrompue"}.`);
  }
  if (text.length > MAX_PLAYLIST_BYTES) fail("La playlist M3U8 est trop volumineuse.");
  if (!text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
    fail("Le lien ne renvoie pas une playlist M3U8 valide.");
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());

  const variants = [];
  let pendingBandwidth = null;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-STREAM-INF")) {
      const match = /BANDWIDTH=(\d+)/i.exec(line);
      pendingBandwidth = match ? Number(match[1]) : 0;
    } else if (line && !line.startsWith("#") && pendingBandwidth !== null) {
      variants.push({ uri: line, bandwidth: pendingBandwidth });
      pendingBandwidth = null;
    }
  }
  if (variants.length > 0) {
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    let next;
    try {
      next = new URL(variants[0].uri, url).toString();
    } catch {
      fail("La playlist M3U8 contient un lien de variante invalide.");
    }
    return resolveMediaPlaylist(next, headers, guard, depth + 1);
  }

  const entries = [];
  let currentMap = null;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-KEY")) {
      if (/METHOD\s*=\s*(?!NONE)[A-Z0-9-]+/i.test(line)) {
        fail(
          "La playlist M3U8 est chiffrée : le téléchargement direct n'est pas pris en charge. Utilise un lien non chiffré ou un fichier MP4."
        );
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MAP")) {
      const match = /URI="([^"]+)"/i.exec(line);
      if (match) {
        try {
          currentMap = new URL(match[1], url).toString();
        } catch {
          fail("La playlist M3U8 contient un segment d'initialisation invalide.");
        }
      }
      continue;
    }
    if (line.startsWith("#")) continue;
    let segmentUrl;
    try {
      segmentUrl = new URL(line, url).toString();
    } catch {
      fail("La playlist M3U8 contient un lien de segment invalide.");
    }
    entries.push({ url: segmentUrl, map: currentMap });
  }
  if (entries.length === 0) fail("La playlist M3U8 ne contient aucun segment vidéo.");
  if (entries.length > MAX_HLS_SEGMENTS) fail("La playlist M3U8 contient trop de segments.");
  return { baseUrl: url.toString(), entries };
}

async function* streamRemoteBytes(targetUrl, headers, counter, label, guard) {
  const { res } = await fetchWithRedirects(targetUrl, headers, guard);
  checkResponse(res);
  if (guard?.aborted) {
    throw new RemoteMediaError(guard.reason || "Téléchargement interrompu.");
  }
  const reader = res.body?.getReader();
  if (!reader) return;
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await readGuardedChunk(reader, guard, label);
      if (done) {
        finished = true;
        break;
      }
      if (!value?.byteLength) continue;
      counter.total += value.byteLength;
      checkRemoteBytes(counter.total);
      yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {}
    }
    try {
      reader.releaseLock();
    } catch {}
  }
}

function buildHlsStream(playlist, headers, guard) {
  const counter = { total: 0 };
  async function* generate() {
    let lastMap = null;
    try {
      for (const entry of playlist.entries) {
        if (guard.aborted) {
          throw new RemoteMediaError(guard.reason || "Téléchargement interrompu.");
        }
        if (entry.map && entry.map !== lastMap) {
          lastMap = entry.map;
          yield* streamRemoteBytes(entry.map, headers, counter, "segment d'initialisation", guard);
        }
        yield* streamRemoteBytes(entry.url, headers, counter, "segment", guard);
      }
      if (counter.total === 0) {
        throw new RemoteMediaError("Le lien source a renvoyé un fichier vide.");
      }
    } finally {
      guard.dispose();
    }
  }
  const stream = Readable.from(generate());
  stream.on("close", () => guard.dispose());
  return stream;
}

// Vérifie un lien sans télécharger le média : suit les redirections, contrôle
// le type (refuse HTML), la taille annoncée (Content-Length) et détecte une
// playlist HLS. Seuls les en-têtes, la playlist ou les premiers octets sont lus,
// puis la connexion est fermée. Sert au mode distribué : le serveur garde
// seulement l'URL et le worker télécharge directement depuis la source.
export async function probeRemoteMedia(
  rawUrl,
  { referer, origin, idleTimeoutMs, totalTimeoutMs, allowPrivateHosts = false } = {}
) {
  const url = normalizeRemoteUrl(rawUrl);
  const headers = buildRemoteHeaders({ referer, origin });
  const guard = createDownloadGuard({ idleTimeoutMs, totalTimeoutMs, allowPrivateHosts });
  const baseResult = (extra) => ({
    ...extra,
    referer: headers.referer || null,
    origin: headers.origin || null,
  });
  try {
    const { res, url: finalUrl } = await fetchWithRedirects(url, headers, guard);
    checkResponse(res);
    const contentType = String(res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le lien renvoie une page web (HTML), pas une vidéo. Utilise le lien direct du fichier média.");
    }
    const displayName =
      sanitizeName(filenameFromDisposition(res.headers.get("content-disposition"))) ||
      sanitizeName(filenameFromUrl(finalUrl)) ||
      "Vidéo distante";
    const lengthRaw = res.headers.get("content-length");
    const lengthValue =
      lengthRaw != null && String(lengthRaw).trim() !== "" ? Number(lengthRaw) : NaN;
    if (Number.isFinite(lengthValue) && lengthValue === 0) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le lien source a renvoyé un fichier vide.");
    }
    const encoding = String(res.headers.get("content-encoding") || "").trim().toLowerCase();
    const uncompressed = !encoding || encoding === "identity";
    const size =
      uncompressed && Number.isFinite(lengthValue) && lengthValue > 0 ? lengthValue : null;
    if (size && size > MAX_REMOTE_BYTES) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
    }
    const looksHls = /mpegurl/i.test(contentType) || /\.m3u8?$/i.test(finalUrl.pathname);
    if (looksHls) {
      await resolveMediaPlaylist(finalUrl.toString(), headers, guard, 0, {
        res,
        url: finalUrl,
      });
      return baseResult({
        name: hlsDisplayName(displayName),
        size: null,
        contentType,
        finalUrl: finalUrl.toString(),
        kind: "hls",
      });
    }
    const reader = res.body?.getReader();
    if (!reader) fail("Le lien source a répondu sans contenu.");
    let head = Buffer.alloc(0);
    try {
      while (head.length < 64) {
        const { value, done } = await readGuardedChunk(reader, guard);
        if (done) break;
        if (!value?.byteLength) continue;
        head = Buffer.concat([
          head,
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        ]);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
      try {
        reader.releaseLock();
      } catch {}
    }
    if (head.length === 0) {
      fail("Le lien source a renvoyé un fichier vide.");
    }
    const headText = head
      .toString("utf8", 0, Math.min(head.length, 256))
      .replace(/^\uFEFF/, "")
      .trimStart();
    if (/^<(?:!doctype\s+html|html|head|body)\b/i.test(headText)) {
      fail("Le lien renvoie une page web (HTML), pas une vidéo. Utilise le lien direct du fichier média.");
    }
    if (headText.startsWith("#EXTM3U")) {
      const playlist = await resolveMediaPlaylist(finalUrl.toString(), headers, guard);
      return baseResult({
        name: hlsDisplayName(displayName),
        size: null,
        contentType,
        finalUrl: playlist.baseUrl,
        kind: "hls",
      });
    }
    return baseResult({
      name: displayName,
      size,
      contentType,
      finalUrl: finalUrl.toString(),
      kind: "file",
    });
  } catch (err) {
    guard.dispose();
    throw err;
  } finally {
    guard.dispose();
  }
}

// Ouvre le lien source (fichier direct ou playlist HLS). Renvoie un flux
// lisible par le pipeline, le nom du média et sa taille si connue.
export async function openRemoteMedia(
  rawUrl,
  {
    referer,
    origin,
    idleTimeoutMs,
    totalTimeoutMs,
    allowPrivateHosts = false,
    signal = null,
  } = {}
) {
  const url = normalizeRemoteUrl(rawUrl);
  const headers = buildRemoteHeaders({ referer, origin });
  const guard = createDownloadGuard({
    idleTimeoutMs,
    totalTimeoutMs,
    allowPrivateHosts,
    signal,
  });
  const acceptRangesOf = (response) =>
    /\bbytes\b/i.test(String(response.headers.get("accept-ranges") || ""));
  try {
    const { res, url: finalUrl } = await fetchWithRedirects(url, headers, guard);
    checkResponse(res);

    const contentType = String(res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/xhtml+xml")) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le lien renvoie une page web (HTML), pas une vidéo. Utilise le lien direct du fichier média.");
    }

    const displayName =
      sanitizeName(filenameFromDisposition(res.headers.get("content-disposition"))) ||
      sanitizeName(filenameFromUrl(finalUrl)) ||
      "Vidéo distante";
    const lengthRaw = res.headers.get("content-length");
    const lengthValue =
      lengthRaw != null && String(lengthRaw).trim() !== "" ? Number(lengthRaw) : NaN;
    if (Number.isFinite(lengthValue) && lengthValue === 0) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le lien source a renvoyé un fichier vide.");
    }
    const encoding = String(res.headers.get("content-encoding") || "").trim().toLowerCase();
    const uncompressed = !encoding || encoding === "identity";
    const size =
      uncompressed && Number.isFinite(lengthValue) && lengthValue > 0 ? lengthValue : null;
    if (size && size > MAX_REMOTE_BYTES) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
    }

    const looksHls =
      /mpegurl/i.test(contentType) || /\.m3u8?$/i.test(finalUrl.pathname);
    if (looksHls) {
      // La réponse déjà ouverte sert de playlist : pas de seconde requête sur
      // le lien (utile pour les liens signés à usage unique).
      const playlist = await resolveMediaPlaylist(finalUrl.toString(), headers, guard, 0, {
        res,
        url: finalUrl,
      });
      return {
        stream: buildHlsStream(playlist, headers, guard),
        name: hlsDisplayName(displayName),
        size: null,
        contentType,
        finalUrl: finalUrl.toString(),
        acceptRanges: false,
        kind: "hls",
      };
    }

    const acceptRanges = acceptRangesOf(res);
    const reader = res.body?.getReader();
    if (!reader) fail("Le lien source a répondu sans contenu.");
    const prefixChunks = [];
    let first = Buffer.alloc(0);
    let ended = false;
    try {
      while (first.length < 64 && !ended) {
        const { value, done } = await readGuardedChunk(reader, guard);
        if (done) {
          ended = true;
          break;
        }
        if (!value?.byteLength) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        prefixChunks.push(chunk);
        first = Buffer.concat([first, chunk]);
      }
    } catch (err) {
      try {
        await reader.cancel();
      } catch {}
      throw err;
    }

    if (first.length === 0) {
      try {
        await reader.cancel();
      } catch {}
      fail("Le lien source a renvoyé un fichier vide.");
    }

    const headText = first
      .toString("utf8", 0, Math.min(first.length, 256))
      .replace(/^\uFEFF/, "")
      .trimStart();
    if (/^<(?:!doctype\s+html|html|head|body)\b/i.test(headText)) {
      try {
        await reader.cancel();
      } catch {}
      fail("Le lien renvoie une page web (HTML), pas une vidéo. Utilise le lien direct du fichier média.");
    }
    if (headText.startsWith("#EXTM3U")) {
      try {
        await reader.cancel();
      } catch {}
      const playlist = await resolveMediaPlaylist(finalUrl.toString(), headers, guard);
      return {
        stream: buildHlsStream(playlist, headers, guard),
        name: hlsDisplayName(displayName),
        size: null,
        contentType,
        finalUrl: finalUrl.toString(),
        acceptRanges: false,
        kind: "hls",
      };
    }

    const counter = { total: 0 };
    for (const chunk of prefixChunks) {
      counter.total += chunk.length;
      checkRemoteBytes(counter.total);
    }
    async function* replay() {
      let completed = false;
      try {
        for (const chunk of prefixChunks) yield chunk;
        prefixChunks.length = 0;
        if (!ended) {
          for (;;) {
            const { value, done } = await readGuardedChunk(reader, guard);
            if (done) break;
            if (!value?.byteLength) continue;
            const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            counter.total += chunk.byteLength;
            checkRemoteBytes(counter.total);
            yield chunk;
          }
        }
        if (size != null && counter.total < size) {
          throw new RemoteMediaError(
            `Téléchargement interrompu : le lien source a envoyé ${formatRemoteBytes(counter.total)} sur ${formatRemoteBytes(size)} (fichier tronqué).`
          );
        }
        if (counter.total === 0) {
          throw new RemoteMediaError("Le lien source a renvoyé un fichier vide.");
        }
        completed = true;
      } finally {
        // Consommateur interrompu (échec disque, FFmpeg arrêté, flux détruit) :
        // libère tout de suite la connexion HTTP source au lieu de la laisser
        // ouverte jusqu'au délai.
        if (!completed) {
          try {
            await reader.cancel();
          } catch {}
        }
        try {
          reader.releaseLock();
        } catch {}
        guard.dispose();
      }
    }
    const stream = Readable.from(replay());
    stream.on("close", () => guard.dispose());
    return {
      stream,
      name: displayName,
      size,
      contentType,
      finalUrl: finalUrl.toString(),
      acceptRanges,
      kind: "file",
    };
  } catch (err) {
    guard.dispose();
    throw err;
  }
}

// Ouvre une plage d'octets d'un lien HTTP (requête Range). Utilisé par le
// worker pour télécharger un fichier en plusieurs connexions parallèles. Le
// serveur doit répondre HTTP 206 avec la plage exacte demandée ; sinon une
// RemoteMediaError est levée et le worker retombe sur une seule connexion.
export async function openRemoteRange(
  rawUrl,
  {
    referer,
    origin,
    start,
    end,
    idleTimeoutMs,
    totalTimeoutMs,
    allowPrivateHosts = false,
    signal = null,
  } = {}
) {
  const from = Number(start);
  const to = Number(end);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
    fail("Plage de téléchargement invalide.", 400);
  }
  const expectedLength = to - from + 1;
  if (expectedLength > MAX_REMOTE_BYTES) {
    fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
  }
  const url = normalizeRemoteUrl(rawUrl);
  const headers = buildRemoteHeaders({
    referer,
    origin,
    range: `bytes=${from}-${to}`,
  });
  const guard = createDownloadGuard({
    idleTimeoutMs,
    totalTimeoutMs,
    allowPrivateHosts,
    signal,
  });
  try {
    const { res, url: finalUrl } = await fetchWithRedirects(url, headers, guard);
    if (res.status === 200) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le serveur ignore les requêtes par plages (Range non pris en charge).");
    }
    checkResponse(res);
    if (res.status !== 206) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail(`Le serveur n'a pas renvoyé la plage demandée (HTTP ${res.status}).`);
    }
    const encoding = String(res.headers.get("content-encoding") || "").trim().toLowerCase();
    if (encoding && encoding !== "identity") {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le serveur compresse la réponse : téléchargement par plages impossible.");
    }
    const contentRange = String(res.headers.get("content-range") || "").trim();
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
    if (!match || Number(match[1]) !== from || Number(match[2]) !== to) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le serveur a renvoyé une plage de téléchargement inattendue.");
    }
    const totalSize = match[3] === "*" ? null : Number(match[3]);
    if (totalSize != null && totalSize > MAX_REMOTE_BYTES) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
    }
    const contentLengthRaw = Number(res.headers.get("content-length"));
    if (
      Number.isFinite(contentLengthRaw) &&
      contentLengthRaw > 0 &&
      contentLengthRaw !== expectedLength
    ) {
      try {
        await res.body?.cancel?.();
      } catch {}
      fail("Le serveur a annoncé une longueur de plage incorrecte.");
    }
    const reader = res.body?.getReader();
    if (!reader) fail("Le lien source a répondu sans contenu.");
    let received = 0;
    async function* generate() {
      let completed = false;
      try {
        for (;;) {
          const { value, done } = await readGuardedChunk(reader, guard, "plage");
          if (done) break;
          if (!value?.byteLength) continue;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.byteLength;
          if (received > expectedLength) {
            throw new RemoteMediaError(
              "Le serveur a envoyé plus de données que la plage demandée."
            );
          }
          yield chunk;
        }
        if (received !== expectedLength) {
          throw new RemoteMediaError(
            `Téléchargement par plages incomplet : ${formatRemoteBytes(received)} reçus sur ${formatRemoteBytes(expectedLength)} (fichier tronqué ou altéré).`
          );
        }
        completed = true;
      } finally {
        if (!completed) {
          try {
            await reader.cancel();
          } catch {}
        }
        try {
          reader.releaseLock();
        } catch {}
        guard.dispose();
      }
    }
    const stream = Readable.from(generate());
    stream.on("close", () => guard.dispose());
    return {
      stream,
      start: from,
      end: to,
      size: expectedLength,
      totalSize,
      finalUrl: finalUrl.toString(),
      kind: "range",
    };
  } catch (err) {
    guard.dispose();
    throw err;
  }
}
