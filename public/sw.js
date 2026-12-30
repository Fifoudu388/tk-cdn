// Service worker : intercepte les images servies par le CDN TikTok. Pour les
// anciens segments cachés dans les pixels d'un PNG, il extrait le .ts. Pour
// les bundles ad-site (JPEG avec commentaires FF FE comme Vodix), il récupère
// la plage Range directement sur TikTok, retire les blocs de marqueur de
// 188 octets et renvoie le .ts chiffré au lecteur. Le flux vidéo ne passe
// jamais par tk-cdn : le navigateur télécharge les segments sur le CDN TikTok.
importScripts("/js/png-payload.js", "/js/jpeg-blocks.js");
const { extractPayload, isPng } = self.TkCdnPngPayload;
const { sliceRange, stripBlocks } = self.TkCdnJpegBlocks;

// Hôtes CDN utilisés par TikTok Business / ByteDance pour les images.
const TIKTOK_CDN_SUFFIXES = [
  "ibyteimg.com",
  "byteimg.com",
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokcdn-eu.com",
  "tiktokcdn-in.com",
  "tiktokcdn-sg.com",
  "tiktokv.com",
  "muscdn.com",
  "pstatp.com",
];

function isTikTokCdnHost(host) {
  return TIKTOK_CDN_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (!isTikTokCdnHost(url.hostname)) return;
  // Fichiers ad-site (.image avec #EXT-X-BYTERANGE) : ce sont des JPEG valides
  // dont les commentaires FF FE portent les segments (format Vodix). hls.js
  // demande la plage avec Range ; le service worker la récupère sur TikTok,
  // retire les blocs de 188 octets et rend le .ts chiffré à hls.js.
  if (url.pathname.includes("/ad-site") || /\.image$/i.test(url.pathname)) {
    if (event.request.headers.get("range")) {
      event.respondWith(handleAdSiteRange(event.request));
    }
    return;
  }
  if (event.request.headers.get("range")) return;
  event.respondWith(handleSegment(event.request));
});

function rangeErrorResponse(status, message) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

async function handleAdSiteRange(request) {
  const header = String(request.headers.get("range") || "").trim();
  const match = /^bytes=(\d+)-(\d*)$/.exec(header);
  if (!match) return fetch(request, { credentials: "omit" });
  const start = Number(match[1]);
  const end = match[2] === "" ? null : Number(match[2]);
  if (!Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end < start))) {
    return rangeErrorResponse(416, "Plage invalide.");
  }
  try {
    const response = await fetch(request, { credentials: "omit" });
    if (!response.ok) {
      return rangeErrorResponse(response.status, `Segment TikTok refusé (HTTP ${response.status}).`);
    }
    const full = new Uint8Array(await response.arrayBuffer());
    const range = sliceRange(full, {
      status: response.status,
      contentRange: response.headers.get("content-range") || "",
      start,
      end,
    });
    const payload = stripBlocks(range);
    return new Response(payload, {
      status: 206,
      headers: {
        "Content-Type": "video/mp2t",
        "Content-Length": String(payload.length),
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[sw] Échec du segment ad-site", request.url, err);
    return rangeErrorResponse(
      502,
      "Segment TikTok inaccessible depuis le navigateur (réseau, CORS ou réponse Range invalide)."
    );
  }
}

async function handleSegment(request) {
  try {
    const response = await fetch(request, { credentials: "omit" });
    if (!response.ok) {
      // Statut conservé pour que le player affiche le code HTTP exact.
      return new Response(`Segment TikTok refusé (HTTP ${response.status}).`, {
        status: response.status,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        },
      });
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    // Si la réponse n'est pas un PNG (déjà un segment .ts), on la renvoie telle quelle.
    const payload = isPng(bytes) ? await extractPayload(bytes) : bytes;

    return new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "video/mp2t",
        "Content-Length": String(payload.length),
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[sw] Échec du segment", request.url, err);
    return new Response("Segment TikTok inaccessible depuis le navigateur (réseau ou CORS).", {
      status: 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    });
  }
}
