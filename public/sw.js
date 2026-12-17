// Service worker : intercepte les PNG servis par le CDN TikTok,
// extrait le segment .ts caché dans les pixels et le renvoie au lecteur.
// Le flux vidéo ne passe jamais par tk-cdn : le navigateur télécharge les
// segments directement sur le CDN TikTok, puis les décode ici.
importScripts("/js/png-payload.js");
const { extractPayload, isPng } = self.TkCdnPngPayload;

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
  event.respondWith(handleSegment(event.request));
});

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
