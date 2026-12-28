const video = document.getElementById("video");
const overlay = document.getElementById("overlay");
const overlayText = document.getElementById("overlayText");
const waitDetails = document.getElementById("waitDetails");
const waitStage = document.getElementById("waitStage");
const waitProgress = document.getElementById("waitProgress");
const waitProgressFill = document.getElementById("waitProgressFill");
const waitPercent = document.getElementById("waitPercent");
const waitEta = document.getElementById("waitEta");

const WAIT_TITLE = "Traitement de votre média en cours, merci de patienter";
const WAIT_POLL_MS = 1500;
const WAIT_QUEUED_POLL_MS = 3000;

function showOverlay(message, isError = false) {
  overlayText.textContent = message;
  overlay.classList.toggle("is-error", isError);
  overlay.hidden = false;
}

function hideOverlay() {
  overlay.hidden = true;
}

function fail(message) {
  console.error(message);
  if (waitDetails) waitDetails.hidden = true;
  document.body?.classList?.remove?.("is-waiting");
  showOverlay(message, true);
}

// Extrait un message lisible d'un corps d'erreur du serveur : JSON { error }
// (statut 422), texte court du serveur, ou rien si le proxy a remplacé le
// corps par « error code: 502 ».
function readableManifestError(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  if (raw.startsWith("{")) {
    try {
      const data = JSON.parse(raw);
      const message =
        typeof data?.error === "string"
          ? data.error
          : typeof data?.message === "string"
            ? data.message
            : "";
      if (message.trim()) return message.trim().slice(0, 500);
    } catch {
      // Corps JSON illisible : on continue avec le texte brut.
    }
  }
  return raw.length < 400 && !/^error code:\s*\d+\s*$/i.test(raw) ? raw : "";
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return `${m} min ${String(s).padStart(2, "0")} s`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, "0")} min`;
}

function statusUrlFor(statusPath) {
  const token = new URLSearchParams(window.location.search).get("t") || "";
  return `${statusPath}?t=${encodeURIComponent(token)}`;
}

function updateWaitView(data) {
  const percent = Number.isFinite(Number(data?.percent))
    ? Math.max(0, Math.min(100, Math.round(Number(data.percent))))
    : 0;
  if (waitDetails) waitDetails.hidden = false;
  if (waitStage) waitStage.textContent = data?.stageLabel || "Préparation";
  if (waitProgressFill) waitProgressFill.style.width = `${percent}%`;
  if (waitProgress) waitProgress.setAttribute("aria-valuenow", String(percent));
  if (waitPercent) waitPercent.textContent = `${percent} %`;
  if (waitEta) {
    const eta = formatEta(Number(data?.etaSeconds));
    waitEta.textContent =
      data?.status === "ready"
        ? "Terminé"
        : eta
          ? `Temps estimé restant : ~${eta}`
          : "Temps estimé : en cours d'estimation";
  }
}

// Affiche l'écran d'attente du player public et interroge l'API de statut
// publique à cadence légère. Dès que le média est prêt, la page est rechargée
// pour recevoir son jeton de lecture éphémère et basculer sur le lecteur.
async function watchProcessing(publicPlay) {
  document.body?.classList?.add?.("is-waiting");
  if (video) video.hidden = true;
  overlay.hidden = false;
  overlay.classList.remove("is-error");
  overlayText.textContent = WAIT_TITLE;

  const queued = publicPlay.state === "queued";
  updateWaitView({
    status: queued ? "queued" : "processing",
    stageLabel: queued ? "En file d'attente" : "Préparation",
    percent: 0,
    etaSeconds: null,
  });

  const statusUrl = statusUrlFor(publicPlay.statusPath);
  let stopped = false;
  let failures = 0;
  let timer = null;

  const schedule = (ms) => {
    if (stopped) return;
    timer = setTimeout(async () => {
      if (document.hidden) {
        schedule(Math.max(ms, 1000));
        return;
      }
      await poll();
    }, ms);
  };

  const poll = async () => {
    if (stopped) return;
    let response;
    try {
      response = await fetch(statusUrl, { cache: "no-store" });
    } catch {
      failures += 1;
      if (waitStage) waitStage.textContent = "Connexion instable, nouvelle tentative…";
      schedule(Math.min(10000, WAIT_POLL_MS * (failures + 1)));
      return;
    }
    if ([401, 403, 404, 410].includes(response.status)) {
      stopped = true;
      const payload = await response.json().catch(() => null);
      fail(payload?.error || "Lien de suivi invalide ou expiré.");
      return;
    }
    if (!response.ok) {
      failures += 1;
      schedule(Math.min(10000, WAIT_POLL_MS * (failures + 1)));
      return;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      failures += 1;
      schedule(WAIT_POLL_MS * 2);
      return;
    }
    failures = 0;
    if (data?.status === "ready") {
      stopped = true;
      updateWaitView({ ...data, status: "ready", percent: 100, stageLabel: "Prêt" });
      overlayText.textContent = "Vidéo prête, ouverture du lecteur…";
      setTimeout(() => {
        window.location.reload();
      }, 350);
      return;
    }
    if (data?.status === "error") {
      stopped = true;
      fail(data.message || "Le traitement de ce média a échoué.");
      return;
    }
    updateWaitView(data);
    schedule(data?.status === "queued" ? WAIT_QUEUED_POLL_MS : WAIT_POLL_MS);
  };

  await poll();
}

async function ensureServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Ce navigateur ne supporte pas les service workers.");
  }

  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;

  if (navigator.serviceWorker.controller) return;

  await new Promise((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
    setTimeout(resolve, 4000);
  });

  if (!navigator.serviceWorker.controller) {
    throw new Error("Le service worker n'a pas pris le contrôle de la page. Rechargez la page.");
  }
}

async function main() {
  const params = new URLSearchParams(window.location.search);
  // Mode public : le serveur injecte soit un jeton de lecture éphémère lié à
  // l'IP du visiteur (média prêt), soit l'état d'attente (média en cours de
  // traitement). Le jeton stable du lien de partage n'est jamais utilisé pour
  // lire la playlist ; il sert uniquement à consulter le statut public.
  const publicPlay =
    window.TK_PUBLIC_PLAY && typeof window.TK_PUBLIC_PLAY === "object"
      ? window.TK_PUBLIC_PLAY
      : null;
  const isPublic = Boolean(publicPlay?.job);
  if (isPublic && publicPlay.state === "error") {
    document.body?.classList?.add?.("is-waiting");
    if (video) video.hidden = true;
    if (waitDetails) waitDetails.hidden = true;
    return showOverlay(
      typeof publicPlay.errorMessage === "string" && publicPlay.errorMessage
        ? publicPlay.errorMessage
        : "Le traitement de ce média a échoué.",
      true
    );
  }
  if (isPublic && (publicPlay.state === "processing" || publicPlay.state === "queued")) {
    return watchProcessing(publicPlay);
  }
  const hasPlayToken = Boolean(publicPlay?.token);
  const job = isPublic ? String(publicPlay.job) : params.get("job");
  if (!job) return fail("Identifiant de vidéo manquant.");

  if (isPublic) {
    const backLink = document.querySelector(".back-link");
    if (backLink) {
      // Lecture depuis un dossier partagé : retour vers la page du dossier.
      // Sinon lien de partage d'un média : pas de retour vers l'espace privé.
      const backUrl =
        typeof publicPlay.backUrl === "string" &&
        publicPlay.backUrl.startsWith("/") &&
        !publicPlay.backUrl.startsWith("//") &&
        !publicPlay.backUrl.includes("\\")
          ? publicPlay.backUrl
          : null;
      if (backUrl) {
        backLink.href = backUrl;
        const label = backLink.querySelector("span");
        if (label) label.textContent = "Retour au dossier";
        backLink.hidden = false;
      } else {
        backLink.hidden = true;
      }
    }
  }
  if (isPublic && !hasPlayToken) {
    return fail("Jeton de lecture manquant : recharge la page du player.");
  }
  const basePath = isPublic
    ? `/api/public/player/${encodeURIComponent(job)}`
    : `/hls/${encodeURIComponent(job)}`;
  const query = isPublic ? `?t=${encodeURIComponent(publicPlay.token)}` : "";
  const manifestUrl = `${basePath}/master.m3u8${query}`;

  // Le service worker (décodage des PNG TikTok en segments .ts) et le contrôle
  // de la playlist sont indépendants : les deux partent en même temps pour
  // économiser un aller-retour réseau avant le démarrage de hls.js.
  const swReady = ensureServiceWorker().then(
    () => null,
    (err) => err
  );
  // Le serveur peut répondre 422 URLS_PENDING (couverture TikTok incomplète :
  // pages lues, segments restants, pause éventuelle) ou 503/502 pendant qu'il
  // prépare les URLs : on affiche la progression et on réessaie avec un délai
  // court au lieu d'afficher une erreur sèche ou de laisser hls.js expirer.
  const MANIFEST_RETRY_DELAYS_MS = [1000, 1500, 2000, 2500, 3000, 3000, 3000, 3000, 3000, 3000];
  const PENDING_RETRY_DELAY_MS = 2500;
  const PENDING_MAX_RETRIES = 120;
  const manifestCheck = (async () => {
    let last = { ok: false, network: true };
    let pendingRetries = 0;
    for (let attempt = 0; ; attempt++) {
      let pending = false;
      try {
        const response = await fetch(manifestUrl, { cache: "no-store" });
        if (response.ok) return { ok: true };
        const text = await response.text().catch(() => "");
        last = { ok: false, status: response.status, text };
        if (response.status === 422) {
          let payload = null;
          try {
            payload = JSON.parse(text);
          } catch {
            payload = null;
          }
          if (payload?.code === "URLS_PENDING") {
            pending = true;
            pendingRetries += 1;
            overlayText.textContent =
              (typeof payload.error === "string" && payload.error.trim()) ||
              "Préparation de la vidéo en cours…";
          }
        }
        if (!pending && ![502, 503, 504].includes(response.status)) return last;
        if (pending && pendingRetries > PENDING_MAX_RETRIES) return last;
      } catch {
        last = { ok: false, network: true };
      }
      let delay;
      if (pending) {
        delay = PENDING_RETRY_DELAY_MS;
      } else {
        delay = MANIFEST_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) break;
        if (attempt === 0) overlayText.textContent = "Préparation de la vidéo…";
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return last;
  })();

  const swError = await swReady;
  if (swError) {
    return fail(
      isPublic
        ? "Ce navigateur ne peut pas lire les segments directement depuis le CDN TikTok : service worker indisponible."
        : swError.message
    );
  }

  if (!window.Hls || !Hls.isSupported()) {
    return fail("hls.js n'est pas disponible ou n'est pas supporté par ce navigateur.");
  }

  // Vérifie la playlist avant hls.js pour afficher une erreur claire (lien
  // public invalide, contenu en corbeille/supprimé, session expirée).
  const check = await manifestCheck;
  if (check.network) {
    return fail("Serveur injoignable. Vérifie la connexion puis recharge la page.");
  }
  if (!check.ok) {
    const text = check.text;
    // Cloudflare et certains proxys remplacent le corps des réponses 5xx par
    // « error code: 502 » : ce n'est pas un message lisible, on préfère le
    // message clair ci-dessous au lieu d'afficher ce corps brut. Les erreurs
    // de playlist du serveur (422 JSON { error }) restent lisibles en entier.
    const readable = readableManifestError(text);
    if (check.status === 401) {
      return fail(
        isPublic
          ? "Jeton de lecture manquant : recharge la page du player."
          : "Connexion requise, ou lien public incomplet (jeton de partage manquant). Retourne à l'accueil pour te connecter."
      );
    }
    if (check.status === 403) {
      return fail(
        readable ||
          "Jeton de lecture refusé (autre appareil, autre connexion ou jeton invalide). Recharge le player."
      );
    }
    if (check.status === 410) {
      return fail(
        readable ||
          "Jeton de lecture expiré (4 heures). Recharge le player pour en obtenir un nouveau."
      );
    }
    if (check.status === 404) {
      return fail(
        isPublic
          ? "Vidéo introuvable ou retirée (supprimée ou dans la corbeille)."
          : "Vidéo introuvable : ce contenu a peut-être été supprimé."
      );
    }
    if (check.status === 503) {
      // Les tentatives automatiques sont terminées : la vidéo n'est pas prête
      // côté serveur (préparation ou recherche des segments en cours).
      return fail(
        "La vidéo n'est pas encore prête sur le serveur (HTTP 503). Réessaie dans quelques instants."
      );
    }
    if (check.status === 422) {
      return fail(
        readable ||
          "Le serveur n'a pas pu préparer la vidéo (statut 422). Réessaie dans quelques instants."
      );
    }
    if (check.status === 502 || check.status === 504) {
      return fail(
        readable ||
          `Le serveur n'a pas pu préparer la vidéo (HTTP ${check.status}). Réessaie dans quelques instants.`
      );
    }
    return fail(
      readable || `Impossible de charger la vidéo (HTTP ${check.status}).`
    );
  }

  const hls = new Hls();
  hls.on(Hls.Events.ERROR, (event, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      const httpCode = data.response?.code;
      fail(
        isPublic
          ? `Erreur réseau pendant la lecture (CDN TikTok${httpCode ? `, HTTP ${httpCode}` : ""}) : vérifie la connexion puis recharge la page.`
          : "Erreur réseau pendant la lecture : vérifie la connexion, ou que la session TikTok est encore valide."
      );
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      fail("Lecture impossible : le navigateur ne peut pas décoder cette vidéo.");
    } else {
      fail(`Erreur de lecture (${data.type}${data.details ? ` : ${data.details}` : ""}).`);
    }
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => hideOverlay());

  hls.loadSource(manifestUrl);
  hls.attachMedia(video);
}

main();
