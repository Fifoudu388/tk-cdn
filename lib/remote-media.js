// Téléchargement d'un média depuis un lien HTTP(S) : fichier direct ou
// playlist HLS (M3U8). Le flux obtenu part dans le pipeline habituel
// (startJobFromStream / enqueueJobFromStream), comme un fichier envoyé.
import { Readable } from "node:stream";

export const MAX_REMOTE_BYTES = 8 * 1024 * 1024 * 1024;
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

export function buildRemoteHeaders({ referer, origin } = {}) {
  const headers = {
    accept: "*/*",
    "user-agent": USER_AGENT,
  };
  const refererValue = cleanHeaderValue(referer, "Le Referer");
  const originValue = cleanHeaderValue(origin, "L'Origin");
  if (refererValue) headers.referer = refererValue;
  if (originValue) headers.origin = originValue;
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

async function fetchWithRedirects(rawUrl, headers) {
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEADERS_TIMEOUT_MS);
    timer.unref?.();
    let res;
    try {
      res = await fetch(current, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw translateFetchError(err);
    }
    clearTimeout(timer);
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

async function resolveMediaPlaylist(initialUrl, headers, depth = 0) {
  if (depth > MAX_PLAYLIST_VARIANTS) {
    fail("La playlist M3U8 contient trop de niveaux de variantes.");
  }
  const { res, url } = await fetchWithRedirects(initialUrl, headers);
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
    text = await res.text();
  } catch (err) {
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
    return resolveMediaPlaylist(next, headers, depth + 1);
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

async function* streamRemoteBytes(targetUrl, headers, counter, label) {
  const { res } = await fetchWithRedirects(targetUrl, headers);
  checkResponse(res);
  const reader = res.body?.getReader();
  if (!reader) return;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      counter.total += value.byteLength;
      checkRemoteBytes(counter.total);
      yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } catch (err) {
    if (err instanceof RemoteMediaError) throw err;
    throw new RemoteMediaError(
      `Téléchargement interrompu (${label}) : ${err?.message || "connexion perdue"}.`
    );
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

function buildHlsStream(playlist, headers) {
  const counter = { total: 0 };
  async function* generate() {
    let lastMap = null;
    for (const entry of playlist.entries) {
      if (entry.map && entry.map !== lastMap) {
        lastMap = entry.map;
        yield* streamRemoteBytes(entry.map, headers, counter, "segment d'initialisation");
      }
      yield* streamRemoteBytes(entry.url, headers, counter, "segment");
    }
  }
  return Readable.from(generate());
}

// Ouvre le lien source (fichier direct ou playlist HLS). Renvoie un flux
// lisible par le pipeline, le nom du média et sa taille si connue.
export async function openRemoteMedia(rawUrl, { referer, origin } = {}) {
  const url = normalizeRemoteUrl(rawUrl);
  const headers = buildRemoteHeaders({ referer, origin });
  const { res, url: finalUrl } = await fetchWithRedirects(url, headers);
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
  const contentLength = Number(res.headers.get("content-length"));
  const size = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
  if (size && size > MAX_REMOTE_BYTES) {
    try {
      await res.body?.cancel?.();
    } catch {}
    fail("La vidéo téléchargée dépasse la limite de 8 Go.", 413);
  }

  const looksHls =
    /mpegurl/i.test(contentType) || /\.m3u8?$/i.test(finalUrl.pathname);
  if (looksHls) {
    try {
      await res.body?.cancel?.();
    } catch {}
    const playlist = await resolveMediaPlaylist(finalUrl.toString(), headers);
    return {
      stream: buildHlsStream(playlist, headers),
      name: hlsDisplayName(displayName),
      size: null,
      contentType,
      finalUrl: finalUrl.toString(),
      kind: "hls",
    };
  }

  const reader = res.body?.getReader();
  if (!reader) fail("Le lien source a répondu sans contenu.");
  const prefixChunks = [];
  let first = Buffer.alloc(0);
  let ended = false;
  try {
    while (first.length < 64 && !ended) {
      const { value, done } = await reader.read();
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
    if (err instanceof RemoteMediaError) throw err;
    throw new RemoteMediaError(
      `Téléchargement interrompu : ${err?.message || "connexion perdue"}.`
    );
  }

  if (first.toString("utf8", 0, Math.min(first.length, 256)).replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
    try {
      await reader.cancel();
    } catch {}
    const playlist = await resolveMediaPlaylist(finalUrl.toString(), headers);
    return {
      stream: buildHlsStream(playlist, headers),
      name: hlsDisplayName(displayName),
      size: null,
      contentType,
      finalUrl: finalUrl.toString(),
      kind: "hls",
    };
  }

  const counter = { total: 0 };
  for (const chunk of prefixChunks) {
    counter.total += chunk.length;
    checkRemoteBytes(counter.total);
  }
  async function* replay() {
    for (const chunk of prefixChunks) yield chunk;
    if (ended) return;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        counter.total += chunk.byteLength;
        checkRemoteBytes(counter.total);
        yield chunk;
      }
    } catch (err) {
      if (err instanceof RemoteMediaError) throw err;
      throw new RemoteMediaError(
        `Téléchargement interrompu : ${err?.message || "connexion perdue"}.`
      );
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }
  const stream = Readable.from(replay());
  stream.on("close", () => {
    reader.cancel().catch(() => {});
  });
  return {
    stream,
    name: displayName,
    size,
    contentType,
    finalUrl: finalUrl.toString(),
    kind: "file",
  };
}
