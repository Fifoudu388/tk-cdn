// Fichiers statiques et compression HTTP du Dashboard.
// - Les fichiers publics (HTML, CSS, JS, hls.js) sont gardés en mémoire avec
//   leur version (empreinte du contenu), leur variante gzip et brotli : plus
//   aucune lecture disque ni recompression à chaque requête.
// - Les pages HTML référencent les assets avec ?v=<version> : le navigateur
//   les garde un an (immutable). Sans version, revalidation par ETag (304).
// - Les réponses dynamiques compressibles (JSON des API, HTML, texte) sont
//   compressées en brotli ou gzip selon Accept-Encoding.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);
const COMPRESS_THRESHOLD = 1024;
const STATIC_BROTLI_QUALITY = 9;
const DYNAMIC_BROTLI_QUALITY = 4;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function mimeForPath(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function isCompressibleType(type) {
  if (!type) return false;
  if (type.startsWith("text/")) return true;
  if (type === "application/json" || type === "application/javascript") return true;
  if (type === "image/svg+xml" || type === "application/xml") return true;
  return type.endsWith("+json") || type.endsWith("+xml");
}

// Choisit br ou gzip en respectant les q-values de Accept-Encoding.
export function pickEncoding(header) {
  if (!header) return null;
  let br = -1;
  let gzip = -1;
  let star = -1;
  for (const part of String(header).split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q=([\d.]+)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    if (!Number.isFinite(q)) q = 0;
    if (name === "br") br = q;
    else if (name === "gzip" || name === "x-gzip") gzip = Math.max(gzip, q);
    else if (name === "*") star = q;
  }
  if (br < 0) br = star;
  if (gzip < 0) gzip = star;
  if (br > 0) return "br";
  if (gzip > 0) return "gzip";
  return null;
}

function appendVary(res, field) {
  const current = res.getHeader("Vary");
  if (!current) {
    res.setHeader("Vary", field);
    return;
  }
  const list = String(current)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!list.some((value) => value.toLowerCase() === field.toLowerCase())) list.push(field);
  res.setHeader("Vary", list.join(", "));
}

function etagMatches(header, etag) {
  if (!header) return false;
  const raw = String(header).trim();
  if (raw === "*") return true;
  const target = etag.replace(/^W\//, "");
  return raw.split(",").some((entry) => entry.trim().replace(/^W\//, "") === target);
}

// ---------- Assets en mémoire ----------
export function createAssets({ publicDir, hlsPath = null } = {}) {
  const cache = new Map(); // chemin absolu -> entrée

  function loadEntry(absPath) {
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    const cached = cache.get(absPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    let raw;
    try {
      raw = fs.readFileSync(absPath);
    } catch {
      return null;
    }
    const mime = mimeForPath(absPath);
    const entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      raw,
      version: "",
      mime,
      lastModified: stat.mtime.toUTCString(),
      gzip: null,
      br: null,
      html: null,
    };
    if (mime.startsWith("text/html")) {
      // Les pages HTML référencent les assets avec ?v=<version>.
      const rewritten = rewriteHtml(raw.toString("utf8"));
      entry.raw = Buffer.from(rewritten, "utf8");
      entry.html = rewritten;
    }
    entry.version = crypto.createHash("sha1").update(entry.raw).digest("hex").slice(0, 12);
    cache.set(absPath, entry);
    return entry;
  }

  function encodedBody(entry, encoding) {
    if (encoding === "br") {
      if (!entry.br) {
        entry.br = zlib.brotliCompressSync(entry.raw, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: STATIC_BROTLI_QUALITY },
        });
      }
      return entry.br;
    }
    if (encoding === "gzip") {
      if (!entry.gzip) entry.gzip = zlib.gzipSync(entry.raw, { level: 6 });
      return entry.gzip;
    }
    return entry.raw;
  }

  function resolvePublicPath(urlPath) {
    if (hlsPath && urlPath === "/vendor/hls.min.js") return hlsPath;
    if (!urlPath || urlPath.startsWith("/vendor/")) return null;
    if (!/\.(css|js)$/i.test(urlPath)) return null;
    const abs = path.resolve(publicDir, `.${urlPath}`);
    if (abs !== publicDir && !abs.startsWith(publicDir + path.sep)) return null;
    return abs;
  }

  function rewriteHtml(html) {
    return html.replace(
      /(\b(?:src|href)=")(\/(?!\/)[^"?#]+)(?:\?[^"#]*)?(")/g,
      (whole, prefix, urlPath, suffix) => {
        const abs = resolvePublicPath(urlPath);
        if (!abs) return whole;
        const entry = loadEntry(abs);
        if (!entry) return whole;
        return `${prefix}${urlPath}?v=${entry.version}${suffix}`;
      }
    );
  }

  // Texte HTML avec les URLs d'assets versionnées (?v=version).
  function readHtml(absPath) {
    const entry = loadEntry(absPath);
    if (!entry) return null;
    return entry.html ?? entry.raw.toString("utf8");
  }

  function sendEntry(req, res, absPath, { cacheControl } = {}) {
    const entry = loadEntry(absPath);
    if (!entry) return false;
    const compressible =
      isCompressibleType(entry.mime.split(";")[0].trim()) &&
      entry.raw.length >= COMPRESS_THRESHOLD &&
      !req.headers.range;
    const encoding = compressible ? pickEncoding(req.headers["accept-encoding"]) : null;
    const suffix = encoding === "br" ? "-br" : encoding === "gzip" ? "-gz" : "";
    const etag = `"${entry.version}${suffix}"`;
    let policy = cacheControl;
    if (policy === undefined) {
      const isHtml = entry.mime.startsWith("text/html");
      const ext = path.extname(absPath).toLowerCase();
      if (isHtml) policy = "no-store";
      else if (path.basename(absPath) === "sw.js") policy = "no-cache";
      else if (ext === ".woff2" || ext === ".woff") policy = "public, max-age=2592000";
      else if (req.query?.v === entry.version) policy = "public, max-age=31536000, immutable";
      else policy = "public, max-age=0, must-revalidate";
    }
    res.setHeader("Content-Type", entry.mime);
    res.setHeader("Cache-Control", policy);
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", entry.lastModified);
    if (compressible) appendVary(res, "Accept-Encoding");
    if (etagMatches(req.headers["if-none-match"], etag)) {
      res.statusCode = 304;
      res.removeHeader("Content-Length");
      res.end();
      return true;
    }
    const body = encodedBody(entry, encoding);
    if (encoding) res.setHeader("Content-Encoding", encoding === "br" ? "br" : "gzip");
    res.setHeader("Content-Length", String(body.length));
    if (req.method === "HEAD") res.end();
    else res.end(body);
    return true;
  }

  function middleware(req, res, next) {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    let pathname;
    try {
      pathname = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    if (!pathname || pathname.includes("\0")) return next();
    if (pathname === "/vendor/hls.min.js") {
      if (!hlsPath) return next();
      return sendEntry(req, res, hlsPath) ? undefined : next();
    }
    if (pathname.startsWith("/vendor/")) return next();
    let rel = pathname.replace(/^\/+/, "");
    if (!rel || rel.endsWith("/")) rel += "index.html";
    if (rel.split("/").includes("..")) return next();
    const abs = path.resolve(publicDir, rel);
    if (abs !== publicDir && !abs.startsWith(publicDir + path.sep)) return next();
    const entry = loadEntry(abs);
    if (!entry) return next();
    // Les requêtes Range gardent le comportement de express.static.
    if (req.headers.range) return next();
    return sendEntry(req, res, abs) ? undefined : next();
  }

  // Précompresse en arrière-plan les fichiers les plus demandés (threadpool).
  async function warm() {
    const targets = [];
    try {
      for (const name of fs.readdirSync(publicDir)) {
        if (/\.(html|css|js)$/i.test(name)) targets.push(path.join(publicDir, name));
      }
      const jsDir = path.join(publicDir, "js");
      for (const name of fs.readdirSync(jsDir)) {
        if (/\.js$/i.test(name)) targets.push(path.join(jsDir, name));
      }
    } catch {
      // dossier absent : rien à précompresser
    }
    if (hlsPath) targets.push(hlsPath);
    for (const absPath of targets) {
      const entry = loadEntry(absPath);
      if (!entry || entry.raw.length < COMPRESS_THRESHOLD) continue;
      if (!isCompressibleType(entry.mime.split(";")[0].trim())) continue;
      const raw = entry.raw;
      try {
        if (!entry.gzip) entry.gzip = await gzipAsync(raw, { level: 9 });
        if (!entry.br) {
          entry.br = await brotliAsync(raw, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: STATIC_BROTLI_QUALITY },
          });
        }
      } catch {
        // la compression à la demande prendra le relais
      }
    }
  }

  return { middleware, sendEntry, readHtml, rewriteHtml, warm, loadEntry };
}

// ---------- Compression des réponses dynamiques ----------
export function compressionMiddleware() {
  return (req, res, next) => {
    const encoding = pickEncoding(req.headers["accept-encoding"]);
    if (!encoding) return next();

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    let mode = null; // "raw" ou "buffer"
    let chunks = null;

    const decide = () => {
      if (mode) return mode;
      const status = res.statusCode;
      if (
        req.method === "HEAD" ||
        status === 204 ||
        status === 304 ||
        (status >= 100 && status < 200)
      ) {
        mode = "raw";
        return mode;
      }
      if (res.getHeader("Content-Encoding") || req.headers.range) {
        mode = "raw";
        return mode;
      }
      const type = String(res.getHeader("Content-Type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      // Flux d'événements (SSE) : jamais compressé ni mis en tampon, sinon
      // les événements n'arriveraient qu'à la fermeture de la connexion.
      if (type === "text/event-stream") {
        mode = "raw";
        return mode;
      }
      if (!isCompressibleType(type)) {
        mode = "raw";
        return mode;
      }
      appendVary(res, "Accept-Encoding");
      mode = "buffer";
      chunks = [];
      return mode;
    };

    const toBuffer = (chunk, chunkEncoding) => {
      if (chunk === undefined || chunk === null) return null;
      if (Buffer.isBuffer(chunk)) return chunk;
      if (chunk instanceof Uint8Array) return Buffer.from(chunk);
      return Buffer.from(String(chunk), typeof chunkEncoding === "string" ? chunkEncoding : "utf8");
    };

    const flush = (finalChunk, finalEncoding, callback) => {
      const parts = chunks || [];
      const extra = toBuffer(finalChunk, finalEncoding);
      if (extra) parts.push(extra);
      const raw = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      if (raw.length === 0) {
        res.removeHeader("Content-Length");
        return originalEnd(callback);
      }
      if (raw.length < COMPRESS_THRESHOLD) {
        res.setHeader("Content-Length", String(raw.length));
        return originalEnd(raw, callback);
      }
      const body =
        encoding === "br"
          ? zlib.brotliCompressSync(raw, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: DYNAMIC_BROTLI_QUALITY },
            })
          : zlib.gzipSync(raw, { level: 6 });
      res.removeHeader("Content-Length");
      res.setHeader("Content-Encoding", encoding === "br" ? "br" : "gzip");
      res.setHeader("Content-Length", String(body.length));
      return originalEnd(body, callback);
    };

    res.write = function (chunk, chunkEncoding, callback) {
      if (decide() === "raw") return originalWrite(chunk, chunkEncoding, callback);
      const data = toBuffer(chunk, typeof chunkEncoding === "string" ? chunkEncoding : undefined);
      if (data) chunks.push(data);
      const done = typeof chunkEncoding === "function" ? chunkEncoding : callback;
      if (typeof done === "function") process.nextTick(done);
      return true;
    };

    res.end = function (chunk, chunkEncoding, callback) {
      let data = chunk;
      let dataEncoding = chunkEncoding;
      let done = callback;
      if (typeof chunk === "function") {
        done = chunk;
        data = undefined;
        dataEncoding = undefined;
      } else if (typeof chunkEncoding === "function") {
        done = chunkEncoding;
        dataEncoding = undefined;
      }
      if (decide() === "raw") return originalEnd(data, dataEncoding, done);
      return flush(data, dataEncoding, done);
    };

    next();
  };
}
