// Onglet Status : suivi en direct des conversions (sondage court de /api/status).
// Fusionne les conversions du serveur (en cours, récentes, archives) et
// l'envoi de fichier en cours dans ce navigateur (progression réelle de l'upload).
(() => {
  const $ = (id) => document.getElementById(id);

  const activeEl = $("statusActive");
  const recentEl = $("statusRecent");
  const activeWrap = $("statusActiveWrap");
  const recentWrap = $("statusRecentWrap");
  const emptyEl = $("statusEmpty");
  const skeletonEl = $("statusSkeleton");
  const messageEl = $("statusMessage");
  const liveText = $("statusLiveText");
  const liveDot = $("statusLiveDot");
  const refreshBtn = $("statusRefresh");
  const noActiveEl = $("statusNoActive");
  const badge = $("statusBadge");
  const activeCountEl = $("statusActiveCount");
  const recentCountEl = $("statusRecentCount");

  const UPLOAD_PREFIX = "tkcdn:upload:";
  const UPLOAD_STALE_MS = 10_000;

  const state = {
    activeTab: false,
    jobs: [],
    warnings: [],
    loaded: false,
    loading: false,
    lastUpdate: null,
    activeCount: 0,
  };

  // Cadence adaptative : rapide seulement quand quelque chose tourne.
  const ACTIVE_POLL_MS = 1000;
  const ACTIVE_IDLE_POLL_MS = 3000;
  const BACKGROUND_POLL_MS = 10_000;
  const BACKGROUND_ACTIVE_POLL_MS = 4000;
  // Au repos prolongé (aucune conversion, aucun envoi) : cadence très lente.
  // Le premier retour sur l'onglet ou un envoi réveille la cadence rapide.
  const IDLE_SLOW_POLL_MS = 30_000;
  const ACTIVE_IDLE_STEPS = 5;
  let idlePolls = 0;

  const timeFmt = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const dateFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    if (seconds < 60) return `${Math.round(seconds)} s`;
    const total = Math.round(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m} min ${String(s).padStart(2, "0")} s`;
  }

  function formatEta(seconds) {
    const text = formatDuration(seconds);
    return text ? `~${text}` : "—";
  }

  function formatSpeed(speed) {
    if (!Number.isFinite(speed) || speed <= 0) return "—";
    return `${speed.toFixed(1).replace(".", ",")}×`;
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "—";
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  }

  function formatRate(bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "—";
    return `${formatSize(bytesPerSecond)}/s`;
  }

  function formatDate(ms) {
    if (!ms) return "Date inconnue";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "Date inconnue" : dateFmt.format(d);
  }

  // ---------- Envois en cours dans le navigateur ----------

  function readLocalUploads(serverIds) {
    const now = Date.now();
    const items = [];
    let keys = [];
    try {
      keys = Object.keys(localStorage).filter((key) => key.startsWith(UPLOAD_PREFIX));
    } catch {
      return items;
    }

    for (const key of keys) {
      try {
        const entry = JSON.parse(localStorage.getItem(key) || "null");
        const id = key.slice(UPLOAD_PREFIX.length);
        if (!entry || entry.id !== id) {
          localStorage.removeItem(key);
          continue;
        }
        if (serverIds.has(id)) {
          localStorage.removeItem(key);
          continue;
        }
        if (now - (entry.updatedAt || entry.startedAt || 0) > UPLOAD_STALE_MS) {
          localStorage.removeItem(key);
          continue;
        }

        const loaded = Number(entry.loaded) || 0;
        const total = Number(entry.total) || 0;
        const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
        const elapsed = Math.max(0, (now - (entry.startedAt || now)) / 1000);
        const speed = elapsed > 0.2 && loaded > 0 ? loaded / elapsed : null;
        const remaining = total > loaded && speed ? (total - loaded) / speed : null;

        items.push({
          id,
          name: entry.name || "Vidéo",
          origin: "local",
          status: "uploading",
          stage: "uploading",
          stageLabel: "Envoi vers le serveur",
          stageHint: "La vidéo part du navigateur vers le serveur",
          active: true,
          localUpload: true,
          percent: Math.round(ratio * 10),
          etaSeconds: remaining != null ? Math.round(remaining) : null,
          elapsedSeconds: Math.round(elapsed),
          speed: null,
          uploadRate: null,
          duration: null,
          size: total || null,
          segDuration: null,
          segmentsTotal: null,
          segmentsEstimated: null,
          segmentsGenerated: null,
          segmentsUploaded: null,
          uploadPercent: Math.round(ratio * 100),
          uploadSpeed: speed,
          error: null,
          playerUrl: null,
          createdAt: entry.startedAt || now,
          finishedAt: null,
        });
      } catch {
        try {
          localStorage.removeItem(key);
        } catch {}
      }
    }
    return items;
  }

  // ---------- Rendu des cartes ----------

  function statusTag(item) {
    if (item.origin === "online") return '<span class="status-tag warn">Archive</span>';
    if (item.status === "done") return '<span class="status-tag ok">Terminé</span>';
    if (item.status === "error") return '<span class="status-tag err">Échec</span>';
    if (item.status === "cancelled") return '<span class="status-tag err">Annulée</span>';
    if (item.status === "queued" || item.stage === "queued") {
      return '<span class="status-tag live">En attente</span>';
    }
    return '<span class="status-tag live">En cours</span>';
  }

  function metricsFor(item) {
    const segTotal = item.segmentsTotal || item.segmentsEstimated || null;
    const segDone = item.segmentsGenerated ?? item.segmentsUploaded ?? null;

    if (item.localUpload) {
      return [
        ["Fichier envoyé", `${item.uploadPercent ?? 0} % · ${formatSize(item.size)}`],
        ["Vitesse", formatRate(item.uploadSpeed)],
        ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
        ["Restant", formatEta(item.etaSeconds)],
      ];
    }

    if (item.active) {
      if (item.stage === "queued") {
        const place = item.queuePosition
          ? `n° ${item.queuePosition}${item.queueTotal ? ` sur ${item.queueTotal}` : ""}`
          : "—";
        return [
          ["Position dans la file", place],
          ["Parties", segTotal ? `${segDone ?? 0} / ${segTotal}` : "—"],
          ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
          ["Restant", "—"],
        ];
      }
      if (item.stage === "downloading") {
        const total = Number(item.downloadTotal || item.size) || 0;
        const received = Number(item.downloadReceived) || 0;
        const receivedText = received > 0 ? formatSize(received) : "0 Mo";
        const sizeText = total > 0 ? `${receivedText} / ${formatSize(total)}` : receivedText;
        const percentText = item.percent != null ? `${item.percent} %` : "—";
        return [
          ["Téléchargé", `${percentText} · ${sizeText}`],
          ["Vitesse", formatRate(item.downloadSpeed)],
          ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
          ["Restant", total > 0 ? formatEta(item.etaSeconds) : "—"],
        ];
      }
      if (item.stage === "converting" || item.stage === "queued") {
        const metrics = [];
        if (item.encodeLabel) metrics.push(["Traitement", item.encodeLabel]);
        metrics.push(
          ["Vitesse", formatSpeed(item.speed)],
          [
            "Parties générées",
            segTotal ? `${segDone ?? 0} / ${segTotal}` : `${segDone ?? 0}`,
          ],
          ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
          ["Restant", formatEta(item.etaSeconds)]
        );
        if (item.downloadReceived != null) {
          const received = Number(item.downloadReceived) || 0;
          const sourceTotal = Number(item.downloadTotal) || 0;
          if (sourceTotal > 0 ? received < sourceTotal : received > 0) {
            const pct = sourceTotal > 0 ? ` · ${Math.min(100, Math.floor((received / sourceTotal) * 100))} %` : "";
            const rate = Number(item.downloadSpeed) > 0 ? ` · ${formatRate(item.downloadSpeed)}` : "";
            metrics.unshift([
              "Source téléchargée",
              `${formatSize(received)}${sourceTotal > 0 ? ` / ${formatSize(sourceTotal)}` : ""}${pct}${rate}`,
            ]);
          }
        }
        return metrics;
      }
      if (item.stage === "uploading" || item.stage === "retrying") {
        const total = item.segmentsTotal || 0;
        const done = item.segmentsUploaded || 0;
        return [
          ["Parties envoyées", total ? `${done} / ${total}` : `${done}`],
          ["Parties restantes", total ? `${Math.max(0, total - done)}` : "—"],
          ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
          ["Restant", formatEta(item.etaSeconds)],
        ];
      }
      return [
        ["Parties envoyées", item.segmentsTotal ? `${item.segmentsTotal} / ${item.segmentsTotal}` : "—"],
        ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
        ["Restant", formatEta(item.etaSeconds)],
      ];
    }

    if (item.status === "error" || item.status === "cancelled") {
      return [
        ["Durée vidéo", item.duration ? formatDuration(item.duration) : "—"],
        ["Parties envoyées", item.segmentsTotal ? `${item.segmentsUploaded ?? 0} / ${item.segmentsTotal}` : "—"],
        ["Écoulé", formatDuration(item.elapsedSeconds) || "—"],
      ];
    }

    if (item.origin === "library") {
      return [
        ["Parties", item.segmentsTotal ? `${item.segmentsTotal}` : "—"],
        ["Date", formatDate(item.createdAt)],
      ];
    }

    const doneMetrics = [
      ["Durée vidéo", item.duration ? formatDuration(item.duration) : "—"],
      ["Parties", item.segmentsTotal ? `${item.segmentsTotal}` : "—"],
      ["Temps total", formatDuration(item.elapsedSeconds) || "—"],
      ["Taille", formatSize(item.size)],
    ];
    if (item.encodeLabel) doneMetrics.unshift(["Traitement", item.encodeLabel]);
    return doneMetrics;
  }

  function cardInnerHtml(item) {
    const percent = Number.isFinite(item.percent) ? item.percent : null;
    const indeterminate = item.active && percent == null;
    const percentText =
      percent != null
        ? `${percent} %`
        : item.status === "error" || item.status === "cancelled"
          ? "—"
          : "…";
    const tone = item.status === "error" ? " is-error" : item.status === "done" ? " is-done" : "";
    const metaParts = [statusTag(item), `<span>${escapeHtml(formatDate(item.createdAt))}</span>`];
    if (item.workerName) {
      metaParts.push(`<span>Worker : ${escapeHtml(item.workerName)}</span>`);
    }
    if (item.queuePosition) {
      metaParts.push(
        `<span>File : n° ${escapeHtml(String(item.queuePosition))}${item.queueTotal ? ` / ${escapeHtml(String(item.queueTotal))}` : ""}</span>`
      );
    }
    if (item.encodeMode) {
      const short = item.encodeMode === "copy" ? (item.audioAction === "convert" ? "Vidéo copiée, son converti" : "Copié sans perte") : "Converti";
      metaParts.push(`<span title="${escapeHtml(item.encodeLabel || short)}">${escapeHtml(short)}</span>`);
    }
    if (item.duration) metaParts.push(`<span>${escapeHtml(formatDuration(item.duration))}</span>`);
    if (item.size && !item.localUpload) metaParts.push(`<span>${escapeHtml(formatSize(item.size))}</span>`);

    const metrics = metricsFor(item)
      .map(
        ([label, value]) =>
          `<div class="stat"><span class="stat-label">${escapeHtml(label)}</span><span class="stat-value">${escapeHtml(value)}</span></div>`
      )
      .join("");

    const errorHtml =
      item.error && item.status !== "cancelled"
        ? `<p class="status-error callout error">${escapeHtml(item.error)}</p>`
        : "";

    const playHtml = item.playerUrl
      ? `<div class="status-actions"><a class="btn secondary btn-sm" href="${escapeHtml(item.playerUrl)}" target="_blank" rel="noopener">Lire la vidéo</a></div>`
      : "";

    const barHtml =
      percent != null || indeterminate
        ? `<div class="progress-track"><div class="progress-fill${indeterminate ? " indeterminate" : ""}" style="width:${percent != null ? percent : 0}%"></div></div>`
        : "";

    return `
      <div class="status-top">
        <div class="status-title-wrap">
          <h3 class="status-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h3>
          <div class="status-meta">${metaParts.join("")}</div>
        </div>
        <div class="status-percent${tone}">${percentText}</div>
      </div>
      <div class="status-stage-block">
        <div class="status-stage-row">
          <span class="status-stage">${escapeHtml(item.stageLabel || "Traitement")}</span>
        </div>
        ${item.stageHint ? `<p class="status-stage-hint">${escapeHtml(item.stageHint)}</p>` : ""}
      </div>
      ${barHtml}
      <div class="stat-grid">${metrics}</div>
      ${errorHtml}
      ${playHtml}`;
  }

  function cardSignature(item) {
    return JSON.stringify([
      item.name,
      item.status,
      item.stage,
      item.stageLabel,
      item.workerName || null,
      item.stageHint,
      item.percent,
      item.segmentsUploaded,
      item.segmentsGenerated,
      item.segmentsTotal,
      item.queuePosition || null,
      item.queueTotal || null,
      item.segmentsEstimated,
      item.etaSeconds,
      item.elapsedSeconds,
      Math.round(item.speed || 0),
      item.uploadPercent,
      item.uploadSpeed ? Math.round(item.uploadSpeed / 1024) : null,
      item.downloadReceived,
      item.downloadTotal,
      item.downloadSpeed ? Math.round(item.downloadSpeed) : null,
      item.encodeMode || null,
      item.encodeLabel || null,
      item.error,
      item.playerUrl,
    ]);
  }

  function renderList(container, items) {
    const existing = new Map();
    for (const child of container.querySelectorAll(".status-card[data-id]")) {
      existing.set(child.dataset.id, child);
    }
    const keep = new Set();

    items.forEach((item, index) => {
      keep.add(item.id);
      let card = existing.get(item.id);
      const className = `status-card${item.active ? " is-active" : ""}${
        item.status === "error" ? " is-error" : ""
      }`;
      if (!card) {
        card = document.createElement("article");
        card.className = className;
        card.dataset.id = item.id;
      } else if (card.className !== className) {
        card.className = className;
      }
      const signature = cardSignature(item);
      if (card.dataset.sig !== signature) {
        card.dataset.sig = signature;
        card.innerHTML = cardInnerHtml(item);
      }
      const current = container.children[index];
      if (current !== card) container.insertBefore(card, current || null);
    });

    for (const [id, card] of existing) {
      if (!keep.has(id)) card.remove();
    }
  }

  function renderSkeleton() {
    if (skeletonEl.childElementCount > 0) return;
    skeletonEl.innerHTML = Array.from(
      { length: 2 },
      () => `
        <div class="status-card skeleton" aria-hidden="true">
          <div class="sk-line"></div>
          <div class="sk-line short"></div>
          <div class="sk-line tiny"></div>
        </div>`
    ).join("");
  }

  function render() {
    if (!state.loaded) {
      if (!state.loading) return;
      skeletonEl.hidden = false;
      renderSkeleton();
      return;
    }
    skeletonEl.hidden = true;

    const serverJobs = Array.isArray(state.jobs) ? state.jobs : [];
    const serverIds = new Set(serverJobs.map((job) => job.id));
    const localUploads = readLocalUploads(serverIds);
    const all = [...localUploads, ...serverJobs];

    const active = all
      .filter((item) => item.active)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const recent = all
      .filter((item) => !item.active)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    badge.hidden = active.length === 0;
    badge.textContent = active.length;

    if (all.length === 0) {
      emptyEl.hidden = false;
      activeWrap.hidden = true;
      recentWrap.hidden = true;
      activeEl.innerHTML = "";
      recentEl.innerHTML = "";
    } else {
      emptyEl.hidden = true;
      activeWrap.hidden = false;
      renderList(activeEl, active);
      noActiveEl.hidden = active.length > 0;
      activeEl.hidden = active.length === 0;
      activeCountEl.textContent =
        active.length > 0
          ? `${active.length} conversion${active.length > 1 ? "s" : ""} en cours`
          : "";

      recentWrap.hidden = recent.length === 0;
      if (recent.length > 0) {
        renderList(recentEl, recent);
        recentCountEl.textContent = `${recent.length} conversion${recent.length > 1 ? "s" : ""}`;
      }
    }

    renderBanner();
    renderLive();
  }

  function renderBanner() {
    if (!state.loaded) return;
    const warnings = Array.isArray(state.warnings) ? state.warnings : [];
    if (warnings.length > 0) {
      messageEl.textContent = warnings[0];
      messageEl.className = "callout warning";
      messageEl.hidden = false;
    } else {
      messageEl.hidden = true;
      messageEl.textContent = "";
    }
  }

  function renderLive() {
    if (state.lastUpdate) {
      liveText.textContent = `Mise à jour auto · ${timeFmt.format(new Date(state.lastUpdate))}`;
    }
    liveDot?.classList.remove("is-offline");
  }

  function showConnectionError() {
    skeletonEl.hidden = true;
    if (!state.loaded) {
      activeWrap.hidden = true;
      recentWrap.hidden = true;
      emptyEl.hidden = true;
    }
    messageEl.textContent = "Connexion au serveur perdue. Nouvelle tentative automatique…";
    messageEl.className = "callout error";
    messageEl.hidden = false;
    liveText.textContent = "Hors ligne — nouvelle tentative…";
    liveDot?.classList.add("is-offline");
  }

  // ---------- Sondage ----------

  async function fetchStatus({ manual = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!state.loaded) render();
    if (manual && refreshBtn) refreshBtn.disabled = true;
    try {
      const response = await fetch("/api/status", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      state.jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
      state.warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
      state.activeCount = Number(payload.activeCount) || 0;
      state.loaded = true;
      state.lastUpdate = Date.now();
      render();
    } catch {
      showConnectionError();
    } finally {
      state.loading = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  let pollTimer = null;
  function hasRunningWork() {
    if (state.activeCount > 0) return true;
    if (state.jobs.some((job) => job?.active)) return true;
    try {
      const now = Date.now();
      return Object.keys(localStorage).some((key) => {
        if (!key.startsWith(UPLOAD_PREFIX)) return false;
        const entry = JSON.parse(localStorage.getItem(key) || "null");
        return Boolean(entry) && now - (entry.updatedAt || entry.startedAt || 0) <= UPLOAD_STALE_MS;
      });
    } catch {
      return false;
    }
  }

  function schedule() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    // Onglet en arrière-plan : aucun sondage tant que la page est cachée.
    if (document.hidden) return;
    const running = hasRunningWork();
    if (running) idlePolls = 0;
    else idlePolls += 1;
    let delay;
    if (running) {
      delay = state.activeTab ? ACTIVE_POLL_MS : BACKGROUND_ACTIVE_POLL_MS;
    } else if (state.activeTab) {
      delay = idlePolls <= ACTIVE_IDLE_STEPS ? ACTIVE_IDLE_POLL_MS : IDLE_SLOW_POLL_MS;
    } else {
      delay = idlePolls <= 1 ? BACKGROUND_POLL_MS : IDLE_SLOW_POLL_MS;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      fetchStatus().finally(schedule);
    }, delay);
  }

  function refreshNow() {
    if (state.loading) return;
    idlePolls = 0;
    fetchStatus();
  }

  function init() {
    if (!activeEl) return;
    refreshBtn?.addEventListener("click", () => fetchStatus({ manual: true }));
    window.addEventListener("tkcdn:uploads", () => {
      if (state.loaded) render();
      else refreshNow();
    });
    window.addEventListener("storage", (event) => {
      if (event.key && event.key.startsWith(UPLOAD_PREFIX) && state.loaded) render();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        if (pollTimer) clearTimeout(pollTimer);
        pollTimer = null;
        return;
      }
      idlePolls = 0;
      refreshNow();
      schedule();
    });
    fetchStatus();
    schedule();
  }

  window.TkStatus = {
    init,
    activate() {
      if (state.activeTab) return;
      state.activeTab = true;
      refreshNow();
      schedule();
    },
    deactivate() {
      if (!state.activeTab) return;
      state.activeTab = false;
      idlePolls = 0;
      schedule();
    },
    refresh: refreshNow,
  };

  init();
})();
