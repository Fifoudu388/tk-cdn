// Service worker : intercepte les PNG servis par le CDN TikTok,
// extrait le segment .ts caché dans les pixels et le renvoie au lecteur.
importScripts("/js/png-payload.js");
const { extractPayload, isPng } = self.TkCdnPngPayload;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const host = url.hostname;
  if (!host.endsWith("ibyteimg.com") && !host.endsWith("tiktokcdn.com")) return;
  event.respondWith(handleSegment(event.request));
});

async function handleSegment(request) {
  try {
    const response = await fetch(request, { credentials: "omit" });
    if (!response.ok) return response;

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
    return new Response("Erreur de lecture du segment", { status: 502 });
  }
}
