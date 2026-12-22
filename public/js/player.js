const video = document.getElementById("video");
const overlay = document.getElementById("overlay");
const overlayText = document.getElementById("overlayText");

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
  showOverlay(message, true);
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
  // Mode public : le serveur injecte un jeton de lecture éphémère lié à l'IP
  // du visiteur à chaque ouverture de la page (le jeton stable du lien de
  // partage n'est jamais utilisé pour lire la playlist). La playlist et la
  // clé passent par tk-cdn ; les segments sont lus directement sur le CDN
  // TikTok et décodés par le service worker.
  const publicPlay =
    window.TK_PUBLIC_PLAY && typeof window.TK_PUBLIC_PLAY === "object"
      ? window.TK_PUBLIC_PLAY
      : null;
  const isPublic = Boolean(publicPlay?.job && publicPlay?.token);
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
  // Le serveur peut répondre 503 pendant qu'il prépare les URLs des segments
  // (scan TikTok en arrière-plan) : on réessaie avec un délai court au lieu
  // d'afficher une erreur ou de laisser hls.js dépasser son timeout de 8 s.
  const MANIFEST_RETRY_DELAYS_MS = [1000, 1500, 2000, 2500, 3000, 3000, 3000, 3000, 3000, 3000];
  const manifestCheck = (async () => {
    let last = { ok: false, network: true };
    for (let attempt = 0; attempt <= MANIFEST_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const response = await fetch(manifestUrl, { cache: "no-store" });
        if (response.ok) return { ok: true };
        const text = await response.text().catch(() => "");
        last = { ok: false, status: response.status, text };
        if (![502, 503, 504].includes(response.status)) return last;
      } catch {
        last = { ok: false, network: true };
      }
      const delay = MANIFEST_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) break;
      if (attempt === 0) overlayText.textContent = "Préparation de la vidéo…";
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
    if (check.status === 401) {
      return fail(
        isPublic
          ? "Jeton de lecture manquant : recharge la page du player."
          : "Connexion requise, ou lien public incomplet (jeton de partage manquant). Retourne à l'accueil pour te connecter."
      );
    }
    if (check.status === 403) {
      return fail(
        text && text.length < 400
          ? text
          : "Jeton de lecture refusé (autre appareil, autre connexion ou jeton invalide). Recharge le player."
      );
    }
    if (check.status === 410) {
      return fail(
        text && text.length < 400
          ? text
          : "Jeton de lecture expiré (4 heures). Recharge le player pour en obtenir un nouveau."
      );
    }
    if (check.status === 404) {
      return fail(
        isPublic
          ? "Vidéo introuvable ou retirée (supprimée ou dans la corbeille)."
          : "Vidéo introuvable : ce contenu a peut-être été supprimé."
      );
    }
    return fail(
      text && text.length < 400
        ? text
        : `Impossible de charger la vidéo (HTTP ${check.status}).`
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
