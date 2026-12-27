// Validation et réécriture strictes des playlists HLS servies ou importées.
// Une playlist ne doit contenir que des balises HLS connues, une seule clé AES
// pointant vers CE contenu et exactement les segments de CE job, dans l'ordre.
const SEGMENT_RE = /^seg_\d{5}\.ts$/;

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
  if (list.length === 0) {
    return "Aucun segment n'a été enregistré pour ce contenu.";
  }
  const expected = list
    .map((segment) => (typeof segment?.segment === "string" ? segment.segment : ""))
    .filter((name) => SEGMENT_RE.test(name))
    .sort();
  if (expected.length !== list.length || new Set(expected).size !== expected.length) {
    return "Segments du contenu invalides.";
  }
  const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(
    `^#EXT-X-KEY:METHOD=AES-128,URI="/key/${escapeRe(job.id)}\\?k=${escapeRe(job.token)}"(?:,IV=0x[0-9A-Fa-f]{32})?$`
  );
  let keyCount = 0;
  let segmentIndex = 0;
  let expectSegment = false;
  let sawEnd = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || sawEnd) {
      return "Playlist invalide envoyée par le worker.";
    }
    if (line === "#EXT-X-ENDLIST") {
      if (expectSegment) return "Playlist invalide envoyée par le worker.";
      sawEnd = true;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY")) {
      if (keyCount > 0 || segmentIndex > 0 || expectSegment || !keyRe.test(line)) {
        return "Playlist invalide : clé AES ou URI de clé non autorisée.";
      }
      keyCount++;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      if (expectSegment || segmentIndex >= expected.length) {
        return "Playlist invalide envoyée par le worker.";
      }
      const match = /^#EXTINF:(\d+(?:\.\d+)?),$/.exec(line);
      const duration = match ? Number(match[1]) : NaN;
      if (!Number.isFinite(duration) || duration <= 0 || duration > 86_400) {
        return "Playlist invalide envoyée par le worker.";
      }
      expectSegment = true;
      continue;
    }
    if (line.startsWith("#")) {
      if (expectSegment) return "Playlist invalide envoyée par le worker.";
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
    if (!expectSegment) return "Playlist invalide envoyée par le worker.";
    if (segmentIndex >= expected.length || line !== expected[segmentIndex]) {
      return "Playlist invalide : segment inattendu.";
    }
    segmentIndex++;
    expectSegment = false;
  }
  if (!sawEnd || keyCount !== 1 || expectSegment || segmentIndex !== expected.length) {
    return "Playlist invalide envoyée par le worker.";
  }
  return null;
}

// Reconstruit une playlist valide à partir des segments déjà envoyés (reprise
// d'un job échoué pendant la finalisation, sans playlist d'origine). La durée
// de chaque segment est la moyenne de la durée connue ; la lecture HLS reste
// correcte puisque les segments TS portent leurs propres horodatages.
export function buildFallbackPlaylist(job) {
  const list = (Array.isArray(job?.segments) ? job.segments : [])
    .filter((entry) => entry && SEGMENT_RE.test(String(entry.segment || "")))
    .map((entry) => entry.segment)
    .sort();
  if (!job?.id || typeof job.token !== "string" || !job.token || list.length === 0) {
    throw new Error("Segments ou jeton insuffisants pour reconstruire la playlist.");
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
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-KEY:METHOD=AES-128,URI="/key/${job.id}?k=${job.token}"`,
  ];
  for (const name of list) {
    lines.push(`#EXTINF:${duration.toFixed(6)},`, name);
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
export function rewritePlaylist(playlist, job, { keyUri, segmentUrls } = {}) {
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
      const mapped = segmentUrls?.[line];
      if (typeof mapped !== "string" || /[\r\n"]/.test(mapped)) {
        throw new Error("URL de segment invalide.");
      }
      out.push(mapped);
    } else {
      out.push(line);
    }
  }
  return `${out.join("\n")}\n`;
}
