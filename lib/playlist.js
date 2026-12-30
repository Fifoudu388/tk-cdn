// Validation et réécriture strictes des playlists HLS servies ou importées.
// Une playlist ne doit contenir que des balises HLS connues, une seule clé AES
// pointant vers CE contenu et exactement les segments de CE job, dans l'ordre.
//
// Deux formats sont acceptés :
//  - classique : une ligne par segment `seg_00000.ts` (images PNG TikTok par
//    segment de la bibliothèque Creative) ;
//  - bundles : `#EXT-X-BYTERANGE:longueur@offset` suivi du nom interne
//    `<id>-bundle_00000.image` (plusieurs segments par fichier). Le fichier est
//    soit un PNG ad-site signé (ancien mode, illisible depuis le re-encodage
//    TikTok), soit un bundle rangé sur Dropbox et servi par le Dashboard avec
//    Range. La playlist stockée ne contient jamais d'URL : elle est ajoutée à
//    la volée par rewritePlaylist depuis job.bundles ou la route interne.
import { isAdSiteCdnUrl } from "./tiktok.js";

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const BUNDLE_ID_RE = /^bundle_\d{5}$/;
const BUNDLE_NAME_RE = /^[0-9a-f-]{36}-bundle_\d{5}\.image$/i;
// Route interne du Dashboard qui sert un bundle Dropbox (avec jeton public ou
// jeton de lien direct). Aucune autre URL relative n'est acceptée.
const INTERNAL_BUNDLE_URL_RE =
  /^\/(?:api\/public\/player|hls-direct|hls)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/bundle\/bundle_\d{5}(?:\?t=[A-Za-z0-9%._~-]+)?$/i;

export function isBundleSegment(segment) {
  return Boolean(
    segment &&
      typeof segment.bundle === "string" &&
      BUNDLE_ID_RE.test(segment.bundle) &&
      Number.isInteger(segment.offset) &&
      segment.offset >= 0 &&
      Number.isInteger(segment.length) &&
      segment.length > 0
  );
}

export function isBundleJob(job) {
  return Array.isArray(job?.segments) && job.segments.some(isBundleSegment);
}

function bundleNames(jobId, bundleId) {
  return `${jobId}-${bundleId}.image`;
}

function bundleIdFromLine(jobId, line) {
  const id = String(jobId || "");
  if (!id) return null;
  const text = String(line || "");
  const prefix = `${id}-`;
  if (!text.startsWith(prefix) || !text.endsWith(".image")) return null;
  const bundleId = text.slice(prefix.length, -".image".length);
  return BUNDLE_ID_RE.test(bundleId) ? bundleId : null;
}

function expectedEntries(job) {
  const list = Array.isArray(job?.segments) ? job.segments : [];
  if (list.length === 0) return [];
  const mapped = list.map((segment) => ({
    entry: segment,
    name: typeof segment?.segment === "string" ? segment.segment : "",
  }));
  if (mapped.some(({ name }) => !SEGMENT_RE.test(name))) return null;
  mapped.sort((a, b) => a.name.localeCompare(b.name));
  for (let i = 1; i < mapped.length; i++) {
    if (mapped[i].name === mapped[i - 1].name) return null;
  }
  return mapped;
}

export function validateWorkerPlaylist(playlist, job) {
  if (
    typeof playlist !== "string" ||
    !job?.id ||
    typeof job.token !== "string" ||
    !job.token
  ) {
    return "Playlist invalide envoyée par le worker.";
  }
  if (playlist.length < 20 || playlist.length > 1_000_000 || playlist.includes("\0")) {
    return "Playlist invalide envoyée par le worker.";
  }
  const lines = playlist.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0 || lines[0] !== "#EXTM3U") {
    return "Playlist invalide envoyée par le worker.";
  }
  const list = Array.isArray(job.segments) ? job.segments : [];
  const expected = expectedEntries(job);
  if (list.length === 0 || !expected) {
    return "Segments du contenu invalides.";
  }
  const bundleMode = expected.some(({ entry }) => isBundleSegment(entry));
  if (bundleMode && expected.some(({ entry }) => !isBundleSegment(entry))) {
    return "Segments du contenu invalides.";
  }
  const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(
    `^#EXT-X-KEY:METHOD=AES-128,URI="/key/${escapeRe(job.id)}\\?k=${escapeRe(job.token)}"(?:,IV=0x[0-9A-Fa-f]{32})?$`
  );
  let keyCount = 0;
  let segmentIndex = 0;
  let expectInf = false;
  let pendingRange = null;
  let sawEnd = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || sawEnd) {
      return "Playlist invalide envoyée par le worker.";
    }
    if (line === "#EXT-X-ENDLIST") {
      if (expectInf || pendingRange) return "Playlist invalide envoyée par le worker.";
      sawEnd = true;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY")) {
      if (keyCount > 0 || segmentIndex > 0 || expectInf || pendingRange || !keyRe.test(line)) {
        return "Playlist invalide : clé AES ou URI de clé non autorisée.";
      }
      keyCount++;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE")) {
      if (!bundleMode || !expectInf || pendingRange) {
        return "Playlist invalide envoyée par le worker.";
      }
      const match = /^#EXT-X-BYTERANGE:(\d+)@(\d+)$/.exec(line);
      if (!match) return "Playlist invalide envoyée par le worker.";
      const length = Number(match[1]);
      const offset = Number(match[2]);
      if (!Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(offset) || offset < 0) {
        return "Playlist invalide envoyée par le worker.";
      }
      pendingRange = { length, offset };
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      if (expectInf || pendingRange || segmentIndex >= expected.length) {
        return "Playlist invalide envoyée par le worker.";
      }
      const match = /^#EXTINF:(\d+(?:\.\d+)?),$/.exec(line);
      const duration = match ? Number(match[1]) : NaN;
      if (!Number.isFinite(duration) || duration <= 0 || duration > 86_400) {
        return "Playlist invalide envoyée par le worker.";
      }
      expectInf = true;
      continue;
    }
    if (line.startsWith("#")) {
      if (expectInf || pendingRange) return "Playlist invalide envoyée par le worker.";
      if (/^#EXT-X-VERSION:\d{1,3}$/.test(line)) {
        if (segmentIndex > 0) return "Playlist invalide envoyée par le worker.";
        continue;
      }
      if (/^#EXT-X-TARGETDURATION:\d{1,4}$/.test(line)) {
        const value = Number(line.slice(line.indexOf(":") + 1));
        if (!Number.isFinite(value) || value <= 0 || value > 3600) {
          return "Playlist invalide envoyée par le worker.";
        }
        continue;
      }
      if (/^#EXT-X-MEDIA-SEQUENCE:\d{1,9}$/.test(line)) continue;
      if (line === "#EXT-X-PLAYLIST-TYPE:VOD" || line === "#EXT-X-INDEPENDENT-SEGMENTS") {
        continue;
      }
      return "Playlist invalide : balise non autorisée.";
    }
    if (!expectInf) return "Playlist invalide envoyée par le worker.";
    if (segmentIndex >= expected.length) {
      return "Playlist invalide : segment inattendu.";
    }
    const { entry, name } = expected[segmentIndex];
    if (bundleMode) {
      if (!pendingRange) {
        return "Playlist invalide : plage #EXT-X-BYTERANGE manquante pour un segment.";
      }
      if (entry.offset !== pendingRange.offset || entry.length !== pendingRange.length) {
        return "Playlist invalide : plage de segment inattendue.";
      }
      if (line !== bundleNames(job.id, entry.bundle)) {
        return "Playlist invalide : segment inattendu.";
      }
      if (!BUNDLE_NAME_RE.test(line)) return "Playlist invalide : segment inattendu.";
    } else {
      if (pendingRange) return "Playlist invalide envoyée par le worker.";
      if (line !== name) {
        return "Playlist invalide : segment inattendu.";
      }
    }
    segmentIndex++;
    expectInf = false;
    pendingRange = null;
  }
  if (!sawEnd || keyCount !== 1 || expectInf || pendingRange || segmentIndex !== expected.length) {
    return "Playlist invalide envoyée par le worker.";
  }
  return null;
}

// Reconstruit une playlist valide à partir des segments déjà envoyés (reprise
// d'un job échoué pendant la finalisation, sans playlist d'origine). La durée
// de chaque segment est la moyenne de la durée connue ; la lecture HLS reste
// correcte puisque les segments TS portent leurs propres horodatages.
// Pour un job en bundles ad-site, chaque segment reprend sa plage
// #EXT-X-BYTERANGE et son bundle.
export function buildFallbackPlaylist(job) {
  const list = (Array.isArray(job?.segments) ? job.segments : [])
    .filter((entry) => entry && SEGMENT_RE.test(String(entry.segment || "")))
    .sort((a, b) => a.segment.localeCompare(b.segment));
  if (!job?.id || typeof job.token !== "string" || !job.token || list.length === 0) {
    throw new Error("Segments ou jeton insuffisants pour reconstruire la playlist.");
  }
  const bundleMode = list.some((entry) => isBundleSegment(entry));
  if (bundleMode && list.some((entry) => !isBundleSegment(entry))) {
    throw new Error("Segments de bundle incomplets pour reconstruire la playlist.");
  }
  const totalDuration =
    (Number.isFinite(Number(job.duration)) && Number(job.duration) > 0
      ? Number(job.duration)
      : null) ||
    (Number.isFinite(Number(job.convertDuration)) && Number(job.convertDuration) > 0
      ? Number(job.convertDuration)
      : null);
  const segDuration = totalDuration
    ? totalDuration / list.length
    : Number(job.segDuration) > 0
      ? Number(job.segDuration)
      : 6;
  const duration = Math.min(86_400, Math.max(0.001, Math.round(segDuration * 1e6) / 1e6));
  const targetDuration = Math.min(3600, Math.max(1, Math.ceil(duration)));
  const lines = [
    "#EXTM3U",
    `#EXT-X-VERSION:${bundleMode ? 7 : 3}`,
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-KEY:METHOD=AES-128,URI="/key/${job.id}?k=${job.token}"`,
  ];
  for (const entry of list) {
    lines.push(`#EXTINF:${duration.toFixed(6)},`);
    if (bundleMode) {
      lines.push(`#EXT-X-BYTERANGE:${entry.length}@${entry.offset}`);
      lines.push(bundleNames(job.id, entry.bundle));
    } else {
      lines.push(entry.segment);
    }
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

// Retourne une playlist valide pour ce job : la playlist stockée si c'est un
// vrai manifeste HLS conforme (balises connues, clé et segments du job), sinon
// une playlist reconstruite depuis les segments et la durée connue, relue sans
// reconvertir la vidéo. Ne laisse jamais passer un corps qui n'est pas un
// manifeste HLS (corps d'erreur amont comme « error code: 502 », page HTML,
// JSON, corps vide...).
export function ensureValidPlaylist(storedPlaylist, job) {
  if (typeof storedPlaylist === "string") {
    const stored = storedPlaylist.replace(/\r\n/g, "\n");
    if (validateWorkerPlaylist(stored, job) === null) {
      return { playlist: stored, rebuilt: false };
    }
  }
  let rebuilt;
  try {
    rebuilt = buildFallbackPlaylist(job);
  } catch (err) {
    throw new Error(`Playlist absente ou invalide et impossible à reconstruire : ${err.message}`);
  }
  const error = validateWorkerPlaylist(rebuilt, job);
  if (error) {
    throw new Error(`Playlist reconstruite invalide : ${error}`);
  }
  return { playlist: rebuilt, rebuilt: true };
}

// Réécrit une playlist validée avec l'URI de clé et les URLs de segments du
// serveur (CDN TikTok, route publique, hls-direct...). Aucune autre URL ne peut
// être injectée : la clé est reconstruite et chaque segment est mappé.
// Pour un job en bundles ad-site, le nom interne `<id>-bundle_XXXXX.image` est
// remplacé par l'URL signée courante de job.bundles (`bundleUrls`), sans
// toucher aux lignes #EXT-X-BYTERANGE : un renouvellement de signature se fait
// donc en mettant à jour job.bundles, sans réécrire la playlist stockée.
export function rewritePlaylist(playlist, job, { keyUri, segmentUrls, bundleUrls } = {}) {
  const error = validateWorkerPlaylist(playlist, job);
  if (error) throw new Error(error);
  if (typeof keyUri !== "string" || !/^\/[^\s"'<>\\]+$/.test(keyUri)) {
    throw new Error("URI de clé invalide.");
  }
  const lines = playlist.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const out = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-KEY:")) {
      const iv = /,IV=(0x[0-9A-Fa-f]{32})$/.exec(line)?.[1] || "";
      out.push(`#EXT-X-KEY:METHOD=AES-128,URI="${keyUri}"${iv ? `,IV=${iv}` : ""}`);
    } else if (line && !line.startsWith("#")) {
      const bundleId = bundleIdFromLine(job?.id, line);
      if (bundleId) {
        const mapped =
          bundleUrls instanceof Map ? bundleUrls.get(bundleId) : bundleUrls?.[bundleId];
        if (
          typeof mapped !== "string" ||
          (!isAdSiteCdnUrl(mapped) && !INTERNAL_BUNDLE_URL_RE.test(mapped))
        ) {
          throw new Error("URL du bundle absente ou invalide.");
        }
        out.push(mapped);
      } else {
        const mapped = segmentUrls?.[line];
        if (typeof mapped !== "string" || /[\r\n"]/.test(mapped)) {
          throw new Error("URL de segment invalide.");
        }
        out.push(mapped);
      }
    } else {
      out.push(line);
    }
  }
  return `${out.join("\n")}\n`;
}
