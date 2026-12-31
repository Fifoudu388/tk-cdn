const form = document.getElementById("uploadForm");
const submitBtn = document.getElementById("submitBtn");
const configWarning = document.getElementById("configWarning");
const uploadError = document.getElementById("uploadError");
const progressCard = document.getElementById("progressCard");
const stepsEl = document.getElementById("steps");
const progressDetail = document.getElementById("progressDetail");
const progressFill = document.getElementById("progressFill");
const errorBox = document.getElementById("errorBox");
const resultCard = document.getElementById("resultCard");
const playerLink = document.getElementById("playerLink");
const playerFrame = document.getElementById("playerFrame");
const publicLinkBox = document.getElementById("publicLinkBox");
const publicLinkInput = document.getElementById("publicLinkInput");
const copyPublicLinkBtn = document.getElementById("copyPublicLink");
const openPublicLink = document.getElementById("openPublicLink");
const statusPublicLink = document.getElementById("statusPublicLink");
const cancelConversionBtn = document.getElementById("cancelConversionBtn");
const cancelConversionDialog = document.getElementById("cancelConversionDialog");
const cancelConversionText = document.getElementById("cancelConversionText");
const cancelConversionError = document.getElementById("cancelConversionError");
const cancelConversionKeep = document.getElementById("cancelConversionKeep");
const cancelConversionOk = document.getElementById("cancelConversionOk");

const videoInput = document.getElementById("videoInput");
const mediaUrlInput = document.getElementById("mediaUrlInput");
const mediaRefererInput = document.getElementById("mediaRefererInput");
const mediaOriginInput = document.getElementById("mediaOriginInput");
const segInput = document.getElementById("segInput");
const dropzone = document.getElementById("dropzone");
const dropTitle = document.getElementById("dropTitle");
const dropHint = document.getElementById("dropHint");
const queueBox = document.getElementById("queueBox");
const queueList = document.getElementById("queueList");
const queueTitle = document.getElementById("queueTitle");
const queueSummary = document.getElementById("queueSummary");

const tabs = [...document.querySelectorAll(".tab")];
const panels = {
  convert: document.getElementById("panel-convert"),
  status: document.getElementById("panel-status"),
  media: document.getElementById("panel-media"),
  contents: document.getElementById("panel-contents"),
  workers: document.getElementById("panel-workers"),
  storage: document.getElementById("panel-storage"),
  logs: document.getElementById("panel-logs"),
};
const workerTab = document.getElementById("tab-workers");
const storageTab = document.getElementById("tab-storage");
const logsTab = document.getElementById("tab-logs");

// Les barres d'outils collantes (Médias, Contenus) se placent
// sous la barre du haut, dont la hauteur change avec le retour à la ligne des
// onglets sur petit écran.
const topbarEl = document.querySelector(".topbar");
function syncTopbarHeight() {
  if (!topbarEl) return;
  const height = Math.ceil(topbarEl.getBoundingClientRect().height);
  if (height > 0) document.documentElement.style.setProperty("--topbar-h", `${height}px`);
}
syncTopbarHeight();
if (topbarEl && typeof ResizeObserver === "function") {
  new ResizeObserver(syncTopbarHeight).observe(topbarEl);
}
window.addEventListener("resize", syncTopbarHeight);

const userNameEl = document.getElementById("userName");
const logoutBtn = document.getElementById("logoutBtn");

// Toute réponse 401 sur l'API (session expirée) ramène à la page de connexion.
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const response = await nativeFetch(input, init);
  if (response.status === 401) {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.startsWith("/api/") && !url.startsWith("/api/auth/")) {
      window.location.replace("/login");
    }
  }
  return response;
};

logoutBtn?.addEventListener("click", async () => {
  if (logoutBtn.disabled) return;
  logoutBtn.disabled = true;
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {
    // Même si le serveur ne répond pas, on revient à l'accueil public.
  }
  window.location.replace("/");
});

const MAX_FILE_SIZE = 8 * 1024 * 1024 * 1024; // 8 Go, comme le serveur
const VIDEO_EXT_RE =
  /\.(mp4|m4v|mov|webm|mkv|avi|ogv|ogg|3gp|mpeg|mpg|ts|flv|wmv|mts|m2ts)$/i;
const ACTIVE_JOB_KEY = "tkcdn:activeJob";
const UPLOAD_KEY_PREFIX = "tkcdn:upload:";

let configured = true;
let trackedJobId = null;
let trackToken = 0;
let uploadQueueItems = [];
let queueRunning = false;
let queueHeartbeat = null;
let queueToken = 0;
let trackedJob = null;
let cancelTarget = null;
let cancelBusy = false;

// ---------- Onglets ----------

function activateTab(name, updateHash = true) {
  if (!panels[name]) name = "convert";
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  for (const [key, panel] of Object.entries(panels)) {
    panel.hidden = key !== name;
  }
  if (updateHash) {
    history.replaceState(null, "", `#${name}`);
  }
  if (name === "status") window.TkStatus?.activate();
  else window.TkStatus?.deactivate();
  if (name === "media") window.TkMedia?.activate();
  if (name === "contents") window.TkContents?.activate();
  if (name === "workers") window.TkWorkers?.activate();
  else window.TkWorkers?.deactivate();
  if (name === "storage") window.TkStorage?.activate();
  else window.TkStorage?.deactivate();
  if (name === "logs") window.TkLogs?.activate();
  else window.TkLogs?.deactivate();
  if (name === "logs") window.TkSweep?.activate();
  else window.TkSweep?.deactivate();
}

function tabFromHash() {
  const key = location.hash.slice(1);
  return panels[key] ? key : "convert";
}

for (const tab of tabs) {
  tab.addEventListener("click", () => activateTab(tab.dataset.tab));
}
window.addEventListener("hashchange", () => activateTab(tabFromHash(), false));
activateTab(tabFromHash(), false);
// Contenus est chargé à la demande à l'ouverture de l'onglet (activate) :
// évite un appel /api/contents et une grosse réponse JSON à chaque ouverture
// du Dashboard.
window.TkMedia?.init();

// ---------- Notifications ----------

const toastEl = document.getElementById("toast");
let toastTimer;
if (toastEl) {
  window.TkToast = (text, kind = "ok") => {
    toastEl.textContent = text;
    toastEl.dataset.kind = kind;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 4500);
  };
}

// ---------- Annulation d'une conversion en cours ----------

function updateCancelButton() {
  if (!cancelConversionBtn) return;
  const active = Boolean(
    trackedJob &&
      trackedJob.id === trackedJobId &&
      trackedJob.active !== false &&
      !["done", "error", "cancelled"].includes(trackedJob.status)
  );
  cancelConversionBtn.hidden = !active;
  cancelConversionBtn.disabled = cancelBusy;
}

function closeCancelConversionDialog() {
  cancelTarget = null;
  if (cancelConversionDialog?.open) cancelConversionDialog.close();
}

function openCancelConversionDialog({ id, name, onDone } = {}) {
  if (!id || !cancelConversionDialog) return;
  cancelTarget = { id, name: name || "", onDone: typeof onDone === "function" ? onDone : null };
  cancelBusy = false;
  if (cancelConversionText) {
    cancelConversionText.textContent = name
      ? `La conversion de « ${name} » sera arrêtée et le média sera retiré des listes.`
      : "La conversion en cours sera arrêtée et le média sera retiré des listes.";
  }
  if (cancelConversionError) {
    cancelConversionError.hidden = true;
    cancelConversionError.textContent = "";
  }
  if (cancelConversionOk) {
    cancelConversionOk.disabled = false;
    cancelConversionOk.textContent = "Annuler la conversion";
  }
  updateCancelButton();
  if (!cancelConversionDialog.open) cancelConversionDialog.showModal();
}

window.TkCancelConversion = { request: openCancelConversionDialog };

async function submitCancelConversion() {
  const target = cancelTarget;
  if (!target?.id || cancelBusy) return;
  cancelBusy = true;
  if (cancelConversionOk) {
    cancelConversionOk.disabled = true;
    cancelConversionOk.textContent = "Annulation…";
  }
  if (cancelConversionError) {
    cancelConversionError.hidden = true;
    cancelConversionError.textContent = "";
  }
  updateCancelButton();
  let shouldRefresh = false;
  try {
    const response = await fetch(`/api/contents/${encodeURIComponent(target.id)}/cancel`, {
      method: "POST",
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload.error || `Erreur HTTP ${response.status}.`;
      if (response.status === 404 || response.status === 409) {
        closeCancelConversionDialog();
        window.TkToast?.(message, "error");
        shouldRefresh = true;
        return;
      }
      throw new Error(message);
    }
    closeCancelConversionDialog();
    window.TkToast?.("Conversion annulée.", "ok");
    shouldRefresh = true;
    if (trackedJob?.id === target.id) {
      forgetActiveJob();
      trackToken++;
      trackedJob = null;
      cancelConversionBtn.hidden = true;
      stepsEl.querySelectorAll("li").forEach((li) => li.classList.remove("active", "done", "failed"));
      progressDetail.textContent = "Conversion annulée.";
      setProgress(0);
      errorBox.hidden = true;
      errorBox.textContent = "";
      hidePublicLink();
      if (submitBtn) submitBtn.disabled = false;
    }
  } catch (err) {
    if (cancelConversionError) {
      cancelConversionError.textContent = `Annulation impossible : ${err.message}`;
      cancelConversionError.hidden = false;
    }
    if (cancelConversionOk) {
      cancelConversionOk.disabled = false;
      cancelConversionOk.textContent = "Annuler la conversion";
    }
  } finally {
    cancelBusy = false;
    updateCancelButton();
    if (shouldRefresh) {
      window.TkStatus?.refresh?.();
      window.TkContents?.refreshIfLoaded?.();
      window.TkMedia?.refreshIfLoaded?.();
      const done = target?.onDone;
      cancelTarget = null;
      try {
        if (done) await done();
      } catch {}
    }
  }
}

cancelConversionBtn?.addEventListener("click", () => {
  if (!trackedJobId || !trackedJob) return;
  openCancelConversionDialog({
    id: trackedJobId,
    name: trackedJob.name || "",
  });
});
cancelConversionKeep?.addEventListener("click", closeCancelConversionDialog);
cancelConversionOk?.addEventListener("click", submitCancelConversion);
cancelConversionDialog?.addEventListener("click", (event) => {
  if (event.target === cancelConversionDialog) closeCancelConversionDialog();
});
cancelConversionDialog?.addEventListener("close", () => {
  cancelTarget = null;
  cancelBusy = false;
  updateCancelButton();
});

// ---------- Configuration ----------

fetch("/api/config")
  .then((r) => r.json())
  .then((cfg) => {
    if (cfg.user && userNameEl) {
      userNameEl.textContent = cfg.user.username;
      userNameEl.title = cfg.user.role === "admin" ? "Compte administrateur" : "Compte utilisateur";
    }
    if (workerTab && cfg.user?.role === "admin") {
      workerTab.hidden = false;
      window.TkWorkers?.init();
    }
    if (storageTab && cfg.user?.role === "admin") {
      storageTab.hidden = false;
      window.TkStorage?.init();
    }
    if (logsTab && cfg.user?.role === "admin") {
      logsTab.hidden = false;
    }
    configured = Boolean(cfg.publisherConfigured);
    if (!configured) {
      configWarning.hidden = false;
      submitBtn.disabled = true;
      submitBtn.querySelector("span").textContent = "Service indisponible";
    }
  })
  .catch(() => {
    // Serveur momentanément injoignable : l'envoi affichera une erreur claire.
  });

// ---------- Zone de dépôt ----------

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
}

function fileProblem(file) {
  if (!file) return "Choisis d'abord une vidéo.";
  if (file.size > MAX_FILE_SIZE) return "La vidéo dépasse la limite de 8 Go.";
  if (file.size === 0) return "Ce fichier est vide.";
  const looksLikeVideo =
    (file.type && file.type.startsWith("video/")) || VIDEO_EXT_RE.test(file.name || "");
  if (!looksLikeVideo) {
    return "Ce fichier n'est pas une vidéo reconnue. Choisis un fichier MP4, MOV ou WebM.";
  }
  return null;
}

function showUploadError(message) {
  uploadError.textContent = message || "";
  uploadError.hidden = !message;
}

function remoteUrlProblem(value) {
  if (!value) return null;
  if (value.length > 2048) return "Le lien est trop long (2048 caractères maximum).";
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return "Le lien n'est pas valide. Il doit commencer par http:// ou https://.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Seuls les liens http:// et https:// sont acceptés.";
  }
  return null;
}

function remoteDisplayName(value) {
  try {
    const parsed = new URL(value);
    const raw = parsed.pathname.split("/").filter(Boolean).pop() || "";
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {}
    return name || parsed.hostname || "Vidéo distante";
  } catch {
    return "Vidéo distante";
  }
}

mediaUrlInput?.addEventListener("input", () => showUploadError(""));

function resetDropzoneVisual() {
  dropzone.classList.remove("has-file");
  dropTitle.textContent = "Dépose ta vidéo ici";
  dropHint.textContent =
    "ou clique pour parcourir · plusieurs vidéos possibles · MP4, MOV, WebM · jusqu'à 8 Go";
}

function updateFileInfo() {
  if (queueRunning) return;
  const files = [...(videoInput.files || [])];
  showUploadError("");
  if (!files.length) {
    resetDropzoneVisual();
    renderQueuePreview([]);
    return;
  }
  dropzone.classList.add("has-file");
  let firstProblem = null;
  for (const file of files) {
    const problem = fileProblem(file);
    if (problem) {
      firstProblem = `${file.name || "Fichier"} : ${problem}`;
      break;
    }
  }
  if (files.length === 1) {
    dropTitle.textContent = files[0].name;
    dropHint.textContent = `${formatFileSize(files[0].size)} · clique pour changer de vidéo`;
  } else {
    const total = files.reduce((sum, file) => sum + (file.size || 0), 0);
    dropTitle.textContent = `${files.length} vidéos sélectionnées`;
    dropHint.textContent = `${formatFileSize(total)} au total · clique pour changer la sélection`;
  }
  if (firstProblem) showUploadError(firstProblem);
  renderQueuePreview(files);
}

videoInput.addEventListener("change", updateFileInfo);

for (const type of ["dragenter", "dragover"]) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.add("is-drag");
  });
}
for (const type of ["dragleave", "drop"]) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-drag");
  });
}
dropzone.addEventListener("drop", (event) => {
  const files = event.dataTransfer?.files;
  if (files?.length) {
    videoInput.files = files;
    updateFileInfo();
  }
});

// ---------- Aides progression ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m} min ${String(s).padStart(2, "0")} s`;
}

function makeJobId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function publishUpload(entry) {
  try {
    localStorage.setItem(UPLOAD_KEY_PREFIX + entry.id, JSON.stringify(entry));
  } catch {
    // stockage indisponible : le suivi Status de l'upload sera simplement absent
  }
  window.dispatchEvent(new CustomEvent("tkcdn:uploads"));
}

function clearUpload(id) {
  try {
    localStorage.removeItem(UPLOAD_KEY_PREFIX + id);
  } catch {}
  window.dispatchEvent(new CustomEvent("tkcdn:uploads"));
}

function rememberActiveJob(id) {
  try {
    sessionStorage.setItem(ACTIVE_JOB_KEY, id);
  } catch {}
}

function forgetActiveJob() {
  try {
    sessionStorage.removeItem(ACTIVE_JOB_KEY);
  } catch {}
}

// ---------- Envoi et suivi ----------

function setProgress(percent) {
  progressFill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

function resetSteps() {
  for (const li of stepsEl.querySelectorAll("li")) {
    li.classList.remove("active", "done", "failed");
  }
}

function absoluteUrl(url) {
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return url;
  }
}

// Affiche le lien public stable dès que le job existe (avant la fin du
// traitement) : il peut être collé tout de suite dans Visionary.
function showPublicLink(job) {
  if (!publicLinkBox || !job?.publicPlayerUrl) return;
  const playerUrl = absoluteUrl(job.publicPlayerUrl);
  publicLinkInput.value = playerUrl;
  if (openPublicLink) openPublicLink.href = playerUrl;
  if (statusPublicLink) {
    statusPublicLink.href = job.publicStatusUrl
      ? absoluteUrl(job.publicStatusUrl)
      : playerUrl.replace(/\/player\.html\?/, "/status.html?");
  }
  publicLinkBox.hidden = false;
}

function hidePublicLink() {
  if (!publicLinkBox) return;
  publicLinkBox.hidden = true;
  if (publicLinkInput) publicLinkInput.value = "";
}

async function copyPublicLink() {
  const value = publicLinkInput?.value || "";
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (copyPublicLinkBtn) copyPublicLinkBtn.textContent = "Copié";
  } catch {
    publicLinkInput.select?.();
    document.execCommand?.("copy");
    if (copyPublicLinkBtn) copyPublicLinkBtn.textContent = "Copié";
  }
  setTimeout(() => {
    if (copyPublicLinkBtn) copyPublicLinkBtn.textContent = "Copier";
  }, 1600);
}

copyPublicLinkBtn?.addEventListener("click", copyPublicLink);

async function uploadRemoteMedia({ url, referer, origin, seg, jobId }) {
  const res = await fetch("/upload-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: jobId,
      seg,
      url,
      referer: referer || "",
      origin: origin || "",
    }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.jobId) {
    throw new Error(payload?.error || `Erreur HTTP ${res.status}.`);
  }
  return payload;
}

function uploadVideo(file, seg, jobId, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(
      "POST",
      `/upload?id=${encodeURIComponent(jobId)}&seg=${encodeURIComponent(seg)}`
    );
    // Taille exacte du fichier : en mode distribué, le serveur la transmet au
    // worker pour vérifier l'espace disque avant le relais en flux.
    xhr.setRequestHeader("X-Upload-Size", String(file.size));
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    });
    xhr.addEventListener("load", () => {
      let payload = null;
      try {
        payload = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        payload = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload || { jobId });
      } else {
        reject(new Error(payload?.error || `Erreur HTTP ${xhr.status}.`));
      }
    });
    xhr.addEventListener("error", () => {
      reject(
        new Error("Connexion interrompue pendant l'envoi. Vérifie le réseau puis réessaie.")
      );
    });
    xhr.addEventListener("abort", () => {
      reject(new Error("Envoi annulé."));
    });

    const data = new FormData();
    data.append("seg", String(seg));
    data.append("video", file);
    xhr.send(data);
  });
}

function escapeQueueHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

function stopQueueHeartbeat() {
  if (queueHeartbeat) {
    clearInterval(queueHeartbeat);
    queueHeartbeat = null;
  }
}

function startQueueHeartbeat(token) {
  stopQueueHeartbeat();
  const beat = () => {
    if (token !== queueToken || !queueRunning) return;
    const ids = uploadQueueItems
      .filter((item) => item.state === "waiting" && item.jobId)
      .map((item) => item.jobId);
    if (!ids.length) return;
    fetch("/api/upload-queue/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
      keepalive: true,
    }).catch(() => {});
  };
  beat();
  queueHeartbeat = setInterval(beat, 20_000);
}

function renderQueue() {
  if (!queueBox || !queueList || !queueTitle || !queueSummary) return;
  if (uploadQueueItems.length === 0) {
    queueBox.hidden = true;
    queueList.innerHTML = "";
    return;
  }
  queueBox.hidden = false;
  const activeIndex = uploadQueueItems.findIndex((item) => item.state === "uploading");
  const waiting = uploadQueueItems.filter(
    (item) => item.state === "waiting" || item.state === "ready"
  ).length;
  const done = uploadQueueItems.filter((item) => item.state === "done").length;
  const errors = uploadQueueItems.filter((item) => item.state === "error").length;
  queueTitle.textContent =
    queueRunning && activeIndex >= 0
      ? `File d'envoi — vidéo ${activeIndex + 1} sur ${uploadQueueItems.length}`
      : `File d'envoi (${uploadQueueItems.length})`;
  const parts = [];
  if (done > 0) parts.push(`${done} envoyée${done > 1 ? "s" : ""}`);
  if (waiting > 0) parts.push(`${waiting} en attente`);
  if (errors > 0) parts.push(`${errors} échec${errors > 1 ? "s" : ""}`);
  queueSummary.textContent = parts.join(" · ");
  queueList.innerHTML = uploadQueueItems
    .map((item, index) => {
      let status = "";
      if (item.state === "ready") {
        status = "Prêt à envoyer";
      } else if (item.state === "waiting") {
        const pos = item.queuePosition || index + 1;
        status = `En attente · position n° ${pos}${
          item.queueTotal ? ` sur ${item.queueTotal}` : ""
        } dans la file`;
      } else if (item.state === "uploading") {
        const pct =
          item.total > 0 ? Math.min(100, Math.round((item.loaded / item.total) * 100)) : 0;
        status = `Envoi en cours${item.total > 0 ? ` · ${pct} %` : ""}`;
      } else if (item.state === "done") {
        const links = [];
        if (item.publicPlayerUrl) {
          links.push(
            `<a href="${escapeQueueHtml(item.publicPlayerUrl)}" target="_blank" rel="noopener">Lire</a>`
          );
        }
        if (item.publicStatusUrl) {
          links.push(
            `<a href="${escapeQueueHtml(item.publicStatusUrl)}" target="_blank" rel="noopener">Suivi</a>`
          );
        }
        status = `Envoyée${links.length ? ` · ${links.join("")}` : ""}`;
      } else if (item.state === "error") {
        status = `Échec : ${escapeQueueHtml(item.error || "envoi impossible")}`;
      }
      return `<li class="upload-queue-item is-${item.state}">
        <span class="queue-position">${index + 1}</span>
        <div class="queue-main">
          <span class="queue-name" title="${escapeQueueHtml(item.name)}">${escapeQueueHtml(item.name)}</span>
          <span class="queue-status">${status}</span>
        </div>
      </li>`;
    })
    .join("");
}

function renderQueuePreview(files) {
  if (queueRunning) return;
  if (!Array.isArray(files) || files.length < 2) {
    uploadQueueItems = [];
    renderQueue();
    return;
  }
  uploadQueueItems = files.map((file) => ({
    file,
    name: file.name,
    size: file.size,
    loaded: 0,
    total: file.size,
    state: "ready",
    jobId: null,
    error: null,
    publicPlayerUrl: null,
    publicStatusUrl: null,
    queuePosition: null,
    queueTotal: null,
  }));
  renderQueue();
}

// Envoie plusieurs vidéos l'une après l'autre : chaque fichier est d'abord
// inscrit comme job en attente (petite fiche en attente, aucun contenu sur le disque),
// puis envoyé en flux au worker quand vient son tour. Si une vidéo échoue, la
// suivante part quand même.
async function startFileQueue(files, seg) {
  const token = ++trackToken;
  queueToken = token;
  queueRunning = true;
  trackedJobId = null;
  submitBtn.disabled = true;
  videoInput.disabled = true;
  errorBox.hidden = true;
  resultCard.hidden = true;
  hidePublicLink();
  progressCard.hidden = false;
  resetSteps();
  progressDetail.textContent = "Préparation de la file d'envoi…";
  setProgress(0);
  uploadQueueItems = files.map((file) => ({
    file,
    name: file.name,
    size: file.size,
    loaded: 0,
    total: file.size,
    state: "waiting",
    jobId: null,
    error: null,
    publicPlayerUrl: null,
    publicStatusUrl: null,
    queuePosition: null,
    queueTotal: null,
  }));
  renderQueue();
  progressCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

  let registered;
  try {
    const response = await fetch("/api/upload-queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        seg,
        files: files.map((file) => ({ name: file.name, size: file.size })),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(payload?.jobs) || payload.jobs.length !== files.length) {
      throw new Error(payload?.error || `Erreur HTTP ${response.status}.`);
    }
    registered = payload.jobs;
  } catch (err) {
    if (token !== queueToken) return;
    queueRunning = false;
    submitBtn.disabled = false;
    videoInput.disabled = false;
    const message = err.message || "Mise en file impossible.";
    for (const item of uploadQueueItems) {
      item.state = "error";
      item.error = message;
    }
    renderQueue();
    showError(message);
    return;
  }
  if (token !== queueToken) return;

  uploadQueueItems.forEach((item, index) => {
    const entry = registered[index];
    item.jobId = entry.jobId;
    item.publicPlayerUrl = entry.publicPlayerUrl || null;
    item.publicStatusUrl = entry.publicStatusUrl || null;
    item.queuePosition = index + 1;
    item.queueTotal = uploadQueueItems.length;
  });
  try {
    videoInput.value = "";
  } catch {}
  resetDropzoneVisual();
  renderQueue();
  startQueueHeartbeat(token);

  let lastPayload = null;
  for (let index = 0; index < uploadQueueItems.length; index++) {
    if (token !== queueToken) return;
    const item = uploadQueueItems[index];
    item.state = "uploading";
    item.loaded = 0;
    item.queuePosition = null;
    progressDetail.textContent = `Envoi de « ${item.name} » (${index + 1}/${uploadQueueItems.length})…`;
    setProgress(0);
    renderQueue();
    try {
      const payload = await uploadVideo(item.file, seg, item.jobId, (loaded, total) => {
        if (token !== queueToken) return;
        item.loaded = loaded;
        item.total = total || item.size;
        const now = Date.now();
        if (now - (item._lastPaint || 0) > 200 || loaded >= item.total) {
          item._lastPaint = now;
          renderQueue();
        }
        const ratio = item.total > 0 ? Math.min(1, loaded / item.total) : 0;
        const overall = ((index + ratio) / uploadQueueItems.length) * 100;
        progressDetail.textContent = `Envoi de « ${item.name} » (${index + 1}/${
          uploadQueueItems.length
        })… ${Math.round(ratio * 100)} %`;
        setProgress(overall);
      });
      if (token !== queueToken) return;
      item.state = "done";
      item.jobId = payload.jobId || item.jobId;
      if (payload.publicPlayerUrl) item.publicPlayerUrl = payload.publicPlayerUrl;
      if (payload.publicStatusUrl) item.publicStatusUrl = payload.publicStatusUrl;
      lastPayload = payload;
      renderQueue();
      window.TkStatus?.refresh?.();
      window.TkContents?.onContentAdded?.();
    } catch (err) {
      if (token !== queueToken) return;
      item.state = "error";
      item.error = err.message || "Envoi échoué.";
      renderQueue();
      if (item.jobId) {
        try {
          await fetch(`/api/upload-queue/${encodeURIComponent(item.jobId)}/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              error: `Envoi de la vidéo impossible depuis le Dashboard : ${item.error}`,
            }),
          });
        } catch {}
      }
      window.TkStatus?.refresh?.();
      window.TkContents?.onContentAdded?.();
    }
  }
  if (token !== queueToken) return;
  stopQueueHeartbeat();
  queueRunning = false;
  submitBtn.disabled = false;
  videoInput.disabled = false;
  const doneCount = uploadQueueItems.filter((item) => item.state === "done").length;
  const errorCount = uploadQueueItems.filter((item) => item.state === "error").length;
  renderQueue();
  setProgress(100);
  progressDetail.textContent = errorCount
    ? `${doneCount} vidéo${doneCount > 1 ? "s" : ""} mise${doneCount > 1 ? "s" : ""} en file, ${errorCount} échec${errorCount > 1 ? "s" : ""}. Les vidéos envoyées continuent dans Status.`
    : `Les ${doneCount} vidéos sont envoyées. Suis leur traitement dans Status.`;
  window.TkStatus?.refresh?.();
  window.TkMedia?.refreshIfLoaded?.();
  window.TkContents?.onContentAdded?.();
  if (lastPayload) {
    showPublicLink(lastPayload);
    rememberActiveJob(lastPayload.jobId);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!configured || queueRunning) return;

  const remoteUrl = mediaUrlInput?.value.trim() || "";
  const remoteProblem = remoteUrlProblem(remoteUrl);
  if (remoteProblem) {
    showUploadError(remoteProblem);
    return;
  }
  const files = remoteUrl ? [] : [...(videoInput.files || [])];
  if (!remoteUrl) {
    if (!files.length) {
      showUploadError(fileProblem(null));
      return;
    }
    for (const file of files) {
      const problem = fileProblem(file);
      if (problem) {
        showUploadError(`${file.name || "Fichier"} : ${problem}`);
        return;
      }
    }
  }
  showUploadError("");

  const seg = Math.max(2, Math.min(10, Math.round(Number(segInput.value) || 6)));
  if (!remoteUrl && files.length > 1) {
    await startFileQueue(files, seg);
    return;
  }
  const file = files[0];
  const jobId = makeJobId();
  const token = ++trackToken;
  trackedJobId = jobId;
  trackedJob = null;
  if (cancelConversionBtn) cancelConversionBtn.hidden = true;

  errorBox.hidden = true;
  resultCard.hidden = true;
  hidePublicLink();
  progressCard.hidden = false;
  resetSteps();
  progressDetail.textContent = remoteUrl ? "Téléchargement du lien…" : "Envoi de la vidéo…";
  setProgress(1);
  submitBtn.disabled = true;
  progressCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const uploadEntry = {
    id: jobId,
    name: remoteUrl ? remoteDisplayName(remoteUrl) : file.name,
    size: remoteUrl ? 0 : file.size,
    loaded: 0,
    total: remoteUrl ? 0 : file.size,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  let lastPublish = 0;

  try {
    let payload;
    if (remoteUrl) {
      payload = await uploadRemoteMedia({
        url: remoteUrl,
        referer: mediaRefererInput?.value.trim() || "",
        origin: mediaOriginInput?.value.trim() || "",
        seg,
        jobId,
      });
    } else {
      payload = await uploadVideo(file, seg, jobId, (loaded, total) => {
        const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
        if (token === trackToken) {
          progressDetail.textContent = `Envoi de la vidéo… ${Math.round(ratio * 100)} %`;
          setProgress(1 + ratio * 9);
        }
        const now = Date.now();
        if (now - lastPublish > 250 || loaded >= total) {
          lastPublish = now;
          publishUpload({ ...uploadEntry, loaded, total, updatedAt: now });
        }
      });
    }
    clearUpload(jobId);
    if (token !== trackToken) return;

    showPublicLink(payload);
    window.TkStatus?.refresh?.();
    submitBtn.disabled = false;
    rememberActiveJob(payload.jobId || jobId);
    await followJob(payload.jobId || jobId, token);
  } catch (err) {
    clearUpload(jobId);
    window.TkStatus?.refresh?.();
    if (token !== trackToken) return;
    showError(
      err.message || (remoteUrl ? "Le téléchargement du lien a échoué." : "L'envoi a échoué.")
    );
  } finally {
    if (token === trackToken) submitBtn.disabled = false;
  }
});

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
  progressDetail.textContent = "";
  const active =
    stepsEl.querySelector("li.active") || stepsEl.querySelector('li[data-step="converting"]');
  if (active) {
    active.classList.remove("active");
    active.classList.add("failed");
  }
}

function renderJob(job) {
  if (job.id !== trackedJobId) return;
  const stage = job.stage || job.status;
  const percent = Number.isFinite(job.percent) ? job.percent : null;
  trackedJob = job;
  updateCancelButton();
  const items = [...stepsEl.querySelectorAll("li")];
  const stepOrder = ["converting", "uploading", "done"];
  if (job.status === "cancelled" || stage === "cancelled") {
    items.forEach((li) => li.classList.remove("active", "done", "failed"));
    progressDetail.textContent = "Conversion annulée.";
    setProgress(0);
    return;
  }
  let activeStep = null;
  let doneBefore = 0;
  if (stage === "downloading" || stage === "queued" || stage === "converting") {
    activeStep = "converting";
  } else if (stage === "uploading" || stage === "retrying") {
    activeStep = "uploading";
    doneBefore = 1;
  } else if (stage === "finalizing") {
    activeStep = "done";
    doneBefore = 2;
  } else if (stage === "done") {
    doneBefore = 3;
  }
  items.forEach((li) => {
    const idx = stepOrder.indexOf(li.dataset.step);
    const isActive = stage !== "done" && li.dataset.step === activeStep;
    const isDone = stage === "done" || idx < doneBefore;
    li.classList.toggle("active", isActive);
    li.classList.toggle("done", isDone && !isActive);
  });

  if (stage === "downloading") {
    const received = Number(job.downloadReceived) || 0;
    const total = Number(job.downloadTotal || job.size) || 0;
    const parts = [job.workerName ? "Téléchargement de la source" : "Téléchargement du lien"];
    parts.push(percent != null ? `${percent} %` : "calcul…");
    parts.push(
      total > 0
        ? `${received > 0 ? formatFileSize(received) : "0 Mo"} / ${formatFileSize(total)}`
        : received > 0
          ? formatFileSize(received)
          : "0 Mo"
    );
    if (Number(job.downloadSpeed) > 0) parts.push(`${formatFileSize(job.downloadSpeed)}/s`);
    if (Number.isFinite(job.etaSeconds)) parts.push(`reste ~${formatDuration(job.etaSeconds) || "0 s"}`);
    progressDetail.textContent = parts.join(" · ");
    if (percent != null) setProgress(percent);
    return;
  }
  if (stage === "queued") {
    progressDetail.textContent =
      job.queue === "distributed"
        ? job.workerName
          ? `Traité par ${job.workerName}…`
          : "En attente d'un worker…"
        : "Préparation de la conversion…";
    if (percent != null) setProgress(percent);
    return;
  }
  if (stage === "converting") {
    const parts = [job.workerName ? `Conversion (${job.workerName})` : "Conversion"];
    if (job.encodeLabel) parts.push(job.encodeLabel);
    parts.push(percent != null ? `${percent} %` : "calcul…");
    if (Number.isFinite(job.speed) && job.speed > 0) {
      parts.push(`vitesse ${job.speed.toFixed(1).replace(".", ",")}×`);
    }
    if (job.downloadReceived != null) {
      const received = Number(job.downloadReceived) || 0;
      const sourceTotal = Number(job.downloadTotal) || 0;
      if (sourceTotal > 0 ? received < sourceTotal : received > 0) {
        const pct = sourceTotal > 0 ? ` (${Math.min(100, Math.floor((received / sourceTotal) * 100))} %)` : "";
        parts.push(
          `source ${formatFileSize(received)}${sourceTotal > 0 ? ` / ${formatFileSize(sourceTotal)}` : ""}${pct}`
        );
      }
    }
    const total = job.segmentsTotal || job.segmentsEstimated;
    if (total) parts.push(`parties ${job.segmentsGenerated ?? 0}/${total}`);
    else if (Number(job.segmentsGenerated) > 0) parts.push(`parties ${job.segmentsGenerated}`);
    if (Number.isFinite(job.etaSeconds)) parts.push(`reste ~${formatDuration(job.etaSeconds) || "0 s"}`);
    progressDetail.textContent = parts.join(" · ");
    if (percent != null) setProgress(percent);
    return;
  }
  if (stage === "uploading" || stage === "retrying") {
    const total = job.segmentsTotal || 0;
    const done = job.segmentsUploaded || 0;
    const uploadPct = total > 0 ? Math.round((done / total) * 100) : 0;
    const label = stage === "retrying" && job.stageLabel ? job.stageLabel : "Envoi des fichiers";
    const parts = [`${label} : ${done} / ${total || "?"} parties (${uploadPct} %)`];
    if (Number.isFinite(job.etaSeconds)) parts.push(`reste ~${formatDuration(job.etaSeconds) || "0 s"}`);
    progressDetail.textContent = parts.join(" · ");
    if (percent != null) setProgress(percent);
    return;
  }
  if (stage === "finalizing") {
    progressDetail.textContent = "Finalisation et vérification des liens…";
    setProgress(percent != null ? percent : 98);
    return;
  }
  if (stage === "done") {
    progressDetail.textContent = "Vidéo prête.";
    setProgress(100);
  }
}

function onJobDone(job) {
  forgetActiveJob();
  playerLink.href = job.playerUrl;
  playerFrame.src = job.playerUrl;
  resultCard.hidden = false;
  resultCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
  window.TkContents?.onContentAdded();
  window.TkMedia?.refreshIfLoaded?.();
  window.TkStatus?.refresh?.();
}

async function followJob(jobId, token) {
  let failures = 0;
  for (;;) {
    if (token !== trackToken) return;
    let response;
    try {
      response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
      failures = 0;
    } catch {
      failures++;
      if (failures >= 20) {
        throw new Error(
          "Connexion perdue. Le traitement continue sur le serveur : ouvre l'onglet Status pour suivre son avancement."
        );
      }
      if (token === trackToken) progressDetail.textContent = "Connexion perdue, nouvelle tentative…";
      await sleep(1500);
      continue;
    }

    if (response.status === 404) {
      throw new Error("Traitement introuvable (le serveur a peut-être redémarré).");
    }
    const job = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(job?.error || `Erreur serveur (HTTP ${response.status}).`);
    }
    if (token !== trackToken) return;
    showPublicLink(job);

    if (job.status === "error") {
      forgetActiveJob();
      window.TkStatus?.refresh?.();
      throw new Error(job.error || "Le traitement a échoué.");
    }
    if (job.status === "cancelled") {
      forgetActiveJob();
      hidePublicLink();
      renderJob(job);
      window.TkStatus?.refresh?.();
      window.TkContents?.refreshIfLoaded?.();
      window.TkMedia?.refreshIfLoaded?.();
      return;
    }
    renderJob(job);
    if (job.status === "done") {
      onJobDone(job);
      return;
    }
    await sleep(1000);
  }
}

// Reprend le suivi si la page est rafraîchie pendant une conversion.
async function resumeActiveJob() {
  let jobId = null;
  try {
    jobId = sessionStorage.getItem(ACTIVE_JOB_KEY);
  } catch {}
  if (!jobId) return;

  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
    if (!response.ok) {
      forgetActiveJob();
      return;
    }
    const job = await response.json();
    const token = ++trackToken;
    trackedJobId = job.id;
    errorBox.hidden = true;
    progressCard.hidden = false;
    resetSteps();
    showPublicLink(job);
    renderJob(job);

    if (job.status === "error") {
      forgetActiveJob();
      showError(job.error || "Le traitement a échoué.");
      return;
    }
    if (job.status === "cancelled") {
      forgetActiveJob();
      hidePublicLink();
      progressDetail.textContent = "Conversion annulée.";
      return;
    }
    if (job.status === "done") {
      onJobDone(job);
      return;
    }
    await followJob(job.id, token);
  } catch {
    // Serveur injoignable : on garde l'identifiant pour réessayer au prochain chargement.
  }
}

resumeActiveJob();
