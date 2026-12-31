// Redirige les appels TikTok et Dropbox du serveur vers le mock local.
// Utilisé uniquement par les tests : aucun changement dans le code de production.
const MOCK_BASE = process.env.MOCK_BASE;
if (MOCK_BASE) {
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const rewrites = [
    ["https://business.tiktok.com", "/tiktok"],
    ["https://ads.tiktok.com", "/ads"],
    ["https://api.dropboxapi.com", "/dropbox-api"],
    ["https://content.dropboxapi.com", "/dropbox-content"],
    ["https://mockcdn.tiktok.test", "/cdn"],
    ["https://huggingface.co", "/hf"],
  ];
  globalThis.fetch = (input, init) => {
    let url = "";
    if (typeof input === "string") url = input;
    else if (input instanceof URL) url = input.href;
    else if (input && typeof input.url === "string") url = input.url;
    for (const [prefix, replacement] of rewrites) {
      if (url.startsWith(prefix)) {
        const mapped = `${MOCK_BASE}${replacement}${url.slice(prefix.length)}`;
        if (typeof Request !== "undefined" && input instanceof Request) {
          return nativeFetch(new Request(mapped, input));
        }
        return nativeFetch(mapped, init);
      }
    }
    return nativeFetch(input, init);
  };
}
