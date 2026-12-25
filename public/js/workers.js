// Onglet Workers (administrateur) : liste les workers FFmpeg connectés, la
// file d'attente et permet de créer ou révoquer un worker avec son jeton.
(() => {
  const $ = (id) => document.getElementById(id);

  const summaryEl = $("workersSummary");
  const listEl = $("workersList");
  const skeletonEl = $("workersSkeleton");
  const countEl = $("workersCount");
  const badgeEl = $("workersBadge");
  const refreshBtn = $("workersRefresh");
  const updateAllBtn = $("workersUpdateAll");
  const dropboxBackupBtn = $("workersDropboxBackup");
  const dropboxRestoreBtn = $("workersDropboxRestore");
  const dropboxMessageEl = $("workersDropboxMessage");
  const telegramTestBtn = $("workersTelegramTest");
  const telegramMessageEl = $("workersTelegramMessage");
  const dropboxRestoreDialog = $("workerDropboxRestoreDialog");
  const dropboxRestoreCancel = $("workerDropboxRestoreCancel");
  const dropboxRestoreOk = $("workerDropboxRestoreOk");
  const messageEl = $("workerMessage");
  const form = $("workerForm");
  const nameInput = $("workerNameInput");
  const concurrencyInput = $("workerConcurrencyInput");
  const createBtn = $("workerCreateBtn");

  const tokenDialog = $("workerTokenDialog");
  const tokenIntro = $("workerTokenIntro");
  const tokenConfig = $("workerTokenConfig");
  const tokenCopy = $("workerTokenCopy");
  const tokenClose = $("workerTokenClose");

  const deleteDialog = $("workerDeleteDialog");
  const deleteText = $("workerDeleteText");
  const deleteCancel = $("workerDeleteCancel");
  const deleteOk = $("workerDeleteOk");

  const state = {
    enabled: false,
    activeTab: false,
    loaded: false,
    loading: false,
    data: null,
    lastUpdated: null,
    pendingDelete: null,
    deleting: false,
    dropboxBusy: false,
    priorityBusy: false,
  };

  // Rafraîchissement automatique de l'état des workers (statut, dernier
  // battement, jobs en cours) sans clic ni rechargement de la page.
  const AUTO_REFRESH_MS = 60_000;

  const timeFmt = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const dateTimeFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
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

  function toast(text, kind = "ok") {
    if (window.TkToast) return window.TkToast(text, kind);
    const el = $("toast");
    if (!el) return;
    el.textContent = text;
    el.dataset.kind = kind;
    el.hidden = false;
    setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }

  function showMessage(text) {
    messageEl.textContent = text || "";
    messageEl.hidden = !text;
  }

  const DROPBOX_NOT_CONFIGURED =
    "Dropbox n'est pas configuré sur le serveur : ajoute DROPBOX_APP_KEY, DROPBOX_APP_SECRET et DROPBOX_REFRESH_TOKEN dans les variables d'environnement, puis redémarre le serveur.";

  function showDropboxMessage(text, kind = "ok") {
    if (!dropboxMessageEl) return;
    dropboxMessageEl.textContent = text || "";
    dropboxMessageEl.className = `callout ${kind}`;
    dropboxMessageEl.dataset.kind = kind;
    dropboxMessageEl.hidden = !text;
  }

  function showTelegramMessage(text, kind = "ok") {
    if (!telegramMessageEl) return;
    telegramMessageEl.textContent = text || "";
    telegramMessageEl.className = `callout ${kind}`;
    telegramMessageEl.dataset.kind = kind;
    telegramMessageEl.hidden = !text;
  }

  async function sendTelegramTestMessage() {
    if (!telegramTestBtn || telegramTestBtn.disabled) return;
    telegramTestBtn.disabled = true;
    telegramTestBtn.textContent = "Envoi…";
    showTelegramMessage("Envoi du message de test sur Telegram…", "info");
    try {
      const response = await fetch("/api/settings/test-telegram", { method: "POST" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      showTelegramMessage("Message de test envoyé sur Telegram. Vérifie le chat Telegram.", "ok");
      toast("Message de test Telegram envoyé.", "ok");
    } catch (err) {
      showTelegramMessage(`Test Telegram impossible : ${err.message}`, "error");
      toast(`Test Telegram impossible : ${err.message}`, "error");
    } finally {
      telegramTestBtn.disabled = false;
      telegramTestBtn.textContent = "Envoyer un test";
    }
  }

  function formatDateTime(ms) {
    const date = ms ? new Date(ms) : new Date();
    return Number.isNaN(date.getTime()) ? dateTimeFmt.format(new Date()) : dateTimeFmt.format(date);
  }

  function setDropboxBusy(busy, active = "") {
    state.dropboxBusy = busy;
    if (dropboxBackupBtn) {
      dropboxBackupBtn.disabled = busy;
      dropboxBackupBtn.textContent = busy && active === "backup" ? "Envoi…" : "Tout envoyer";
    }
    if (dropboxRestoreBtn) {
      dropboxRestoreBtn.disabled = busy;
      dropboxRestoreBtn.textContent = busy && active === "restore" ? "Récupération…" : "Tout récupérer";
    }
    if (dropboxRestoreOk) {
      dropboxRestoreOk.disabled = busy;
      dropboxRestoreOk.textContent = busy && active === "restore" ? "Récupération…" : "Récupérer tout";
    }
  }

  async function sendAllToDropbox() {
    if (state.dropboxBusy) return;
    if (state.data && state.data.dropboxConfigured === false) {
      showDropboxMessage(DROPBOX_NOT_CONFIGURED, "error");
      toast("Tout envoyer impossible : Dropbox n'est pas configuré.", "error");
      return;
    }
    setDropboxBusy(true, "backup");
    showDropboxMessage("Envoi de tout l'état vers Dropbox en cours…", "info");
    try {
      const response = await fetch("/api/dropbox/backup", { method: "POST" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const info = payload.state && typeof payload.state === "object" ? payload.state : {};
      const summary = info.summary && typeof info.summary === "object" ? info.summary : {};
      const warnings = Array.isArray(info.warnings) ? info.warnings : [];
      const when = formatDateTime(info.uploadedAt);
      const filename = info.filename || "tkcdn-state.zip";
      const size = Number(info.size) > 0 ? ` (${Number(info.size)} octets)` : "";
      const counts = `${Number(summary.users) || 0} compte(s), ${Number(summary.folders) || 0} dossier(s), ${Number(summary.items) || 0} média(s), ${Number(summary.covers) || 0} couverture(s), ${Number(summary.jobs) || 0} contenu(s), ${Number(summary.workers) || 0} worker(s)`;
      const details = warnings.length > 0 ? `\n${warnings.join("\n")}` : "";
      showDropboxMessage(
        `Tout envoyé sur Dropbox le ${when} : ${counts}. Fichier ${filename}${size}.${details}`,
        warnings.length > 0 ? "warning" : "ok"
      );
      toast("Tout l'état envoyé sur Dropbox.", "ok");
    } catch (err) {
      showDropboxMessage(`Envoi impossible : ${err.message}`, "error");
      toast(`Envoi impossible : ${err.message}`, "error");
    } finally {
      setDropboxBusy(false);
    }
  }

  function openDropboxRestoreDialog() {
    if (state.dropboxBusy) return;
    if (state.data && state.data.dropboxConfigured === false) {
      showDropboxMessage(DROPBOX_NOT_CONFIGURED, "error");
      toast("Tout récupérer impossible : Dropbox n'est pas configuré.", "error");
      return;
    }
    dropboxRestoreDialog?.showModal();
  }

  async function restoreAllFromDropbox() {
    if (state.dropboxBusy) return;
    if (state.data && state.data.dropboxConfigured === false) {
      dropboxRestoreDialog?.close();
      showDropboxMessage(DROPBOX_NOT_CONFIGURED, "error");
      toast("Tout récupérer impossible : Dropbox n'est pas configuré.", "error");
      return;
    }
    dropboxRestoreDialog?.close();
    setDropboxBusy(true, "restore");
    showDropboxMessage("Récupération de tout l'état depuis Dropbox en cours…", "info");
    try {
      const response = await fetch("/api/contents/dropbox/restore", { method: "POST" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const recovered = Array.isArray(payload.recovered) ? payload.recovered : [];
      const skipped = Array.isArray(payload.skipped) ? payload.skipped : [];
      const failed = Array.isArray(payload.failed) ? payload.failed : [];
      const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
      const restored = payload.stateRestored && typeof payload.stateRestored === "object" ? payload.stateRestored : null;
      const total = Number(payload.total) || 0;
      const when = formatDateTime();
      const stateText = restored
        ? ` Comptes : ${Number(restored.users) || 0}, dossiers : ${Number(restored.folders) || 0}, médias : ${Number(restored.items) || 0}, couvertures : ${Number(restored.covers) || 0}, contenus : ${Number(restored.jobs) || 0}, workers : ${Number(restored.workers) || 0}.`
        : " Aucune sauvegarde d'état trouvée dans Dropbox.";
      const archivesText = ` Archives vidéo : ${recovered.length} récupérée(s), ${skipped.length} déjà présente(s), ${failed.length} en échec sur ${total}.`;
      const details = [];
      for (const failure of failed) {
        details.push(`Échec${failure.file ? ` (${failure.file})` : ""} : ${failure.error}`);
      }
      for (const warning of warnings) details.push(warning);
      const extra = details.length > 0 ? `\n${details.join("\n")}` : "";
      showDropboxMessage(
        `Tout récupéré depuis Dropbox le ${when}.${stateText}${archivesText}${extra}`,
        failed.length > 0 ? "error" : warnings.length > 0 || !restored ? "warning" : "ok"
      );
      if (failed.length > 0) {
        toast(`Récupération terminée avec ${failed.length} échec(s).`, "error");
      } else {
        toast("Tout l'état récupéré depuis Dropbox.", "ok");
      }
      window.TkStatus?.refresh?.();
      window.TkLibrary?.refreshIfLoaded?.();
      window.TkMedia?.refreshIfLoaded?.();
      window.TkContents?.refreshIfLoaded?.();
      await load({ silent: true });
    } catch (err) {
      showDropboxMessage(`Récupération impossible : ${err.message}`, "error");
      toast(`Récupération impossible : ${err.message}`, "error");
    } finally {
      setDropboxBusy(false);
    }
  }

  function pluralJobs(n) {
    return n > 1 ? `${n} jobs simultanés` : "1 job simultané";
  }

  function formatDate(ms) {
    if (!ms) return "jamais";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "jamais" : timeFmt.format(d);
  }

  function formatAge(lastSeen, now) {
    if (!lastSeen || !Number.isFinite(Number(now))) return "";
    const seconds = Math.max(0, Math.round((Number(now) - Number(lastSeen)) / 1000));
    if (seconds < 60) return `il y a ${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    return `il y a ${minutes} min`;
  }

  // Ordre de priorité affiché : la liste du serveur, complétée par les workers
  // externes présents mais pas encore classés. Le serveur principal est exclu.
  function currentPriorityOrder(data) {
    const workers = Array.isArray(data?.workers) ? data.workers : [];
    const external = workers.filter((worker) => worker.source !== "local").map((worker) => worker.id);
    const known = new Set(external);
    const order = [];
    for (const id of Array.isArray(data?.priority) ? data.priority : []) {
      if (known.has(id) && !order.includes(id)) order.push(id);
    }
    for (const id of external) {
      if (!order.includes(id)) order.push(id);
    }
    return order;
  }

  async function movePriority(action, id) {
    if (state.priorityBusy || !state.data) return;
    const order = currentPriorityOrder(state.data);
    const index = order.indexOf(id);
    if (index < 0) return;
    const next = order.slice();
    if (action === "priority-up" && index > 0) {
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
    } else if (action === "priority-down" && index < order.length - 1) {
      [next[index + 1], next[index]] = [next[index], next[index + 1]];
    } else if (action === "priority-preferred" && index > 0) {
      next.splice(index, 1);
      next.unshift(id);
    } else {
      return;
    }
    state.priorityBusy = true;
    try {
      const response = await fetch("/api/workers/priority", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order: next }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const target = (state.data.workers || []).find((worker) => worker.id === id);
      const label = target?.name || "Worker";
      toast(
        action === "priority-preferred"
          ? `« ${label} » est maintenant le worker préféré.`
          : action === "priority-up"
            ? `« ${label} » est monté dans l'ordre de priorité.`
            : `« ${label} » est descendu dans l'ordre de priorité.`,
        "ok"
      );
      await load({ silent: true });
    } catch (err) {
      showMessage(`Ordre de priorité non enregistré : ${err.message}`);
      toast(`Ordre de priorité impossible : ${err.message}`, "error");
    } finally {
      state.priorityBusy = false;
    }
  }

  function statusInfo(worker) {
    if (worker.status === "busy") {
      return { label: "En cours", className: "live" };
    }
    if (worker.status === "idle") {
      return { label: "Disponible", className: "ok" };
    }
    if (worker.status === "disabled") {
      return { label: "Désactivé", className: "warn" };
    }
    return { label: "Hors ligne", className: "warn" };
  }

  function sourceLabel(worker) {
    if (worker.source === "local") return "Ce serveur";
    if (worker.source === "env") return "Jeton partagé";
    return "Jeton dédié";
  }

  function renderSummary(data) {
    const distributed = data.mode === "distributed";
    const modeText = distributed
      ? "File distribuée active : les nouvelles vidéos sont mises en attente et prises par un worker disponible."
      : data.distributedSetting === "off"
        ? "File distribuée désactivée (WORKER_DISTRIBUTED=off) : le serveur convertit directement en flux."
        : "Mode direct : le serveur convertit en flux tant qu'aucun worker externe n'est connecté.";
    const queue = data.queue || { queued: 0, active: 0 };
    const envNote = data.envTokenConfigured
      ? " Un jeton partagé WORKER_TOKEN est aussi accepté sur le serveur."
      : "";
    const packageVersion = data.workerPackage?.version || "";
    summaryEl.innerHTML = `
      <div class="workers-mode ${distributed ? "is-distributed" : ""}">
        <div>
          <p class="workers-mode-title">${distributed ? "File distribuée" : "Conversion directe"}</p>
          <p class="muted">${escapeHtml(modeText)}</p>
        </div>
        <div class="workers-queue">
          <div class="stat"><span class="stat-label">En attente</span><span class="stat-value">${Number(queue.queued) || 0}</span></div>
          <div class="stat"><span class="stat-label">En cours</span><span class="stat-value">${Number(queue.active) || 0}</span></div>
          <div class="stat"><span class="stat-label">Délai worker</span><span class="stat-value">${escapeHtml(String(data.leaseSeconds || 30))} s</span></div>
          <div class="stat"><span class="stat-label">Essais max</span><span class="stat-value">${escapeHtml(String(data.maxAttempts || 3))}</span></div>
        </div>
      </div>
      <p class="workers-note">
        Le serveur principal garde les comptes, les médias, les clés et Dropbox. Un worker a besoin
        de <code>WORKER_SERVER_URL</code>, <code>WORKER_TOKEN</code> et de FFmpeg ; il reçoit la
        configuration TikTok du serveur.${escapeHtml(envNote)}${packageVersion ? ` Version du paquet worker : <code>${escapeHtml(packageVersion)}</code>.` : ""}
      </p>`;
  }

  function workerCardHtml(worker) {
    const info = statusInfo(worker);
    const priorityOrder = currentPriorityOrder(state.data);
    const priorityIndex = worker.source === "local" ? -1 : priorityOrder.indexOf(worker.id);
    const priorityRank = priorityIndex >= 0 ? priorityIndex + 1 : 0;
    const priorityBadge =
      worker.source === "local"
        ? ""
        : priorityRank === 1
          ? `<span class="worker-priority-tag is-preferred">Préféré</span>`
          : priorityRank > 0
            ? `<span class="worker-priority-tag">Priorité ${priorityRank}</span>`
            : "";
    const priorityControls =
      worker.source === "local"
        ? ""
        : `<div class="worker-priority-controls" role="group" aria-label="Ordre de priorité de ${escapeHtml(worker.name)}">
            <button type="button" class="btn ghost btn-sm" data-action="priority-up" data-id="${escapeHtml(worker.id)}" title="Monter dans l'ordre de priorité" aria-label="Monter ${escapeHtml(worker.name)}"${priorityRank <= 1 ? " disabled" : ""}>↑</button>
            <button type="button" class="btn ghost btn-sm" data-action="priority-down" data-id="${escapeHtml(worker.id)}" title="Descendre dans l'ordre de priorité" aria-label="Descendre ${escapeHtml(worker.name)}"${priorityRank === 0 || priorityRank >= priorityOrder.length ? " disabled" : ""}>↓</button>
            <button type="button" class="btn ghost btn-sm" data-action="priority-preferred" data-id="${escapeHtml(worker.id)}" title="Utiliser ce worker en premier"${priorityRank === 1 ? " disabled" : ""}>Préféré</button>
          </div>`;
    const activeJobs = Array.isArray(worker.activeJobs) ? worker.activeJobs : [];
    const jobsHtml =
      activeJobs.length > 0
        ? `<div class="worker-jobs">${activeJobs
            .map((job) => {
              const percent = Number.isFinite(job.percent) ? job.percent : null;
              return `<div class="worker-job">
                <div class="worker-job-top">
                  <span class="worker-job-name">${escapeHtml(job.name || job.id)}</span>
                  <span class="worker-job-percent">${percent != null ? `${percent} %` : "…"}</span>
                </div>
                <div class="worker-job-detail">${escapeHtml(job.stageLabel || job.stage || "Traitement")}</div>
                <div class="progress-track"><div class="progress-fill" style="width:${percent != null ? percent : 0}%"></div></div>
              </div>`;
            })
            .join("")}</div>`
        : `<p class="worker-idle">${worker.online ? "Aucun job en cours." : "Aucun contact récent avec le serveur."}</p>`;

    const latestVersion = state.data?.workerPackage?.version || "";
    const versionLabel =
      worker.source === "local"
        ? "Serveur"
        : worker.version
          ? `Version ${worker.version}${worker.updateAvailable && latestVersion ? ` (paquet ${latestVersion})` : ""}`
          : "Version inconnue";
    const updateControl =
      worker.source === "local"
        ? ""
        : worker.updateRequested
          ? `<span class="worker-update-pending">Mise à jour demandée</span>`
          : `<button type="button" class="btn ghost btn-sm" data-action="update" data-id="${escapeHtml(worker.id)}"${worker.version && !worker.updateAvailable ? " disabled" : ""}${
              worker.version ? "" : ' title="Ancienne version : lance « tk update » une fois sur la box"'
            }>Mettre à jour</button>`;

    const actions = worker.managed
      ? `<button type="button" class="btn danger btn-sm" data-action="delete" data-id="${escapeHtml(worker.id)}">Révoquer</button>`
      : worker.source === "env"
        ? `<span class="worker-hint-inline">Défini par <code>WORKER_TOKEN</code></span>`
        : "";

    const age = formatAge(worker.lastSeen, state.data?.now);
    const lastSeenText = worker.lastSeen
      ? `Dernier contact : ${formatDate(worker.lastSeen)}${age ? ` (${age})` : ""}`
      : "Jamais contacté";

    return `
      <article class="worker-card${worker.status === "busy" ? " is-busy" : ""}${worker.online ? "" : " is-offline"}">
        <div class="worker-head">
          <div class="worker-title-wrap">
            <div class="worker-name-row">
              <h3 class="worker-name">${escapeHtml(worker.name)}</h3>
              <span class="status-tag ${info.className}">${escapeHtml(info.label)}</span>
              <span class="worker-source">${escapeHtml(sourceLabel(worker))}</span>
              ${priorityBadge}
            </div>
            <div class="worker-meta">
              <span>${Number(worker.activeJobs?.length) || 0} / ${Number(worker.concurrency) || 1} ${Number(worker.concurrency) > 1 ? "jobs simultanés" : "job simultané"}</span>
              <span class="worker-version">${escapeHtml(versionLabel)}</span>
              <span>${escapeHtml(lastSeenText)}</span>
            </div>
          </div>
          <div class="worker-actions">${priorityControls}${updateControl}${actions}</div>
        </div>
        ${jobsHtml}
      </article>`;
  }

  function render() {
    const data = state.data;
    if (!data) return;
    renderSummary(data);
    const workers = Array.isArray(data.workers) ? data.workers : [];
    const online = workers.filter((worker) => worker.online && worker.status !== "disabled").length;
    const updated = state.lastUpdated
      ? ` · actualisé à ${timeFmt.format(new Date(state.lastUpdated))}`
      : "";
    countEl.textContent = `${workers.length} ${workers.length > 1 ? "workers" : "worker"} · ${online} en ligne${updated}`;
    if (badgeEl) {
      const busy = workers.filter((worker) => worker.status === "busy").length;
      badgeEl.hidden = busy === 0;
      badgeEl.textContent = String(busy);
    }
    listEl.innerHTML = workers.map(workerCardHtml).join("");
  }

  function renderSkeleton() {
    if (skeletonEl.childElementCount > 0) return;
    skeletonEl.innerHTML = Array.from(
      { length: 2 },
      () => `<div class="worker-card skeleton" aria-hidden="true"><div class="sk-line"></div><div class="sk-line short"></div><div class="sk-line tiny"></div></div>`
    ).join("");
  }

  async function load({ silent = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!silent) {
      listEl.innerHTML = "";
      skeletonEl.hidden = false;
      renderSkeleton();
    }
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const response = await fetch("/api/workers", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      state.data = payload;
      state.loaded = true;
      state.lastUpdated = Date.now();
      showMessage("");
      render();
    } catch (err) {
      if (!silent) showMessage(`Impossible de charger les workers : ${err.message}`);
    } finally {
      state.loading = false;
      skeletonEl.hidden = true;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  async function createWorker() {
    if (createBtn.disabled) return;
    const name = nameInput.value.trim();
    const concurrency = Math.max(1, Math.min(8, Math.round(Number(concurrencyInput.value) || 1)));
    if (!name) {
      showMessage("Donne un nom au worker.");
      nameInput.focus();
      return;
    }
    showMessage("");
    createBtn.disabled = true;
    const span = createBtn.querySelector("span");
    const previousLabel = span?.textContent;
    if (span) span.textContent = "Création…";
    try {
      const response = await fetch("/api/workers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, concurrency }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const serverUrl = window.location.origin || payload.serverUrl;
      const configText = [
        `WORKER_SERVER_URL=${serverUrl}`,
        `WORKER_TOKEN=${payload.token}`,
        `WORKER_NAME=${JSON.stringify(name)}`,
        `WORKER_CONCURRENCY=${concurrency}`,
      ].join("\n");
      tokenIntro.textContent = `Worker « ${name} » créé (${pluralJobs(concurrency)}). Commande de démarrage : node worker.js. Variables à copier sur le worker :`;
      tokenConfig.textContent = configText;
      tokenDialog.showModal();
      form.reset();
      concurrencyInput.value = "1";
      await load({ silent: true });
    } catch (err) {
      showMessage(`Création impossible : ${err.message}`);
    } finally {
      createBtn.disabled = false;
      if (span && previousLabel) span.textContent = previousLabel;
    }
  }

  async function requestUpdate(payload) {
    try {
      const response = await fetch("/api/workers/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Erreur HTTP ${response.status}`);
      const count = Array.isArray(data.workers) ? data.workers.length : 1;
      toast(
        payload.all
          ? `Mise à jour demandée pour ${count} worker(s).`
          : "Mise à jour demandée : appliquée au prochain contact du worker.",
        "ok"
      );
      await load({ silent: true });
    } catch (err) {
      showMessage(`Mise à jour impossible : ${err.message}`);
      toast(`Mise à jour impossible : ${err.message}`, "error");
    }
  }

  async function revokeWorker() {
    const worker = state.pendingDelete;
    if (!worker || state.deleting) return;
    state.deleting = true;
    deleteOk.disabled = true;
    deleteOk.textContent = "Révocation…";
    try {
      const response = await fetch(`/api/workers/${encodeURIComponent(worker.id)}`, {
        method: "DELETE",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      deleteDialog.close();
      state.pendingDelete = null;
      toast(`Worker « ${worker.name} » révoqué.`, "ok");
      await load({ silent: true });
    } catch (err) {
      deleteDialog.close();
      showMessage(`Révocation impossible : ${err.message}`);
      toast(`Révocation impossible : ${err.message}`, "error");
    } finally {
      state.deleting = false;
      deleteOk.disabled = false;
      deleteOk.textContent = "Révoquer le worker";
    }
  }

  // Sondage automatique toutes les 60 s (même onglet fermé, pour garder le
  // badge à jour) ; un rafraîchissement immédiat a lieu à l'ouverture de
  // l'onglet et quand la page redevient visible.
  let pollTimer = null;
  function schedule() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (!state.enabled) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!state.enabled) return;
      if (document.hidden) {
        schedule();
        return;
      }
      load({ silent: true }).finally(schedule);
    }, AUTO_REFRESH_MS);
  }

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    createWorker();
  });
  refreshBtn?.addEventListener("click", () => load().finally(schedule));
  updateAllBtn?.addEventListener("click", () => requestUpdate({ all: true }));
  dropboxBackupBtn?.addEventListener("click", () => sendAllToDropbox());
  telegramTestBtn?.addEventListener("click", () => sendTelegramTestMessage());
  dropboxRestoreBtn?.addEventListener("click", () => openDropboxRestoreDialog());
  dropboxRestoreCancel?.addEventListener("click", () => dropboxRestoreDialog?.close());
  dropboxRestoreDialog?.addEventListener("click", (event) => {
    if (event.target === dropboxRestoreDialog) dropboxRestoreDialog.close();
  });
  dropboxRestoreOk?.addEventListener("click", () => restoreAllFromDropbox());
  listEl?.addEventListener("click", (event) => {
    const priorityButton = event.target.closest(
      "[data-action='priority-up'], [data-action='priority-down'], [data-action='priority-preferred']"
    );
    if (priorityButton) {
      if (!priorityButton.disabled) movePriority(priorityButton.dataset.action, priorityButton.dataset.id);
      return;
    }
    const updateButton = event.target.closest("[data-action='update']");
    if (updateButton) {
      if (!updateButton.disabled) requestUpdate({ id: updateButton.dataset.id });
      return;
    }
    const button = event.target.closest("[data-action='delete']");
    if (!button) return;
    const workers = Array.isArray(state.data?.workers) ? state.data.workers : [];
    const worker = workers.find((entry) => entry.id === button.dataset.id);
    if (!worker) return;
    state.pendingDelete = worker;
    deleteText.textContent = `Le worker « ${worker.name} » ne pourra plus se connecter avec son jeton. Ses jobs en cours sont remis en file (ou en échec après le nombre maximal d'essais).`;
    deleteDialog.showModal();
  });
  deleteCancel?.addEventListener("click", () => deleteDialog.close());
  deleteDialog?.addEventListener("click", (event) => {
    if (event.target === deleteDialog) deleteDialog.close();
  });
  deleteOk?.addEventListener("click", () => revokeWorker());

  tokenClose?.addEventListener("click", () => tokenDialog.close());
  tokenDialog?.addEventListener("click", (event) => {
    if (event.target === tokenDialog) tokenDialog.close();
  });
  tokenCopy?.addEventListener("click", async () => {
    const text = tokenConfig.textContent || "";
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast("Configuration du worker copiée.", "ok");
    } catch {
      toast("Impossible de copier : sélectionne le texte manuellement.", "error");
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.enabled) load({ silent: true }).finally(schedule);
  });

  window.TkWorkers = {
    init() {
      if (state.enabled) return;
      state.enabled = true;
      load({ silent: state.loaded }).finally(schedule);
    },
    activate() {
      if (state.activeTab) return;
      state.activeTab = true;
      if (state.enabled) load({ silent: state.loaded }).finally(schedule);
    },
    deactivate() {
      state.activeTab = false;
    },
    refresh() {
      if (state.enabled) load({ silent: state.loaded }).finally(schedule);
    },
  };
})();
