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
  const job = new URLSearchParams(window.location.search).get("job");
  if (!job) return fail("Identifiant de vidéo manquant.");

  try {
    await ensureServiceWorker();
  } catch (err) {
    return fail(err.message);
  }

  if (!window.Hls || !Hls.isSupported()) {
    return fail("hls.js n'est pas disponible ou n'est pas supporté par ce navigateur.");
  }

  const hls = new Hls();
  hls.on(Hls.Events.ERROR, (event, data) => {
    if (data.fatal) {
      fail(`Erreur de lecture (${data.type}${data.details ? ` : ${data.details}` : ""}).`);
    }
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => hideOverlay());

  hls.loadSource(`/hls/${job}/master.m3u8`);
  hls.attachMedia(video);
}

main();
