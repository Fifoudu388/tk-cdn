const form = document.getElementById("uploadForm");
const submitBtn = document.getElementById("submitBtn");
const configWarning = document.getElementById("configWarning");
const progressCard = document.getElementById("progressCard");
const stepsEl = document.getElementById("steps");
const progressDetail = document.getElementById("progressDetail");
const errorBox = document.getElementById("errorBox");
const resultCard = document.getElementById("resultCard");
const playerLink = document.getElementById("playerLink");
const playerFrame = document.getElementById("playerFrame");

const STEP_ORDER = ["converting", "uploading", "done"];
let configured = false;

fetch("/api/config")
  .then((r) => r.json())
  .then((cfg) => {
    configured = Boolean(cfg.tiktokConfigured);
    if (!configured) {
      configWarning.hidden = false;
      submitBtn.disabled = true;
      submitBtn.textContent = "TikTok non configuré";
    }
  })
  .catch(() => {});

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
  submitBtn.disabled = true;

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
  } else if (job.status === "uploading") {
    progressDetail.textContent = `Envoi des PNG : ${job.segmentsUploaded} / ${job.segmentsTotal || "?"}`;
  } else if (job.status === "done") {
    progressDetail.textContent = "Vidéo prête.";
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
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}
