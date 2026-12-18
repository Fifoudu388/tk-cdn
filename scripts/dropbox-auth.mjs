#!/usr/bin/env node
// Obtient un jeton de rafraîchissement Dropbox (refresh token) en local.
// Ouvre une petite page d'autorisation Dropbox (OAuth2 + PKCE, offline), puis
// échange le code reçu contre un refresh token réutilisable par le serveur.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch {
  // pas de fichier .env : les variables d'environnement suffisent
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || "").trim() : "";
}

const appKey = (argValue("--app-key") || process.env.DROPBOX_APP_KEY || "").trim();
const appSecret = (argValue("--app-secret") || process.env.DROPBOX_APP_SECRET || "").trim();
const port = Number(process.env.DROPBOX_AUTH_PORT || argValue("--port") || 53682) || 53682;
const redirectUri = `http://localhost:${port}/callback`;
const AUTH_URL = "https://www.dropbox.com/oauth2/authorize";
const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";

if (!appKey || !appSecret) {
  console.error("DROPBOX_APP_KEY et DROPBOX_APP_SECRET sont obligatoires.");
  console.error("Renseigne-les dans .env, ou lance :");
  console.error("  npm run dropbox:auth -- --app-key <ta-cle> --app-secret <ton-secret>");
  process.exit(1);
}

const codeVerifier = crypto.randomBytes(48).toString("base64url");
const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
const state = crypto.randomBytes(16).toString("base64url");
const authUrl = new URL(AUTH_URL);
authUrl.searchParams.set("client_id", appKey);
authUrl.searchParams.set("response_type", "code");
authUrl.searchParams.set("token_access_type", "offline");
authUrl.searchParams.set("redirect_uri", redirectUri);
authUrl.searchParams.set("code_challenge", codeChallenge);
authUrl.searchParams.set("code_challenge_method", "S256");
authUrl.searchParams.set("state", state);

let finished = false;
let server = null;
let timer = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

function finish(code) {
  if (finished) return;
  finished = true;
  if (timer) clearTimeout(timer);
  setTimeout(() => {
    try {
      server?.close();
    } catch {}
    process.exit(code);
  }, 150);
}

async function handleCallback(req, res) {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname !== "/callback") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Page introuvable.");
    return;
  }

  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");

  if (error) {
    const message = `Autorisation refusée : ${error}${errorDescription ? ` (${errorDescription})` : ""}`;
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<p>${escapeHtml(message)}</p>`);
    console.error(`\n${message}`);
    finish(1);
    return;
  }
  if (!code || returnedState !== state) {
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<p>Réponse d'autorisation invalide (code ou état absent). Relance la commande.</p>");
    console.error("\nRéponse d'autorisation invalide (code ou état absent). Relance la commande.");
    finish(1);
    return;
  }

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(
    "<!doctype html><html lang=\"fr\"><meta charset=\"utf-8\"><title>Dropbox autorisé</title>" +
      "<body style=\"font-family:sans-serif;padding:2rem;background:#111;color:#eee\">" +
      "<h1>Autorisation reçue</h1><p>Tu peux fermer cet onglet et revenir au terminal.</p></body></html>"
  );

  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: appKey,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reason = data?.error_description || data?.error || `HTTP ${response.status}`;
      console.error(`\nÉchec de l'échange du code : ${reason}`);
      finish(1);
      return;
    }
    if (!data.refresh_token) {
      console.error(
        "\nDropbox n'a pas renvoyé de refresh token. Vérifie que l'application est en « Scoped access » et relance la commande."
      );
      finish(1);
      return;
    }

    console.log("\nJeton de rafraîchissement Dropbox obtenu.\n");
    console.log("Ajoute ces variables dans ton fichier .env local :\n");
    console.log(`DROPBOX_APP_KEY=${appKey}`);
    console.log(`DROPBOX_APP_SECRET=${appSecret}`);
    console.log(`DROPBOX_REFRESH_TOKEN=${data.refresh_token}`);
    console.log(
      "\nPuis redémarre le serveur (npm start). Sur Railway, ajoute ces trois variables dans l'onglet Variables du service, puis redéploie."
    );
    console.log("Ces valeurs sont secrètes : ne les partage pas et ne les commite pas.\n");
    finish(0);
  } catch (err) {
    const reason = err?.cause?.code || err?.message || "connexion impossible";
    console.error(`\nImpossible de joindre Dropbox pour échanger le code (erreur réseau : ${reason}). Réessaie.`);
    finish(1);
  }
}

server = http.createServer((req, res) => {
  handleCallback(req, res).catch((err) => {
    console.error("Erreur inattendue :", err?.message || err);
    try {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Erreur interne.");
    } catch {}
    finish(1);
  });
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(
      `Le port ${port} est déjà utilisé. Relance avec un autre port et ajoute l'adresse correspondante dans les Redirect URIs Dropbox :`
    );
    console.error(`  DROPBOX_AUTH_PORT=53683 npm run dropbox:auth`);
    console.error(`  http://localhost:53683/callback`);
  } else {
    console.error("Impossible de démarrer le serveur local :", err?.message || err);
  }
  finish(1);
});

server.listen(port, "127.0.0.1", () => {
  console.log("\nAutorisation Dropbox : ouvre cette adresse dans ton navigateur.\n");
  console.log(authUrl.toString());
  console.log(
    `\nSi Dropbox affiche une erreur de redirection, ajoute exactement cette adresse dans l'App Console → Settings → OAuth 2 Redirect URIs : ${redirectUri}\n`
  );
  console.log("En attente de l'autorisation (5 minutes maximum)…");
  timer = setTimeout(() => {
    console.error("\nDélai dépassé (5 minutes). Relance npm run dropbox:auth.");
    finish(1);
  }, 5 * 60_000);
});
