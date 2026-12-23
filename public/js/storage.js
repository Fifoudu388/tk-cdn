// Onglet Stockage (administrateur) : occupation du disque du Dashboard,
// utilité de chaque élément et nettoyage sûr avec confirmation.
(() => {
  const $ = (id) => document.getElementById(id);

  const summaryEl = $("storageSummary");
  const groupsEl = $("storageGroups");
  const skeletonEl = $("storageSkeleton");
  const countEl = $("storageCount");
  const refreshBtn = $("storageRefresh");
  const cleanupBtn = $("storageCleanupBtn");
  const messageEl = $("storageMessage");

  const cleanupDialog = $("storageCleanupDialog");
  const cleanupText = $("storageCleanupText");
  const cleanupList = $("storageCleanupList");
  const cleanupError = $("storageCleanupError");
  const cleanupCancel = $("storageCleanupCancel");
  const cleanupOk = $("storageCleanupOk");

  const state = {
    enabled: false,
    activeTab: false,
    loaded: false,
    loading: false,
    cleaning: false,
    data: null,
    lastUpdated: null,
  };

  const AUTO_REFRESH_MS = 60_000;

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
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

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${Math.round(value)} o`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} Ko`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} Mo`;
    return `${(value / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  }

  function showMessage(text, kind = "info") {
    if (!messageEl) return;
    messageEl.textContent = text || "";
    messageEl.className = `callout ${kind}`;
    messageEl.hidden = !text;
  }

  const timeFmt = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  function removableEntries(data) {
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    const list = [];
    for (const group of groups) {
      for (const entry of Array.isArray(group.entries) ? group.entries : []) {
        if (entry.removable) list.push({ ...entry, groupLabel: group.label });
      }
    }
    return list;
  }

  function renderSummary(data) {
    if (!summaryEl) return;
    const totals = data?.totals || {};
    const disk = data?.disk || null;
    const limits = data?.limits || {};
    const diskLine = disk
      ? `Disque : ${formatBytes(disk.usedBytes)} utilisés sur ${formatBytes(disk.totalBytes)} (${formatBytes(disk.freeBytes)} libres).`
      : "Espace libre du disque indisponible.";
    const usagePercent = disk && disk.totalBytes > 0
      ? Math.max(0, Math.min(100, Math.round((disk.usedBytes / disk.totalBytes) * 100)))
      : 0;
    summaryEl.innerHTML = `
      <div class="storage-mode">
        <div>
          <p class="workers-mode-title">Stockage du Dashboard</p>
          <p class="muted">${escapeHtml(diskLine)}</p>
        </div>
        <div class="storage-stats">
          <div class="stat"><span class="stat-label">Dashboard</span><span class="stat-value">${escapeHtml(formatBytes(totals.usedBytes))}</span></div>
          <div class="stat"><span class="stat-label">Récupérable</span><span class="stat-value">${escapeHtml(formatBytes(totals.removableBytes))}</span></div>
          <div class="stat"><span class="stat-label">Protégé</span><span class="stat-value">${escapeHtml(formatBytes(totals.protectedBytes))}</span></div>
          <div class="stat"><span class="stat-label">Disque libre</span><span class="stat-value">${disk ? escapeHtml(formatBytes(disk.freeBytes)) : "—"}</span></div>
        </div>
      </div>
      <div class="storage-disk-bar" aria-hidden="true"><span style="width:${usagePercent}%"></span></div>
      <p class="workers-note">
        Limites Wispbyte : ${escapeHtml(formatBytes(limits.diskBytes || 0))} de disque et
        ${escapeHtml(formatBytes(limits.ramBytes || 0))} de RAM. Les médias prêts, les conversions en
        cours et les clés ne sont jamais supprimés.
      </p>`;
  }

  function entryRowHtml(entry) {
    const removable = Boolean(entry.removable);
    const files = Number(entry.files) > 1 ? ` · ${Number(entry.files)} fichiers` : "";
    return `
      <li class="storage-entry${removable ? " is-removable" : " is-protected"}">
        <div class="storage-entry-main">
          <div class="storage-entry-title">
            <span class="storage-entry-name">${escapeHtml(entry.name)}</span>
            <code class="storage-entry-path">${escapeHtml(entry.path)}</code>
          </div>
          <p class="storage-entry-purpose">${escapeHtml(entry.purpose)}${files ? escapeHtml(files) : ""}</p>
          ${removable && entry.impact ? `<p class="storage-entry-impact">Si supprimé : ${escapeHtml(entry.impact)}</p>` : ""}
        </div>
        <div class="storage-entry-side">
          <span class="storage-entry-size">${escapeHtml(formatBytes(entry.bytes))}</span>
          <span class="status-tag ${removable ? "warn" : "ok"}">${removable ? "Supprimable" : "Protégé"}</span>
        </div>
      </li>`;
  }

  function renderGroups(data) {
    if (!groupsEl) return;
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    const visible = groups.filter((group) => (group.entries || []).length > 0);
    if (visible.length === 0) {
      groupsEl.innerHTML = `<p class="muted">Aucun fichier dans le stockage du Dashboard.</p>`;
      return;
    }
    groupsEl.innerHTML = visible
      .map((group) => {
        const removable = Number(group.removableBytes) > 0
          ? ` · ${formatBytes(group.removableBytes)} récupérables`
          : "";
        return `
          <section class="card storage-group">
            <div class="card-head">
              <div>
                <h2>${escapeHtml(group.label)}</h2>
                <p class="muted">${escapeHtml(group.description || "")}</p>
              </div>
              <span class="storage-group-size">${escapeHtml(formatBytes(group.bytes))}${escapeHtml(removable)}</span>
            </div>
            <ul class="storage-entry-list">${(group.entries || []).map(entryRowHtml).join("")}</ul>
          </section>`;
      })
      .join("");
  }

  function render() {
    const data = state.data;
    if (!data) return;
    renderSummary(data);
    renderGroups(data);
    const totals = data.totals || {};
    const groups = Array.isArray(data.groups) ? data.groups : [];
    const files = groups.reduce(
      (sum, group) => sum + (group.entries || []).length,
      0
    );
    const updated = state.lastUpdated ? ` · actualisé à ${timeFmt.format(new Date(state.lastUpdated))}` : "";
    if (countEl) {
      countEl.textContent = `${files} élément${files > 1 ? "s" : ""} · ${formatBytes(totals.usedBytes)}${updated}`;
    }
    if (cleanupBtn) {
      cleanupBtn.disabled = !(Number(totals.removableBytes) > 0) || state.cleaning;
    }
  }

  function renderSkeleton() {
    if (!skeletonEl || skeletonEl.childElementCount > 0) return;
    skeletonEl.innerHTML = Array.from(
      { length: 2 },
      () => `<div class="worker-card skeleton" aria-hidden="true"><div class="sk-line"></div><div class="sk-line short"></div><div class="sk-line tiny"></div></div>`
    ).join("");
  }

  async function load({ silent = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!silent) {
      if (groupsEl) groupsEl.innerHTML = "";
      if (skeletonEl) skeletonEl.hidden = false;
      renderSkeleton();
    }
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const response = await fetch("/api/storage", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      state.data = payload;
      state.loaded = true;
      state.lastUpdated = Date.now();
      showMessage("");
      render();
    } catch (err) {
      if (!silent) showMessage(`Impossible de lire le stockage : ${err.message}`, "error");
    } finally {
      state.loading = false;
      if (skeletonEl) skeletonEl.hidden = true;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function openCleanupDialog() {
    if (!state.data || state.cleaning) return;
    const items = removableEntries(state.data);
    const total = items.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
    if (items.length === 0) {
      showMessage("Rien à supprimer : tout le stockage est utile ou protégé.", "info");
      return;
    }
    if (cleanupText) {
      cleanupText.textContent = `${items.length} élément${items.length > 1 ? "s" : ""} peuvent être supprimés pour libérer ${formatBytes(total)}. Vérifie la liste avant de confirmer.`;
    }
    if (cleanupList) {
      const shown = items.slice(0, 40);
      const more = items.length > shown.length ? `<li class="muted">… et ${items.length - shown.length} autres éléments</li>` : "";
      cleanupList.innerHTML =
        shown
          .map(
            (entry) =>
              `<li><span>${escapeHtml(entry.path)}</span><strong>${escapeHtml(formatBytes(entry.bytes))}</strong></li>`
          )
          .join("") + more;
    }
    if (cleanupError) {
      cleanupError.hidden = true;
      cleanupError.textContent = "";
    }
    cleanupDialog?.showModal();
  }

  async function runCleanup() {
    if (state.cleaning) return;
    state.cleaning = true;
    if (cleanupOk) {
      cleanupOk.disabled = true;
      cleanupOk.textContent = "Nettoyage…";
    }
    if (cleanupError) cleanupError.hidden = true;
    try {
      const response = await fetch("/api/storage/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      cleanupDialog?.close();
      const freed = Number(payload.freedBytes) || 0;
      const count = Number(payload.removedFiles) || (Array.isArray(payload.removed) ? payload.removed.length : 0);
      if (payload.report) {
        state.data = payload.report;
        state.lastUpdated = Date.now();
        render();
      } else {
        await load({ silent: true });
      }
      const skipped = Array.isArray(payload.skipped) ? payload.skipped.length : 0;
      const suffix = skipped > 0 ? ` (${skipped} élément(s) conservé(s) par précaution)` : "";
      showMessage(
        freed > 0
          ? `${formatBytes(freed)} libérés : ${count} élément${count > 1 ? "s" : ""} supprimé${count > 1 ? "s" : ""}${suffix}.`
          : `Aucun espace libéré${suffix}.`,
        freed > 0 ? "ok" : "info"
      );
      toast(
        freed > 0 ? `Stockage libéré : ${formatBytes(freed)}.` : "Rien à libérer pour le moment.",
        freed > 0 ? "ok" : "info"
      );
    } catch (err) {
      if (cleanupError) {
        cleanupError.textContent = `Nettoyage impossible : ${err.message}`;
        cleanupError.hidden = false;
      }
      toast(`Nettoyage impossible : ${err.message}`, "error");
    } finally {
      state.cleaning = false;
      if (cleanupOk) {
        cleanupOk.disabled = false;
        cleanupOk.textContent = "Libérer l'espace";
      }
      if (cleanupBtn) cleanupBtn.disabled = !(Number(state.data?.totals?.removableBytes) > 0);
    }
  }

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

  refreshBtn?.addEventListener("click", () => load().finally(schedule));
  cleanupBtn?.addEventListener("click", openCleanupDialog);
  cleanupCancel?.addEventListener("click", () => cleanupDialog?.close());
  cleanupDialog?.addEventListener("click", (event) => {
    if (event.target === cleanupDialog) cleanupDialog.close();
  });
  cleanupOk?.addEventListener("click", () => runCleanup());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.enabled && state.activeTab) load({ silent: true }).finally(schedule);
  });

  window.TkStorage = {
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
