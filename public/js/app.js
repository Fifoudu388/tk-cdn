const form = document.getElementById("uploadForm");
const submitBtn = document.getElementById("submitBtn");
const configWarning = document.getElementById("configWarning");
const progressCard = document.getElementById("progressCard");
const stepsEl = document.getElementById("steps");
const progressDetail = document.getElementById("progressDetail");
const progressFill = document.getElementById("progressFill");
const errorBox = document.getElementById("errorBox");
const resultCard = document.getElementById("resultCard");
const playerLink = document.getElementById("playerLink");
const playerFrame = document.getElementById("playerFrame");

const videoInput = document.getElementById("videoInput");
const dropzone = document.getElementById("dropzone");
const dropTitle = document.getElementById("dropTitle");
const dropHint = document.getElementById("dropHint");

const tabs = [...document.querySelectorAll(".tab")];
const panels = {
  convert: document.getElementById("panel-convert"),
  contents: document.getElementById("panel-contents"),
  library: document.getElementById("panel-library"),
};

const STEP_ORDER = ["converting", "uploading", "done"];
let configured = false;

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
  if (name === "library") window.TkLibrary?.activate();
  if (name === "contents") window.TkContents?.activate();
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
window.TkContents?.init();

// ---------- Configuration ----------

fetch("/api/config")
  .then((r) => r.json())
  .then((cfg) => {
    configured = Boolean(cfg.tiktokConfigured);
    if (!configured) {
      configWarning.hidden = false;
      submitBtn.disabled = true;
      submitBtn.querySelector("span").textContent = "TikTok non configuré";
    }
  })
  .catch(() => {});

// ---------- Zone de dépôt ----------

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
}

function updateFileInfo() {
  const file = videoInput.files?.[0];
  if (!file) {
    dropzone.classList.remove("has-file");
    dropTitle.textContent = "Dépose ta vidéo ici";
    dropHint.textContent = "ou clique pour parcourir · MP4, MOV, WebM · jusqu'à 4 Go";
    return;
  }
  dropzone.classList.add("has-file");
  dropTitle.textContent = file.name;
  dropHint.textContent = `${formatFileSize(file.size)} · clique pour changer de vidéo`;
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

// ---------- Envoi et suivi ----------

function setProgress(percent) {
  progressFill.style.width = `${percent}%`;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!configured) return;

  errorBox.hidden = true;
  resultCard.hidden = true;
  progressCard.hidden = false;
  for (const li of stepsEl.querySelectorAll("li")) {
    li.classList.remove("active", "done", "failed");
  }
  progressDetail.textContent = "Envoi de la vidéo…";
  setProgress(4);
  submitBtn.disabled = true;
  progressCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

  try {
    const response = await fetch("/upload", {
      method: "POST",
      body: new FormData(form),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload.error || `Erreur HTTP ${response.status}`);
    }
    await followJob(payload.jobId);
  } catch (err) {
    showError(err.message);
  } finally {
    submitBtn.disabled = false;
  }
});

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
  progressDetail.textContent = "";
  const active = stepsEl.querySelector("li.active");
  if (active) {
    active.classList.remove("active");
    active.classList.add("failed");
  }
}

function renderJob(job) {
  const currentIndex = STEP_ORDER.indexOf(job.status);
  for (const li of stepsEl.querySelectorAll("li")) {
    const idx = STEP_ORDER.indexOf(li.dataset.step);
    li.classList.toggle("done", idx < currentIndex || job.status === "done");
    li.classList.toggle("active", idx === currentIndex && job.status !== "done");
  }

  if (job.status === "converting") {
    progressDetail.textContent = "Conversion en HLS chiffré (FFmpeg)…";
    setProgress(12);
  } else if (job.status === "uploading") {
    const total = job.segmentsTotal || 1;
    progressDetail.textContent = `Envoi des PNG : ${job.segmentsUploaded} / ${job.segmentsTotal || "?"}`;
    setProgress(15 + (job.segmentsUploaded / total) * 85);
  } else if (job.status === "done") {
    progressDetail.textContent = "Vidéo prête.";
    setProgress(100);
  }
}

async function followJob(jobId) {
  for (;;) {
    const response = await fetch(`/api/jobs/${jobId}`);
    if (!response.ok) throw new Error("Traitement introuvable.");
    const job = await response.json();
    if (job.status === "error") {
      throw new Error(job.error || "Le traitement a échoué.");
    }
    renderJob(job);
    if (job.status === "done") {
      playerLink.href = job.playerUrl;
      playerFrame.src = job.playerUrl;
      resultCard.hidden = false;
      resultCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
      window.TkContents?.onContentAdded();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}
