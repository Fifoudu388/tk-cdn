// Envoi des PNG vers l'API interne TikTok Business (matériel image)
// et récupération des URLs CDN signées depuis la bibliothèque de matériaux.
// Nécessite TIKTOK_ORG_ID et TIKTOK_COOKIE dans .env.
import { config } from "./config.js";

const API_BASE = "https://business.tiktok.com/api/v3/bm/material";
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

// Cache web_uri -> URL signée (valable jusqu'à son expiration).
const urlCache = new Map();

function orgParam() {
  return encodeURIComponent(config.tiktok.orgId);
}

function apiHeaders() {
  const orgId = orgParam();
  return {
    accept: "application/json, text/plain, */*",
    "accept-language": "fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: "https://business.tiktok.com",
    referer: `https://business.tiktok.com/manage/material/image?org_id=${orgId}`,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    "x-csrftoken": config.tiktok.csrfToken,
    cookie: config.tiktok.cookie,
  };
}

function isSessionError(status, code, detail) {
  if (status === 401 || status === 403 || code === 11001) return true;
  return /not logged in|login required|session expired|cookie|csrf|invalid session/i.test(
    String(detail || "")
  );
}

function sessionError(label, detail) {
  const clean = String(detail || "").replace(/[.\s]+$/, "");
  return new Error(
    `Session TikTok expirée ou cookie invalide (${label}) : ${clean}. Copiez un nouveau cookie dans TIKTOK_COOKIE, puis redémarrez le serveur.`
  );
}

// Appel POST vers l'API TikTok ; renvoie le champ data de la réponse ou lève une erreur lisible.
async function postApi(pathAndQuery, { form, json }, errorLabel) {
  const headers = apiHeaders();
  const init = { method: "POST", headers };
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(json);
  } else {
    init.body = form;
  }

  const response = await fetch(`${API_BASE}${pathAndQuery}`, init);
  const text = await response.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    if (response.status === 401 || response.status === 403) {
      throw sessionError(errorLabel, `HTTP ${response.status}`);
    }
    throw new Error(`${errorLabel} : réponse illisible (HTTP ${response.status}).`);
  }

  if (!response.ok || data?.code !== 0) {
    const detail = data?.msg || data?.message || text.slice(0, 200);
    if (isSessionError(response.status, data?.code, detail)) {
      throw sessionError(errorLabel, detail || `HTTP ${response.status}`);
    }
    throw new Error(
      `${errorLabel} (HTTP ${response.status}, code ${data?.code ?? "?"}) : ${detail}`
    );
  }
  return data.data || {};
}

// Envoie un PNG, l'ajoute à la bibliothèque de contenus et renvoie son web_uri.
export async function uploadPng(pngBuffer, name) {
  const form = new FormData();
  form.append("Filedata", new Blob([pngBuffer], { type: "image/png" }), `${name}.png`);

  const uploaded = await postApi(
    `/image/upload/?org_id=${orgParam()}`,
    { form },
    "TikTok a refusé l'image"
  );
  const webUri = uploaded.image_info?.web_uri;
  if (!webUri) throw new Error("TikTok n'a pas renvoyé d'identifiant d'image");

  await postApi(
    `/image/create/?org_id=${orgParam()}`,
    {
      json: {
        web_uri: webUri,
        original_web_uri: webUri,
        name,
        show_error: false,
      },
    },
    "Enregistrement de l'image refusé"
  );
  return webUri;
}

function todayIso() {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function listMaterials(page) {
  return postApi(
    `/list/?org_id=${orgParam()}&call_platform=library`,
    {
      json: {
        m_type: 2,
        metrics: [],
        is_lifetime: 0,
        st: "2020-01-01",
        et: todayIso(),
        order_field: "create_time",
        order_type: 1,
        keyword_type: 6,
        page,
        page_size: PAGE_SIZE,
        keyword: "",
        country: [],
        image_mode: [],
        placement_id: [],
        cost_lower: "",
        cost_upper: "",
        permission_type: [],
      },
    },
    "Liste des images TikTok indisponible"
  );
}

// Extrait le web_uri depuis une URL signée : https://hote/<web_uri>~tplv-...?x-expires=...
function extractWebUri(imageUrl) {
  try {
    const match = /^\/([^~]+)~/.exec(new URL(imageUrl).pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function expiresAt(imageUrl) {
  try {
    const value = Number(new URL(imageUrl).searchParams.get("x-expires"));
    if (Number.isFinite(value) && value > 0) return value * 1000 - 60_000;
  } catch {
    // URL illisible : on garde une durée de secours
  }
  return Date.now() + 30 * 60_000;
}

async function fetchMissingUrls(missing) {
  for (let page = 1; page <= MAX_PAGES && missing.size > 0; page++) {
    const { material_infos: infos = [] } = await listMaterials(page);
    for (const info of infos) {
      const imageUrl = info?.base_info?.image_url;
      const uri = extractWebUri(imageUrl);
      if (!uri || !missing.has(uri)) continue;
      urlCache.set(uri, { url: imageUrl, expiresAt: expiresAt(imageUrl) });
      missing.delete(uri);
    }
    if (infos.length < PAGE_SIZE) break;
  }
}

// Liste toutes les images de la bibliothèque de matériaux.
export async function listLibrary() {
  const images = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { material_infos: infos = [] } = await listMaterials(page);
    for (const info of infos) {
      const base = info?.base_info;
      if (!base?.file_id) continue;
      images.push({
        fileId: String(base.file_id),
        name: base.material_name || "Sans nom",
        createdAt: base.create_time || null,
        imageUrl: base.image_url || null,
        width: base.resolution?.width || null,
        height: base.resolution?.height || null,
      });
    }
    if (infos.length < PAGE_SIZE) break;
  }
  return images;
}

// Supprime des images de la bibliothèque. L'API TikTok attend les file_id
// (champ base_info.file_id), pas les material_id.
export async function deleteImages(fileIds) {
  const results = [];
  for (const fileId of fileIds) {
    try {
      await postApi(
        `/delete/?org_id=${orgParam()}&call_platform=library`,
        { json: { ids: [fileId] } },
        "Suppression refusée par TikTok"
      );
      results.push({ fileId, ok: true });
    } catch (err) {
      results.push({ fileId, ok: false, error: err.message });
    }
  }
  return results;
}

// Renvoie une URL CDN signée et à jour pour chaque web_uri demandé.
// La bibliothèque TikTok peut mettre quelques secondes à référencer une image
// tout juste envoyée : on réessaie jusqu'à 3 fois.
export async function resolveImageUrls(webUris) {
  const unique = [...new Set(webUris)];

  for (let attempt = 1; attempt <= 3; attempt++) {
    const now = Date.now();
    const missing = new Set(
      unique.filter((uri) => {
        const cached = urlCache.get(uri);
        return !cached || cached.expiresAt <= now;
      })
    );
    if (missing.size === 0) break;

    await fetchMissingUrls(missing);
    if (missing.size === 0 || attempt === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const now = Date.now();
  const result = new Map();
  let missingCount = 0;
  for (const uri of webUris) {
    const cached = urlCache.get(uri);
    if (!cached || cached.expiresAt <= now) {
      missingCount++;
      continue;
    }
    result.set(uri, cached.url);
  }
  if (missingCount > 0) {
    throw new Error(
      `URLs TikTok introuvables pour ${missingCount} segment(s). Vérifiez que le cookie est valide.`
    );
  }
  return result;
}
