// Stockage des segments HLS chiffrés sur un dépôt dataset Hugging Face privé.
//
// - Un fichier par segment chiffré AES-128 (jamais une vidéo entière), nom et
//   dossier neutres : d/<16 hex>/<32 hex>.bin. Aucun titre, nom de film ni
//   extension .ts/.mp4 n'apparaît dans le dépôt.
// - Le jeton HF_TOKEN reste côté serveur (ou worker) : jamais dans le
//   navigateur, jamais dans une URL. La lecture passe par une route tk-cdn qui
//   télécharge le petit segment avec le jeton et le renvoie au lecteur, en
//   flux et sans écriture disque.
// - Envoi : protocole git-lfs standard (lot LFS -> PUT -> vérification ->
//   commit NDJSON). Le jeton n'est jamais journalisé.
import crypto from "node:crypto";
import { config } from "./config.js";

export const HF_ENDPOINT = "https://huggingface.co";
export const HF_DEFAULT_REPO = "snapttkk/tk-cdn";
// Chemin neutre d'un segment : d/<16 hex>/<32 hex>.bin
export const HF_PATH_RE = /^d\/[0-9a-f]{16}\/[0-9a-f]{32}\.bin$/;
const HF_TIMEOUT_MS = 60_000;
const HF_DOWNLOAD_TIMEOUT_MS = 60_000;
const HF_RETRY_DELAYS_MS = [1500, 5000, 15000];
// Les PUT vers les URL présignées partent par petits groupes parallèles.
const HF_PUT_CONCURRENCY = 4;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HF_GENERIC_MESSAGE =
  "Le service de stockage est indisponible pour le moment. Réessaie plus tard.";

function hfError(message, extra = {}) {
  // Le détail technique reste dans err.message (journaux serveur/worker) ;
  // le texte montré à un visiteur ne nomme jamais le service.
  const err = new Error(message);
  err.userMessage = /hugging\s*face|\bhf\b|hf_|lfs/i.test(String(message || ""))
    ? HF_GENERIC_MESSAGE
    : message;
  Object.assign(err, extra);
  return err;
}

export function hfRepo() {
  const repo = String(config.hf?.repo || HF_DEFAULT_REPO).trim();
  return REPO_RE.test(repo) ? repo : "";
}

export function isHfEnabled() {
  return Boolean(String(config.hf?.token || "").trim() && hfRepo());
}

export function isHfPath(value) {
  return typeof value === "string" && HF_PATH_RE.test(value);
}

export function isHfSegment(segment) {
  return Boolean(segment && segment.storage === "hf" && isHfPath(segment.hfPath));
}

export function isHfJob(job) {
  return Array.isArray(job?.segments) && job.segments.some((segment) => isHfSegment(segment));
}

// Chemin aléatoire et neutre d'un nouveau segment : aucun lien avec le contenu,
// son titre ou son identifiant.
export function newHfSegmentPath() {
  return `d/${crypto.randomBytes(8).toString("hex")}/${crypto.randomBytes(16).toString("hex")}.bin`;
}

function hfToken() {
  return String(config.hf?.token || "").trim();
}

function requireHfConfig() {
  const token = hfToken();
  const repo = hfRepo();
  if (!token || !repo) {
    throw hfError(
      "Stockage Hugging Face non configuré : renseigne HF_TOKEN (et HF_REPO si le dépôt n'est pas snapttkk/tk-cdn) puis redémarre le serveur ou le worker.",
      { hfConfig: true }
    );
  }
  return { token, repo };
}

function repoPathEncoded(repo) {
  return repo
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function pathEncoded(hfPath) {
  return hfPath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function authHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

function authError(status, detail = "") {
  const suffix = detail ? ` (${detail})` : "";
  return hfError(
    `Hugging Face a refusé le jeton (HTTP ${status})${suffix}. Vérifie HF_TOKEN (droit write sur le dépôt privé) et HF_REPO, puis redémarre.`,
    { hfAuth: true, httpStatus: status, temporary: false }
  );
}

function repoError(status) {
  return hfError(
    `Dépôt Hugging Face introuvable ou inaccessible (HTTP ${status}). Vérifie HF_REPO et que le jeton HF_TOKEN a bien le droit write sur le dépôt privé.`,
    { hfRepo: true, httpStatus: status, temporary: false }
  );
}

function upstreamError(action, status, detail) {
  const clean = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 180);
  const temporary = status === 429 || status >= 500;
  return hfError(
    `Hugging Face ${action} : HTTP ${status}${clean ? ` — ${clean}` : ""}.`,
    { temporary, kind: temporary ? "temporary" : "api", httpStatus: status }
  );
}

async function readText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function withHfRetry(run, { onRetry, label = "Envoi du segment Hugging Face" } = {}) {
  const maxAttempts = HF_RETRY_DELAYS_MS.length + 1;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await run();
    } catch (err) {
      lastError = err;
      const temporary = Boolean(err?.temporary) && !err?.hfAuth && !err?.hfConfig;
      if (!temporary || attempt >= maxAttempts) break;
      const delayMs = HF_RETRY_DELAYS_MS[attempt - 1];
      if (typeof onRetry === "function") {
        try {
          await onRetry({ attempt, maxAttempts, delayMs, label, error: err });
        } catch {
          // un échec de notification ne doit pas masquer l'erreur d'envoi
        }
      }
      await sleep(delayMs);
    }
  }
  throw lastError;
}

async function lfsBatch(cfg, objects) {
  const url = `${HF_ENDPOINT}/datasets/${repoPathEncoded(cfg.repo)}.git/info/lfs/objects/batch`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: authHeaders(cfg.token, {
        Accept: "application/vnd.git-lfs+json",
        "Content-Type": "application/vnd.git-lfs+json",
      }),
      body: JSON.stringify({
        operation: "upload",
        transfers: ["basic"],
        hash_algo: "sha256",
        ref: { name: "main" },
        objects,
      }),
      redirect: "follow",
      signal: AbortSignal.timeout(HF_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw hfError(
      timedOut
        ? "Envoi du segment Hugging Face (LFS) : Hugging Face n'a pas répondu à temps (timeout)."
        : `Envoi du segment Hugging Face (LFS) : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  if (response.status === 401 || response.status === 403) throw authError(response.status);
  if (!response.ok) {
    const detail = await readText(response);
    if (response.status === 404) throw repoError(response.status);
    throw upstreamError("a refusé la demande d'envoi (LFS)", response.status, detail);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw hfError("Hugging Face a renvoyé une réponse LFS illisible.", {
      temporary: true,
      kind: "response",
    });
  }
  const returned = Array.isArray(data?.objects) ? data.objects : [];
  return objects.map(({ oid }) => {
    const object = returned.find((entry) => entry?.oid === oid);
    if (!object) {
      throw hfError("Hugging Face n'a pas renvoyé d'instruction d'envoi LFS.", {
        temporary: true,
        kind: "response",
      });
    }
    if (object.error) {
      throw hfError(
        `Hugging Face a refusé le fichier (LFS, code ${object.error.code ?? "?"}) : ${String(object.error.message || "").slice(0, 180)}`,
        { temporary: false, kind: "api" }
      );
    }
    return object;
  });
}

async function lfsPutParts(buffer, upload) {
  const header = upload?.header && typeof upload.header === "object" ? upload.header : {};
  const href = upload?.href;
  if (typeof href !== "string" || !href) {
    throw hfError("Hugging Face n'a pas renvoyé d'URL d'envoi LFS.", {
      temporary: true,
      kind: "response",
    });
  }
  const chunkSize = Number(header.chunk_size);
  if (Number.isFinite(chunkSize) && chunkSize > 0) {
    const partKeys = Object.keys(header)
      .filter((key) => /^[0-9]+$/.test(key))
      .sort((a, b) => Number(a) - Number(b));
    if (partKeys.length === 0) {
      throw hfError("Réponse LFS multipart invalide (aucune partie).", {
        temporary: true,
        kind: "response",
      });
    }
    const parts = [];
    for (let index = 0; index < partKeys.length; index++) {
      const start = index * chunkSize;
      const chunk = buffer.subarray(start, Math.min(buffer.length, start + chunkSize));
      const partUrl = header[partKeys[index]];
      let partResponse;
      try {
        partResponse = await fetch(partUrl, {
          method: "PUT",
          body: chunk,
          signal: AbortSignal.timeout(HF_TIMEOUT_MS),
        });
      } catch (err) {
        throw hfError(
          `Envoi du segment Hugging Face (LFS) : erreur réseau (${err?.message || "connexion impossible"}).`,
          { temporary: true, kind: "network" }
        );
      }
      if (!partResponse.ok) {
        throw upstreamError("a refusé une partie du segment (LFS)", partResponse.status, "");
      }
      parts.push({ partNumber: index + 1, etag: partResponse.headers.get("etag") || "" });
    }
    return { completionUrl: href, parts };
  }
  // Envoi simple : l'URL est présignée, aucun jeton n'est envoyé au stockage.
  let response;
  try {
    response = await fetch(href, {
      method: "PUT",
      headers: header,
      body: buffer,
      signal: AbortSignal.timeout(HF_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw hfError(
      timedOut
        ? "Envoi du segment Hugging Face (LFS) : stockage injoignable (timeout)."
        : `Envoi du segment Hugging Face (LFS) : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  if (!response.ok) {
    throw upstreamError("a refusé le fichier envoyé (LFS)", response.status, await readText(response));
  }
  return { done: true };
}

async function lfsCommit(cfg, files) {
  const url = `${HF_ENDPOINT}/api/datasets/${repoPathEncoded(cfg.repo)}/commit/main`;
  const payload = [
    {
      key: "header",
      value: {
        summary: files.length > 1 ? "Add encrypted segments" : "Add encrypted segment",
        description: "",
      },
    },
    ...files.map(({ hfPath, oid, size }) => ({
      key: "lfsFile",
      value: { path: hfPath, algo: "sha256", oid, size },
    })),
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: authHeaders(cfg.token, {
        "Content-Type": "application/x-ndjson",
        Accept: "application/json",
      }),
      body: payload,
      signal: AbortSignal.timeout(HF_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw hfError(
      timedOut
        ? "Enregistrement du segment Hugging Face : Hugging Face n'a pas répondu à temps (timeout)."
        : `Enregistrement du segment Hugging Face : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  if (response.ok) return;
  const detail = await readText(response);
  if (response.status === 401 || response.status === 403) throw authError(response.status);
  if (response.status === 404) throw repoError(response.status);
  throw upstreamError("a refusé l'enregistrement du segment (commit)", response.status, detail);
}

async function deleteHfEntries(cfg, hfPaths) {
  const url = `${HF_ENDPOINT}/api/datasets/${repoPathEncoded(cfg.repo)}/commit/main`;
  const payload = [
    {
      key: "header",
      value: {
        summary: hfPaths.length > 1 ? "Delete encrypted segments" : "Delete encrypted segment",
        description: "",
      },
    },
    ...hfPaths.map((hfPath) => ({ key: "deleted", value: hfPath })),
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: authHeaders(cfg.token, {
        "Content-Type": "application/x-ndjson",
        Accept: "application/json",
      }),
      body: payload,
      signal: AbortSignal.timeout(HF_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw hfError(
      timedOut
        ? "Suppression du segment Hugging Face : Hugging Face n'a pas répondu à temps (timeout)."
        : `Suppression du segment Hugging Face : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  if (response.ok) return;
  const detail = await readText(response);
  if (response.status === 401 || response.status === 403) throw authError(response.status);
  if (response.status === 404) throw repoError(response.status);
  throw upstreamError("a refusé la suppression du segment (commit)", response.status, detail);
}

// Supprime plusieurs segments déjà envoyés sur Hugging Face en un seul commit
// NDJSON (lignes `deleted`), atomique côté dépôt.
export async function deleteHfSegments(hfPaths, { onRetry } = {}) {
  const cfg = requireHfConfig();
  if (!Array.isArray(hfPaths) || hfPaths.length === 0) return { deleted: 0 };
  const unique = [];
  for (const hfPath of hfPaths) {
    if (!isHfPath(hfPath)) {
      throw hfError("Chemin de segment Hugging Face invalide.");
    }
    if (!unique.includes(hfPath)) unique.push(hfPath);
  }
  await withHfRetry(
    () => deleteHfEntries(cfg, unique),
    { onRetry, label: "Suppression du segment Hugging Face" }
  );
  return { deleted: unique.length };
}

async function uploadLfsObject(cfg, buffer, oid, object) {
  const upload = object?.actions?.upload;
  if (!upload) return;
  const result = await lfsPutParts(buffer, upload);
  if (result?.completionUrl) {
    let completion;
    try {
      completion = await fetch(result.completionUrl, {
        method: "POST",
        headers: authHeaders(cfg.token, { "Content-Type": "application/json" }),
        body: JSON.stringify({ oid, parts: result.parts }),
        signal: AbortSignal.timeout(HF_TIMEOUT_MS),
      });
    } catch (err) {
      throw hfError(
        `Envoi du segment Hugging Face (LFS) : finalisation interrompue (${err?.message || "erreur réseau"}).`,
        { temporary: true, kind: "network" }
      );
    }
    if (!completion.ok) {
      throw upstreamError(
        "a refusé la finalisation du segment (LFS multipart)",
        completion.status,
        await readText(completion)
      );
    }
  }
  const verify = object?.actions?.verify;
  if (verify?.href) {
    const verifyRes = await fetch(verify.href, {
      method: "POST",
      headers: authHeaders(cfg.token, {
        "Content-Type": "application/json",
        ...(verify.header && typeof verify.header === "object" ? verify.header : {}),
      }),
      body: JSON.stringify({ oid, size: buffer.length }),
      signal: AbortSignal.timeout(HF_TIMEOUT_MS),
    }).catch(() => null);
    if (!verifyRes || !verifyRes.ok) {
      throw upstreamError(
        "a refusé la vérification du segment (LFS)",
        verifyRes?.status || 502,
        ""
      );
    }
  }
}

// Envoie plusieurs segments : un seul lot LFS (plusieurs objets), les PUT en
// parallèle (limite HF_PUT_CONCURRENCY), puis un seul commit NDJSON avec une
// ligne lfsFile par segment (le commit reste atomique). Retourne un résultat
// par segment dans l'ordre fourni.
async function uploadHfEntries(entries, cfg) {
  const prepared = entries.map(({ buffer, hfPath }) => ({
    buffer,
    hfPath,
    oid: crypto.createHash("sha256").update(buffer).digest("hex"),
  }));
  const objects = await lfsBatch(
    cfg,
    prepared.map(({ oid, buffer }) => ({ oid, size: buffer.length }))
  );
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(HF_PUT_CONCURRENCY, prepared.length) },
    async () => {
      for (;;) {
        const index = cursor++;
        if (index >= prepared.length) return;
        const entry = prepared[index];
        await uploadLfsObject(cfg, entry.buffer, entry.oid, objects[index]);
      }
    }
  );
  await Promise.all(workers);
  await lfsCommit(
    cfg,
    prepared.map(({ hfPath, oid, buffer }) => ({ hfPath, oid, size: buffer.length }))
  );
  return prepared.map(({ hfPath, buffer }) => ({
    path: hfPath,
    bytes: buffer.length,
    mode: "lfs",
  }));
}

// Envoie plusieurs segments HLS chiffrés (buffers TS déjà chiffrés AES-128) en
// un seul lot LFS et un seul commit. Ne stocke jamais la vidéo entière.
export async function uploadHfSegments(items, { onRetry } = {}) {
  const cfg = requireHfConfig();
  if (!Array.isArray(items) || items.length === 0) {
    throw hfError("Aucun segment à envoyer sur Hugging Face.");
  }
  const seen = new Set();
  for (const item of items) {
    if (!Buffer.isBuffer(item?.buffer) || item.buffer.length === 0) {
      throw hfError("Segment vide : impossible de l'envoyer sur Hugging Face.");
    }
    if (!isHfPath(item?.hfPath)) {
      throw hfError("Chemin de segment Hugging Face invalide.");
    }
    if (seen.has(item.hfPath)) {
      throw hfError("Chemin de segment Hugging Face en double.");
    }
    seen.add(item.hfPath);
  }
  return withHfRetry(
    () => uploadHfEntries(items, cfg),
    { onRetry, label: "Envoi du segment Hugging Face" }
  );
}

// Envoie un segment HLS chiffré (buffer TS déjà chiffré AES-128) sur Hugging
// Face sous le chemin neutre fourni. Ne stocke jamais la vidéo entière.
export async function uploadHfSegment(buffer, hfPath, { onRetry } = {}) {
  const results = await uploadHfSegments([{ buffer, hfPath }], { onRetry });
  return results[0];
}

// Télécharge un segment depuis Hugging Face avec le jeton côté serveur.
// Retourne la réponse fetch (200, 206 ou 416) pour la relayer en flux au
// lecteur, sans jamais écrire le segment sur le disque. `range` est transmis
// tel quel (les réponses partielles Hugging Face sont relayées).
export async function fetchHfSegment(hfPath, { range = null, timeoutMs = HF_DOWNLOAD_TIMEOUT_MS } = {}) {
  const cfg = requireHfConfig();
  if (!isHfPath(hfPath)) {
    throw hfError("Chemin de segment Hugging Face invalide.");
  }
  const url = `${HF_ENDPOINT}/datasets/${repoPathEncoded(cfg.repo)}/resolve/main/${pathEncoded(hfPath)}`;
  const headers = authHeaders(cfg.token, { Accept: "*/*" });
  if (typeof range === "string" && /^bytes=\d*-\d*$/.test(range.trim())) {
    headers.Range = range.trim();
  }
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw hfError(
      timedOut
        ? "Lecture du segment Hugging Face : Hugging Face n'a pas répondu à temps (timeout)."
        : `Lecture du segment Hugging Face : erreur réseau (${err?.message || "connexion impossible"}).`,
      { temporary: true, kind: timedOut ? "timeout" : "network" }
    );
  }
  if (response.status === 401 || response.status === 403) throw authError(response.status);
  if (response.status === 404) {
    throw hfError("Segment introuvable sur Hugging Face.", {
      hfMissing: true,
      httpStatus: 404,
      temporary: false,
    });
  }
  if (response.ok || response.status === 206 || response.status === 416) return response;
  throw upstreamError("n'a pas pu fournir le segment", response.status, await readText(response));
}
