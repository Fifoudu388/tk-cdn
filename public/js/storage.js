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

  const legacySummaryEl = $("legacyCleanupSummary");
  const legacyMessageEl = $("legacyCleanupMessage");
  const legacyRefreshBtn = $("legacyCleanupRefresh");
  const legacyFullBtn = $("legacyCleanupFullBtn");
  const legacyLibraryBtn = $("legacyCleanupLibraryBtn");
  const legacyProgressEl = $("legacyCleanupProgress");
  const legacyBarEl = $("legacyCleanupBar");
  const legacyProgressTextEl = $("legacyCleanupProgressText");
  const legacyFailuresEl = $("legacyCleanupFailures");
  const legacyLogEl = $("legacyCleanupLog");
  const legacyLogEmptyEl = $("legacyCleanupLogEmpty");
  const legacyDialog = $("legacyCleanupDialog");
  const legacyDialogTitle = $("legacyCleanupDialogTitle");
  const legacyDialogText = $("legacyCleanupDialogText");
  const legacyDialogLoading = $("legacyCleanupDialogLoading");
  const legacyDialogList = $("legacyCleanupDialogList");
  const legacyDialogWarn = $("legacyCleanupDialogWarn");
  const legacyConfirmInput = $("legacyCleanupConfirmInput");
  const legacyDialogError = $("legacyCleanupDialogError");
  const legacyDialogCancel = $("legacyCleanupDialogCancel");
  const legacyDialogOk = $("legacyCleanupDialogOk");

  const archiveSummaryEl = $("archiveCleanupSummary");
  const archiveMessageEl = $("archiveCleanupMessage");
  const archiveRefreshBtn = $("archiveCleanupRefresh");
  const archiveBtn = $("archiveCleanupBtn");
  const archiveProgressEl = $("archiveCleanupProgress");
  const archiveBarEl = $("archiveCleanupBar");
  const archiveProgressTextEl = $("archiveCleanupProgressText");
  const archiveFailuresEl = $("archiveCleanupFailures");
  const archiveLogEl = $("archiveCleanupLog");
  const archiveLogEmptyEl = $("archiveCleanupLogEmpty");
  const archiveDialog = $("archiveCleanupDialog");
  const archiveDialogLoading = $("archiveCleanupDialogLoading");
  const archiveDialogList = $("archiveCleanupDialogList");
  const archiveConfirmInput = $("archiveCleanupConfirmInput");
  const archiveDialogError = $("archiveCleanupDialogError");
  const archiveDialogCancel = $("archiveCleanupDialogCancel");
  const archiveDialogRetry = $("archiveCleanupDialogRetry");
  const archiveDialogPlanB = $("archiveCleanupDialogPlanB");
  const archiveDialogOk = $("archiveCleanupDialogOk");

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

  // Appel JSON avec délai maximal : un serveur ou TikTok bloqué ne peut
  // jamais laisser un bouton désactivé indéfiniment.
  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 15_000));
    try {
      const response = await fetch(url, {
        ...options,
        cache: "no-store",
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      return payload;
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        throw new Error("Le serveur n'a pas répondu à temps. Réessaie dans un instant.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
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

  // ---------- Nettoyage des anciens médias (bascule ad-site) ----------

  const legacy = {
    inventory: null,
    inventoryLoading: false,
    state: null,
    submitting: false,
    pollTimer: null,
    pollLoading: false,
    dialogMode: null,
    dialogInventory: null,
    dialogLoading: false,
    dialogBlocker: null,
  };

  function legacyPhaseLabel(phase) {
    return (
      {
        preparing: "Préparation",
        inventory: "Inventaire",
        "listing-creative": "Lecture de la Creative Library TikTok Ads",
        "creative-delete": "Suppression dans la Creative Library TikTok Ads",
        "resolving-classic": "Recherche dans la bibliothèque TikTok classique",
        "classic-delete": "Suppression dans la bibliothèque TikTok classique",
        "local-delete": "Suppression des médias tk-cdn",
        done: "Terminé",
        error: "Erreur",
      }[phase] || phase || "En cours"
    );
  }

  function renderLegacySummary() {
    if (!legacySummaryEl) return;
    const inv = legacy.inventory;
    if (!inv) {
      legacySummaryEl.innerHTML = `<p class="muted">Inventaire local en cours…</p>`;
    } else {
      const counts = inv.counts || {};
      const creative = inv.creativeLibrary || {};
      let creativeText = "à lister";
      if (!creative.pending) {
        if (creative.available) creativeText = `${Number(creative.total) || 0} image${Number(creative.total) > 1 ? "s" : ""}`;
        else creativeText = creative.configured ? "indisponible" : "non configurée";
      }
      let html = `
        <div class="legacy-cleanup-stats">
          <div class="stat"><span class="stat-label">Anciens médias</span><span class="stat-value">${Number(counts.media) || 0}</span></div>
          <div class="stat"><span class="stat-label">Segments anciens</span><span class="stat-value">${Number(counts.segments) || 0}</span></div>
          <div class="stat"><span class="stat-label">Images anciennes</span><span class="stat-value">${Number(counts.images) || 0}</span></div>
          <div class="stat"><span class="stat-label">Creative Library Ads</span><span class="stat-value">${escapeHtml(creativeText)}</span></div>
          <div class="stat"><span class="stat-label">Protégés ad-site / en cours</span><span class="stat-value">${Number(counts.adsiteMedia) || 0} / ${Number(counts.activeMedia) || 0}</span></div>
        </div>`;
      if (creative.pending) {
        html += `<p class="muted" style="margin:0.55rem 0 0;font-size:0.78rem;">La Creative Library TikTok Ads sera lue lentement (pagination) à l'ouverture de la confirmation.</p>`;
      } else if (creative.available) {
        html += `<p class="muted" style="margin:0.55rem 0 0;font-size:0.78rem;">Images anciennes dans la Creative Library : <strong>${Number(creative.legacyMatches) || 0}</strong> · Images protégées ad-site ignorées : <strong>${Number(creative.protected) || 0}</strong> · Vidage de la Creative Library : <strong>${Number(creative.wipeTargets) || 0}</strong> image(s).</p>`;
      }
      legacySummaryEl.innerHTML = html;
    }
    if (legacyMessageEl) {
      const config = inv?.config || {};
      const creative = inv?.creativeLibrary || {};
      let message = "";
      if (inv && config.adsConfigured === false) {
        message = `Session Ads Manager non configurée (${(config.adsMissing || []).join(", ")}) : le nettoyage complet supprimera les anciens médias tk-cdn et la bibliothèque classique, mais pas les images de la Creative Library. Le vidage de la Creative Library est indisponible.`;
      } else if (inv && creative.error) {
        message = `Creative Library TikTok Ads : ${creative.error}`;
      }
      if (message) {
        legacyMessageEl.textContent = message;
        legacyMessageEl.className = "callout warning";
        legacyMessageEl.hidden = false;
      } else {
        legacyMessageEl.textContent = "";
        legacyMessageEl.hidden = true;
      }
    }
    updateLegacyButtons();
  }

  function updateLegacyButtons() {
    const inv = legacy.inventory;
    const running = Boolean(legacy.state?.running) || legacy.submitting;
    const busy = legacy.inventoryLoading || running;
    if (legacyRefreshBtn) legacyRefreshBtn.disabled = busy;
    const media = Number(inv?.counts?.media) || 0;
    const creativeMatches = inv?.creativeLibrary?.available
      ? Number(inv.creativeLibrary.legacyMatches) || 0
      : 0;
    if (legacyFullBtn) {
      legacyFullBtn.disabled = !inv || busy || (media === 0 && creativeMatches === 0);
    }
    if (legacyLibraryBtn) {
      const adsConfigured = Boolean(inv?.config?.adsConfigured);
      legacyLibraryBtn.disabled = !inv || busy || !adsConfigured;
      legacyLibraryBtn.title = adsConfigured
        ? "Supprimer toutes les images de la Creative Library TikTok Ads (sauf images ad-site protégées)"
        : "Session Ads Manager non configurée";
    }
  }

  function renderLegacyState() {
    const st = legacy.state;
    if (!st) {
      if (legacyProgressEl) legacyProgressEl.hidden = true;
      if (legacyLogEl) legacyLogEl.innerHTML = "";
      if (legacyLogEmptyEl) legacyLogEmptyEl.hidden = false;
      updateLegacyButtons();
      return;
    }
    const progress = st.progress || {};
    const hasReport = Boolean(st.running || st.result || st.error);
    if (legacyProgressEl) legacyProgressEl.hidden = !hasReport;
    if (hasReport) {
      let total = 0;
      let done = 0;
      if (st.mode === "library") {
        total = Number(progress.creativeTotal) || 0;
        done = (Number(progress.creativeDone) || 0) + (Number(progress.creativeFailed) || 0);
      } else {
        total =
          (Number(progress.mediaTotal) || 0) +
          (Number(progress.creativeTotal) || 0) +
          (Number(progress.classicTotal) || 0);
        done =
          (Number(progress.mediaDone) || 0) +
          (Number(progress.mediaFailed) || 0) +
          (Number(progress.creativeDone) || 0) +
          (Number(progress.creativeFailed) || 0) +
          (Number(progress.classicDone) || 0) +
          (Number(progress.classicFailed) || 0);
      }
      let percent = total > 0 ? Math.round(Math.min(1, done / total) * 100) : st.running ? 5 : 100;
      if (st.phase === "listing-creative") {
        const listed = Number(progress.creativeListed) || 0;
        const listTotal = progress.creativeListTotal;
        percent = listTotal > 0 ? Math.min(90, Math.round((listed / listTotal) * 90)) : 10;
      }
      if (legacyBarEl) legacyBarEl.style.width = `${percent}%`;
      const parts = [];
      if (st.running) parts.push(`En cours : ${legacyPhaseLabel(st.phase)}`);
      if (st.phase === "listing-creative" && st.running) {
        parts.push(
          `Lecture de la Creative Library : ${Number(progress.creativeListed) || 0} image(s) lue(s)${
            progress.creativeListTotal !== null && progress.creativeListTotal !== undefined
              ? ` sur ${Number(progress.creativeListTotal) || 0}`
              : ""
          }`
        );
      }
      if ((Number(progress.creativeTotal) || 0) > 0 || (Number(progress.creativeDone) || 0) > 0 || (Number(progress.creativeFailed) || 0) > 0) {
        parts.push(
          `Creative Library : ${Number(progress.creativeDone) || 0} image(s) supprimée(s) sur ${Number(progress.creativeTotal) || 0}${
            Number(progress.creativeFailed) ? ` · ${Number(progress.creativeFailed)} échec(s)` : ""
          }`
        );
      }
      if (st.mode === "full") {
        if ((Number(progress.mediaTotal) || 0) > 0) {
          parts.push(
            `Médias tk-cdn : ${Number(progress.mediaDone) || 0} supprimé(s) sur ${Number(progress.mediaTotal) || 0}${
              Number(progress.mediaFailed) ? ` · ${Number(progress.mediaFailed)} échec(s)` : ""
            }`
          );
        }
        if ((Number(progress.classicTotal) || 0) > 0) {
          parts.push(
            `Bibliothèque classique : ${Number(progress.classicDone) || 0} supprimée(s) sur ${Number(progress.classicTotal) || 0}${
              Number(progress.classicFailed) ? ` · ${Number(progress.classicFailed)} échec(s)` : ""
            }`
          );
        }
      }
      if (st.result?.summary) parts.push(st.result.summary);
      if (st.error) parts.push(`Erreur : ${st.error}`);
      if (legacyProgressTextEl) legacyProgressTextEl.textContent = parts.join(" · ");
      const failures = Array.isArray(st.result?.failures) ? st.result.failures : [];
      if (legacyFailuresEl) {
        if (failures.length > 0) {
          const lines = failures.slice(0, 6).map((failure) => {
            const label = failure.name || failure.id || failure.fileId || "élément";
            return `${label}${failure.error ? ` : ${failure.error}` : ""}`;
          });
          const more = (st.result.failuresTotal || failures.length) > lines.length
            ? ` … et ${(st.result.failuresTotal || failures.length) - lines.length} autre(s) échec(s).`
            : "";
          legacyFailuresEl.textContent = `Échecs : ${lines.join(" | ")}${more}`;
          legacyFailuresEl.hidden = false;
        } else {
          legacyFailuresEl.textContent = "";
          legacyFailuresEl.hidden = true;
        }
      }
    }
    const log = Array.isArray(st.log) ? st.log.slice(-200) : [];
    if (legacyLogEmptyEl) legacyLogEmptyEl.hidden = log.length > 0;
    if (legacyLogEl) {
      legacyLogEl.hidden = log.length === 0;
      legacyLogEl.innerHTML = log
        .map((line) => {
          const time = timeFmt.format(new Date(line.at || Date.now()));
          const levelClass = line.level === "warn" ? " is-warn" : line.level === "error" ? " is-error" : "";
          return `<li class="${levelClass.trim()}"><time>${escapeHtml(time)}</time><span>${escapeHtml(line.text || "")}</span></li>`;
        })
        .join("");
      if (log.length > 0) legacyLogEl.scrollTop = legacyLogEl.scrollHeight;
    }
    updateLegacyButtons();
  }

  async function loadLegacyInventory({ remote = false, silent = false } = {}) {
    if (legacy.inventoryLoading) return;
    legacy.inventoryLoading = true;
    updateLegacyButtons();
    try {
      const response = await fetch(`/api/legacy-cleanup/inventory${remote ? "" : "?remote=0"}`, {
        cache: "no-store",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      legacy.inventory = payload;
      renderLegacySummary();
    } catch (err) {
      if (!silent && legacyMessageEl) {
        legacyMessageEl.textContent = `Inventaire du nettoyage impossible : ${err.message}`;
        legacyMessageEl.className = "callout error";
        legacyMessageEl.hidden = false;
      }
    } finally {
      legacy.inventoryLoading = false;
      renderLegacySummary();
    }
  }

  function stopLegacyPolling() {
    if (legacy.pollTimer) clearInterval(legacy.pollTimer);
    legacy.pollTimer = null;
  }

  function startLegacyPolling() {
    if (legacy.pollTimer) return;
    legacy.pollTimer = setInterval(async () => {
      if (legacy.pollLoading) return;
      legacy.pollLoading = true;
      try {
        await loadLegacyState();
      } finally {
        legacy.pollLoading = false;
      }
    }, 1000);
  }

  async function loadLegacyState() {
    try {
      const response = await fetch("/api/legacy-cleanup/state", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const wasRunning = Boolean(legacy.state?.running);
      legacy.state = payload.state || null;
      renderLegacyState();
      if (legacy.state?.running) {
        startLegacyPolling();
      } else {
        stopLegacyPolling();
        if (wasRunning) {
          legacy.submitting = false;
          await load({ silent: true });
          await loadLegacyInventory({ remote: false, silent: true });
          const summary = legacy.state?.result?.summary || "";
          toast(summary ? `Nettoyage terminé : ${summary}` : "Nettoyage terminé.", legacy.state?.error ? "error" : "ok");
        }
      }
    } catch {
      // serveur momentanément injoignable : le prochain sondage réessaie
    }
  }

  function updateDialogConfirm() {
    const ready =
      !legacy.dialogLoading &&
      Boolean(legacy.dialogInventory) &&
      !legacy.dialogBlocker &&
      !legacy.submitting &&
      legacyConfirmInput?.value.trim() === "SUPPRIMER";
    if (legacyDialogOk) legacyDialogOk.disabled = !ready;
  }

  async function loadDialogInventory(mode) {
    legacy.dialogLoading = true;
    legacy.dialogBlocker = null;
    if (legacyDialogLoading) {
      legacyDialogLoading.hidden = false;
      legacyDialogLoading.textContent =
        mode === "library"
          ? "Lecture lente de la Creative Library TikTok Ads (pagination)…"
          : "Inventaire des médias et lecture lente de la Creative Library TikTok Ads…";
    }
    if (legacyDialogError) {
      legacyDialogError.hidden = true;
      legacyDialogError.textContent = "";
    }
    try {
      const response = await fetch("/api/legacy-cleanup/inventory", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      if (legacy.dialogMode !== mode) return;
      legacy.dialogInventory = payload;
      legacy.inventory = payload;
      renderLegacySummary();
      const counts = payload.counts || {};
      const creative = payload.creativeLibrary || {};
      const items = [];
      if (mode === "full") {
        items.push(`<li><span>Anciens médias tk-cdn à supprimer</span><strong>${Number(counts.media) || 0}</strong></li>`);
        items.push(`<li><span>Segments anciens (bibliothèque classique)</span><strong>${Number(counts.segments) || 0}</strong></li>`);
        items.push(`<li><span>Images anciennes (segments + couvertures)</span><strong>${Number(counts.images) || 0}</strong></li>`);
        if (creative.available) {
          items.push(`<li><span>Images correspondantes dans la Creative Library TikTok Ads</span><strong>${Number(creative.legacyMatches) || 0}</strong></li>`);
          items.push(`<li><span>Images ad-site protégées dans la Creative Library (ignorées)</span><strong>${Number(creative.protected) || 0}</strong></li>`);
        } else if (creative.error) {
          items.push(`<li><span>Creative Library TikTok Ads</span><strong>non lue</strong></li>`);
        }
        if (Number(counts.adsiteMedia) > 0) {
          items.push(`<li><span>Contenus ad-site et leurs images (jamais touchés)</span><strong>${Number(counts.adsiteMedia)}</strong></li>`);
        }
        if (Number(counts.activeMedia) > 0) {
          items.push(`<li><span>Conversions en cours protégées</span><strong>${Number(counts.activeMedia)}</strong></li>`);
        }
      } else {
        items.push(`<li><span>Images dans la Creative Library TikTok Ads</span><strong>${creative.available ? Number(creative.total) || 0 : "—"}</strong></li>`);
        items.push(`<li><span>Images ad-site / en cours protégées (ignorées)</span><strong>${creative.available ? Number(creative.protected) || 0 : "—"}</strong></li>`);
        items.push(`<li><span>Images à supprimer</span><strong>${creative.available ? Number(creative.wipeTargets) || 0 : "—"}</strong></li>`);
        items.push(`<li><span>Anciens médias tk-cdn (non modifiés)</span><strong>${Number(counts.media) || 0}</strong></li>`);
      }
      if (legacyDialogList) legacyDialogList.innerHTML = items.join("");

      if (mode === "full") {
        const hasWork = (Number(counts.media) || 0) > 0 || (creative.available && Number(creative.legacyMatches) > 0);
        if (!hasWork) {
          legacy.dialogBlocker = "Rien à nettoyer : aucun ancien média dans tk-cdn et aucune image correspondante dans la Creative Library.";
        } else if (!creative.available && creative.error && (Number(counts.media) || 0) > 0) {
          legacy.dialogBlocker = null;
          if (legacyDialogList) {
            legacyDialogList.insertAdjacentHTML(
              "beforeend",
              `<li><span>Attention : ${escapeHtml(creative.error)} La suppression des images de la Creative Library sera ignorée.</span><strong>—</strong></li>`
            );
          }
        }
      } else if (!creative.available) {
        legacy.dialogBlocker = creative.error || "Impossible de lire la Creative Library TikTok Ads.";
      } else if ((Number(creative.wipeTargets) || 0) === 0) {
        legacy.dialogBlocker = "Aucune image à supprimer dans la Creative Library (toutes protégées ou bibliothèque vide).";
      }
    } catch (err) {
      if (legacy.dialogMode !== mode) return;
      legacy.dialogInventory = null;
      legacy.dialogBlocker = `Inventaire impossible : ${err.message}`;
      if (legacyDialogList) legacyDialogList.innerHTML = "";
    } finally {
      if (legacy.dialogMode === mode) {
        legacy.dialogLoading = false;
        if (legacyDialogLoading) legacyDialogLoading.hidden = true;
        if (legacyDialogError) {
          if (legacy.dialogBlocker) {
            legacyDialogError.textContent = legacy.dialogBlocker;
            legacyDialogError.hidden = false;
          } else {
            legacyDialogError.hidden = true;
            legacyDialogError.textContent = "";
          }
        }
        updateDialogConfirm();
      }
    }
  }

  function openLegacyDialog(mode) {
    if (legacy.submitting || legacy.state?.running) return;
    legacy.dialogMode = mode;
    legacy.dialogInventory = null;
    legacy.dialogBlocker = null;
    legacy.dialogLoading = true;
    if (legacyDialogTitle) {
      legacyDialogTitle.textContent =
        mode === "full" ? "Tout nettoyer pour basculer ad-site ?" : "Vider la Creative Library TikTok Ads ?";
    }
    if (legacyDialogText) {
      legacyDialogText.textContent =
        mode === "full"
          ? "Vérifie ce qui sera supprimé. Les anciens contenus tk-cdn, leurs images TikTok classiques et leurs images correspondantes dans la Creative Library seront effacés. Les contenus ad-site et leurs images restent intacts."
          : "Toutes les images de la Creative Library TikTok Ads seront supprimées, sauf celles des contenus ad-site ou des conversions en cours. Aucun média tk-cdn et aucune image de la bibliothèque classique ne seront touchés.";
    }
    if (legacyDialogLoading) legacyDialogLoading.hidden = false;
    if (legacyDialogList) legacyDialogList.innerHTML = "";
    if (legacyDialogError) {
      legacyDialogError.hidden = true;
      legacyDialogError.textContent = "";
    }
    if (legacyConfirmInput) legacyConfirmInput.value = "";
    if (legacyDialogOk) {
      legacyDialogOk.disabled = true;
      legacyDialogOk.textContent = mode === "full" ? "Lancer le nettoyage complet" : "Vider la Creative Library";
    }
    if (legacyDialogWarn) {
      legacyDialogWarn.textContent =
        mode === "full"
          ? "Action définitive : les vidéos anciennes ne pourront plus être lues et les images supprimées ne seront pas récupérables. Tape SUPPRIMER pour confirmer."
          : "Action définitive : les images supprimées de la Creative Library ne seront pas récupérables. Tape SUPPRIMER pour confirmer.";
    }
    legacyDialog?.showModal();
    loadDialogInventory(mode);
  }

  async function submitLegacyDialog() {
    const mode = legacy.dialogMode;
    if (!mode || legacy.submitting || legacy.dialogLoading || !legacy.dialogInventory || legacy.dialogBlocker) return;
    if (legacyConfirmInput?.value.trim() !== "SUPPRIMER") {
      updateDialogConfirm();
      return;
    }
    legacy.submitting = true;
    updateLegacyButtons();
    updateDialogConfirm();
    if (legacyDialogError) {
      legacyDialogError.hidden = true;
      legacyDialogError.textContent = "";
    }
    const previousLabel = legacyDialogOk?.textContent || "";
    if (legacyDialogOk) {
      legacyDialogOk.disabled = true;
      legacyDialogOk.textContent = "Lancement…";
    }
    try {
      const response = await fetch("/api/legacy-cleanup/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, confirmation: legacyConfirmInput.value.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      legacy.state = payload.state || legacy.state;
      legacyDialog?.close();
      legacy.dialogMode = null;
      legacy.dialogInventory = null;
      renderLegacyState();
      startLegacyPolling();
      toast("Nettoyage lancé. Suivi de la progression dans Stockage.", "ok");
    } catch (err) {
      if (legacyDialogError) {
        legacyDialogError.textContent = `Nettoyage impossible : ${err.message}`;
        legacyDialogError.hidden = false;
      }
      toast(`Nettoyage impossible : ${err.message}`, "error");
      legacy.submitting = false;
      if (legacyDialogOk) legacyDialogOk.textContent = previousLabel;
      updateLegacyButtons();
      updateDialogConfirm();
    }
  }

  legacyRefreshBtn?.addEventListener("click", () => {
    loadLegacyState();
    loadLegacyInventory({ remote: false });
  });
  legacyFullBtn?.addEventListener("click", () => openLegacyDialog("full"));
  legacyLibraryBtn?.addEventListener("click", () => openLegacyDialog("library"));
  legacyDialogCancel?.addEventListener("click", () => {
    if (!legacy.submitting) legacyDialog?.close();
  });
  legacyDialog?.addEventListener("click", (event) => {
    if (event.target === legacyDialog && !legacy.submitting) legacyDialog.close();
  });
  legacyDialog?.addEventListener("close", () => {
    if (!legacy.submitting) {
      legacy.dialogMode = null;
      legacy.dialogInventory = null;
      legacy.dialogLoading = false;
    }
  });
  legacyConfirmInput?.addEventListener("input", updateDialogConfirm);
  legacyConfirmInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitLegacyDialog();
    }
  });
  legacyDialogOk?.addEventListener("click", () => submitLegacyDialog());

  // ---------- Nettoyage des archives restantes et purge Dropbox ----------

  // Délai maximal d'attente dans la fenêtre de confirmation : au-delà, on
  // arrête le sondage et on propose de réessayer ou le plan B (lecture courte).
  const ARCHIVE_DIALOG_MAX_WAIT_MS = 210_000;
  const archive = {
    inventory: null,
    inventoryLoading: false,
    inventoryError: null,
    state: null,
    submitting: false,
    pollTimer: null,
    pollLoading: false,
    dialogInventory: null,
    dialogLoading: false,
    dialogPending: false,
    dialogInFlight: false,
    dialogPollTimer: null,
    dialogBlocker: null,
    dialogFullError: null,
    dialogRetryAvailable: false,
    dialogPlanB: false,
    dialogPlanBTargets: 0,
    dialogWaitStartedAt: 0,
    dialogReadStartedAt: 0,
  };

  function archivePhaseLabel(phase) {
    return (
      {
        preparing: "Préparation",
        inventory: "Inventaire avant",
        "media-delete": "Suppression des archives TikTok, fiches et fichiers locaux",
        "dropbox-delete": "Purge des anciens médias dans Dropbox",
        "state-backup": "Reconstruction de tkcdn-state.zip",
        "after-inventory": "Inventaire après",
        done: "Terminé",
        error: "Erreur",
      }[phase] || phase || "En cours"
    );
  }

  function renderArchiveSummary() {
    if (!archiveSummaryEl) return;
    const inv = archive.inventory;
    if (!inv) {
      archiveSummaryEl.innerHTML = `<p class="muted">Inventaire local en cours…</p>`;
    } else {
      const counts = inv.counts || {};
      const dbx = inv.dropbox || {};
      const dbxText = dbx.pending
        ? "—"
        : !dbx.configured
          ? "non configuré"
          : dbx.available
            ? `${Number(counts.dropboxEntries) || 0} · ${formatBytes(counts.dropboxBytes || 0)}`
            : "indisponible";
      const stateText = dbx.pending
        ? "vérifiée à la confirmation"
        : !dbx.configured
          ? "non configurée"
          : dbx.stateBackup?.present
            ? "protégée"
            : "absente";
      archiveSummaryEl.innerHTML = `
        <div class="legacy-cleanup-stats">
          <div class="stat"><span class="stat-label">Archives / médias à supprimer</span><span class="stat-value">${Number(counts.media) || 0}</span></div>
          <div class="stat"><span class="stat-label">Images TikTok</span><span class="stat-value">${Number(counts.images) || 0}</span></div>
          <div class="stat"><span class="stat-label">Entrées Dropbox à purger</span><span class="stat-value">${escapeHtml(dbxText)}</span></div>
          <div class="stat"><span class="stat-label">Médias du tableau de bord protégés</span><span class="stat-value">${Number(counts.protectedJobs) || 0}</span></div>
          <div class="stat"><span class="stat-label">Sauvegarde tkcdn-state.zip</span><span class="stat-value">${escapeHtml(stateText)}</span></div>
        </div>`;
      if (Array.isArray(inv.media) && inv.media.length > 0) {
        const names = inv.media
          .slice(0, 8)
          .map((item) => `« ${escapeHtml(item.name)} » (${escapeHtml(item.id.slice(0, 8))})`)
          .join(", ");
        const more = inv.mediaTotal > 8 ? ` … et ${inv.mediaTotal - 8} autre(s)` : "";
        const suffix = inv.mediaTotal > inv.media.length ? ` (${inv.mediaTotal} au total)` : "";
        archiveSummaryEl.insertAdjacentHTML(
          "beforeend",
          `<p class="muted" style="margin:0.55rem 0 0;font-size:0.78rem;">Ciblés : ${names}${more}${suffix}.</p>`
        );
      }
      if (!dbx.pending && dbx.available && Number(counts.dropboxEntries) > 0) {
        const paths = (dbx.targets || [])
          .slice(0, 6)
          .map((item) => `<code>${escapeHtml(item.path)}</code>`)
          .join(", ");
        const more = counts.dropboxEntries > 6 ? ` … et ${counts.dropboxEntries - 6} autre(s)` : "";
        archiveSummaryEl.insertAdjacentHTML(
          "beforeend",
          `<p class="muted" style="margin:0.35rem 0 0;font-size:0.78rem;">Dropbox à purger : ${paths}${more}.</p>`
        );
      }
      if (Array.isArray(inv.protectedJobs) && inv.protectedJobs.length > 0) {
        const names = inv.protectedJobs
          .slice(0, 6)
          .map((job) => `« ${escapeHtml(job.name)} » (${escapeHtml(String(job.id || "").slice(0, 8))})`)
          .join(", ");
        const more = inv.protectedJobCount > inv.protectedJobs.length
          ? ` … et ${inv.protectedJobCount - inv.protectedJobs.length} autre(s)`
          : "";
        archiveSummaryEl.insertAdjacentHTML(
          "beforeend",
          `<p class="muted" style="margin:0.35rem 0 0;font-size:0.78rem;">Non ciblés (protégés) : ${names}${more}.</p>`
        );
      }
      if (inv.library && inv.library.source !== "full") {
        archiveSummaryEl.insertAdjacentHTML(
          "beforeend",
          `<p class="muted" style="margin:0.35rem 0 0;font-size:0.78rem;">Inventaire TikTok partiel (dernière lecture courte) : la lecture complète de toutes les pages est faite à l'ouverture de la confirmation.</p>`
        );
      }
    }
    if (archiveMessageEl) {
      const inv = archive.inventory;
      const lib = inv?.library || {};
      let message = "";
      let kind = "warning";
      if (archive.inventoryError) {
        message = `Inventaire des archives impossible : ${archive.inventoryError}${inv ? " Les compteurs affichés datent de la dernière lecture réussie." : ""} Clique sur « Actualiser l'inventaire » pour réessayer.`;
        kind = "error";
      } else if (inv) {
        const dbx = inv.dropbox || {};
        if (inv.config?.tiktokConfigured && (inv.libraryError || lib.error)) {
          message = `Bibliothèque TikTok indisponible : ${inv.libraryError || lib.error}. La confirmation sera bloquée tant que la lecture n'est pas rétablie.`;
        } else if (inv.config?.tiktokConfigured && lib.pending) {
          message = lib.source === "full"
            ? "Lecture complète de la bibliothèque TikTok en cours : les compteurs peuvent encore évoluer."
            : "Lecture de la bibliothèque TikTok en cours : les archives au-delà des 1 000 premières images sont comptées à l'ouverture de la confirmation.";
          kind = "info";
        } else if (dbx.pending) {
          message = "La liste Dropbox sera vérifiée à l'ouverture de la confirmation (lecture seule de /tk-cdn).";
          kind = "info";
        } else if (!inv.config?.dropboxConfigured) {
          message = "Dropbox non configuré : seule la suppression locale peut être lancée ; tkcdn-state.zip ne sera pas mis à jour.";
        } else if (!dbx.available && dbx.error) {
          message = `Dropbox indisponible : ${dbx.error} La confirmation sera bloquée tant que la lecture n'est pas rétablie.`;
          kind = "error";
        }
      }
      if (message) {
        archiveMessageEl.textContent = message;
        archiveMessageEl.className = `callout ${kind}`;
        archiveMessageEl.hidden = false;
      } else {
        archiveMessageEl.textContent = "";
        archiveMessageEl.hidden = true;
      }
    }
    updateArchiveButtons();
  }

  function updateArchiveButtons() {
    const inv = archive.inventory;
    const busy = archive.inventoryLoading || Boolean(archive.state?.running) || archive.submitting;
    if (archiveRefreshBtn) archiveRefreshBtn.disabled = busy;
    const media = Number(inv?.counts?.media) || 0;
    const dropboxPending = Boolean(inv?.dropbox?.pending);
    const dropboxTargets = Number(inv?.counts?.dropboxEntries) || 0;
    if (archiveBtn) archiveBtn.disabled = !inv || busy || (media === 0 && dropboxTargets === 0 && !dropboxPending);
  }

  function renderArchiveState() {
    const st = archive.state;
    if (!st) {
      if (archiveProgressEl) archiveProgressEl.hidden = true;
      if (archiveLogEl) archiveLogEl.innerHTML = "";
      if (archiveLogEmptyEl) archiveLogEmptyEl.hidden = false;
      updateArchiveButtons();
      return;
    }
    const progress = st.progress || {};
    const hasReport = Boolean(st.running || st.result || st.error);
    if (archiveProgressEl) archiveProgressEl.hidden = !hasReport;
    if (hasReport) {
      const total = (Number(progress.mediaTotal) || 0) + (Number(progress.dropboxEntriesTotal) || 0);
      const done =
        (Number(progress.mediaDone) || 0) +
        (Number(progress.mediaFailed) || 0) +
        (Number(progress.dropboxEntriesDone) || 0) +
        (Number(progress.dropboxEntriesFailed) || 0);
      const percent = total > 0 ? Math.round(Math.min(1, done / total) * 100) : st.running ? 5 : 100;
      if (archiveBarEl) archiveBarEl.style.width = `${percent}%`;
      const parts = [];
      if (st.running) parts.push(`En cours : ${archivePhaseLabel(st.phase)}`);
      if ((Number(progress.mediaTotal) || 0) > 0) {
        parts.push(
          `Médias / archives : ${Number(progress.mediaDone) || 0} sur ${Number(progress.mediaTotal) || 0}${
            Number(progress.mediaFailed) ? ` · ${Number(progress.mediaFailed)} échec(s)` : ""
          }`
        );
      }
      if ((Number(progress.imagesTotal) || 0) > 0) {
        parts.push(
          `Images TikTok : ${Number(progress.imagesDone) || 0} sur ${Number(progress.imagesTotal) || 0}${
            Number(progress.imagesFailed) ? ` · ${Number(progress.imagesFailed)} échec(s)` : ""
          }`
        );
      }
      if ((Number(progress.dropboxEntriesTotal) || 0) > 0) {
        parts.push(
          `Dropbox : ${Number(progress.dropboxEntriesDone) || 0} entrée(s) supprimée(s) sur ${Number(progress.dropboxEntriesTotal) || 0} (${Number(progress.dropboxFilesDeleted) || 0} fichier(s), ${formatBytes(progress.dropboxBytesDeleted || 0)})${
            Number(progress.dropboxEntriesFailed) ? ` · ${Number(progress.dropboxEntriesFailed)} échec(s)` : ""
          }`
        );
      }
      if (st.result?.summary) parts.push(st.result.summary);
      if (st.error) parts.push(`Erreur : ${st.error}`);
      if (archiveProgressTextEl) archiveProgressTextEl.textContent = parts.join(" · ");
      const failures = Array.isArray(st.result?.failures) ? st.result.failures : [];
      if (archiveFailuresEl) {
        if (failures.length > 0) {
          const lines = failures.slice(0, 6).map((failure) => {
            const label = failure.name || failure.path || failure.id || "élément";
            return `${label}${failure.error ? ` : ${failure.error}` : ""}`;
          });
          const more = (st.result.failuresTotal || failures.length) > lines.length
            ? ` … et ${(st.result.failuresTotal || failures.length) - lines.length} autre(s) échec(s).`
            : "";
          archiveFailuresEl.textContent = `Échecs : ${lines.join(" | ")}${more}`;
          archiveFailuresEl.hidden = false;
        } else {
          archiveFailuresEl.textContent = "";
          archiveFailuresEl.hidden = true;
        }
      }
    }
    const log = Array.isArray(st.log) ? st.log.slice(-200) : [];
    if (archiveLogEmptyEl) archiveLogEmptyEl.hidden = log.length > 0;
    if (archiveLogEl) {
      archiveLogEl.hidden = log.length === 0;
      archiveLogEl.innerHTML = log
        .map((line) => {
          const time = timeFmt.format(new Date(line.at || Date.now()));
          const levelClass = line.level === "warn" ? " is-warn" : line.level === "error" ? " is-error" : "";
          return `<li class="${levelClass.trim()}"><time>${escapeHtml(time)}</time><span>${escapeHtml(line.text || "")}</span></li>`;
        })
        .join("");
      if (log.length > 0) archiveLogEl.scrollTop = archiveLogEl.scrollHeight;
    }
    updateArchiveButtons();
  }

  async function loadArchiveInventory({ remote = false, fresh = false } = {}) {
    if (archive.inventoryLoading) return;
    archive.inventoryLoading = true;
    archive.inventoryError = null;
    updateArchiveButtons();
    try {
      const query = new URLSearchParams();
      if (!remote) query.set("remote", "0");
      if (fresh) query.set("fresh", "1");
      const payload = await fetchJsonWithTimeout(
        `/api/archive-cleanup/inventory${query.toString() ? `?${query}` : ""}`,
        {},
        12_000
      );
      archive.inventory = payload;
      archive.inventoryError = null;
      renderArchiveSummary();
    } catch (err) {
      archive.inventoryError = err?.message || "Erreur inconnue";
    } finally {
      archive.inventoryLoading = false;
      renderArchiveSummary();
    }
  }

  function stopArchivePolling() {
    if (archive.pollTimer) clearInterval(archive.pollTimer);
    archive.pollTimer = null;
  }

  function startArchivePolling() {
    if (archive.pollTimer) return;
    archive.pollTimer = setInterval(async () => {
      if (archive.pollLoading) return;
      archive.pollLoading = true;
      try {
        await loadArchiveState();
      } finally {
        archive.pollLoading = false;
      }
    }, 1000);
  }

  async function loadArchiveState() {
    try {
      const payload = await fetchJsonWithTimeout("/api/archive-cleanup/state", {}, 10_000);
      const wasRunning = Boolean(archive.state?.running);
      archive.state = payload.state || null;
      renderArchiveState();
      if (archive.state?.running) {
        startArchivePolling();
      } else {
        stopArchivePolling();
        if (wasRunning) {
          archive.submitting = false;
          await load({ silent: true });
          await loadArchiveInventory({ remote: false, silent: true });
          window.TkMedia?.refreshIfLoaded?.();
          const summary = archive.state?.result?.summary || "";
          toast(
            summary ? `Nettoyage des archives terminé : ${summary}` : "Nettoyage des archives terminé.",
            archive.state?.error || archive.state?.result?.failuresTotal ? "error" : "ok"
          );
        }
      }
    } catch {
      // serveur momentanément injoignable : le prochain sondage réessaie
    }
  }

  function updateArchiveDialogConfirm() {
    const ready =
      !archive.dialogLoading &&
      !archive.dialogPending &&
      Boolean(archive.dialogInventory) &&
      !archive.dialogBlocker &&
      !archive.submitting &&
      (archive.dialogPlanB || !archive.dialogFullError) &&
      archiveConfirmInput?.value.trim() === "SUPPRIMER";
    if (archiveDialogOk) {
      archiveDialogOk.disabled = !ready;
      archiveDialogOk.textContent = archive.dialogPlanB
        ? "Lancer le nettoyage (cibles confirmées)"
        : "Lancer le nettoyage";
    }
    const busy = archive.dialogLoading || archive.dialogPending || archive.submitting;
    if (archiveDialogRetry) {
      archiveDialogRetry.hidden = !archive.dialogRetryAvailable || archive.submitting;
      archiveDialogRetry.disabled = busy;
    }
    if (archiveDialogPlanB) {
      const canPlanB =
        archive.dialogRetryAvailable &&
        Number(archive.dialogPlanBTargets) > 0 &&
        !archive.dialogPlanB &&
        !archive.dialogBlocker;
      archiveDialogPlanB.hidden = !canPlanB || archive.submitting;
      archiveDialogPlanB.disabled = busy;
      archiveDialogPlanB.textContent = `Nettoyer les ${Number(archive.dialogPlanBTargets) || 0} cible(s) confirmée(s)`;
    }
  }

  function clearArchiveDialogPoll() {
    if (archive.dialogPollTimer) clearTimeout(archive.dialogPollTimer);
    archive.dialogPollTimer = null;
  }

  function archivePlanBAllowed(payload) {
    if (!payload?.config?.tiktokConfigured) return false;
    const lib = payload.library || {};
    const dbx = payload.dropbox || {};
    if (payload.config?.dropboxConfigured && !dbx.available && !dbx.pending) return false;
    return (
      Boolean(lib.loaded) &&
      lib.source !== "none" &&
      Number(payload.counts?.media) > 0 &&
      Array.isArray(payload.media) &&
      payload.media.length > 0
    );
  }

  function renderArchiveDialogErrorBox() {
    if (!archiveDialogError) return;
    if (archive.dialogPlanB) {
      archiveDialogError.className = "callout warning";
      archiveDialogError.textContent =
        `Plan B activé : seules les ${Number(archive.dialogPlanBTargets) || 0} cible(s) confirmée(s) par la lecture courte seront supprimées (liste ci-dessus). ` +
        "Les archives situées au-delà des 1 000 premières images TikTok ne seront pas traitées aujourd'hui, et les médias du tableau de bord restent protégés. " +
        "Tape SUPPRIMER puis clique sur le bouton pour lancer.";
      archiveDialogError.hidden = false;
      return;
    }
    archiveDialogError.className = "callout error";
    if (archive.dialogFullError) {
      const planB = Number(archive.dialogPlanBTargets) > 0;
      archiveDialogError.textContent =
        `${archive.dialogFullError} ` +
        (planB
          ? `Tu peux réessayer la lecture complète, ou lancer le nettoyage sur les ${Number(archive.dialogPlanBTargets)} cible(s) confirmée(s) par la lecture courte (liste ci-dessus). Les médias du tableau de bord restent protégés.`
          : "Clique sur « Réessayer la lecture complète » pour relancer. Aucune suppression n'a été lancée.");
      archiveDialogError.hidden = false;
      return;
    }
    if (archive.dialogBlocker) {
      archiveDialogError.textContent = archive.dialogBlocker;
      archiveDialogError.hidden = false;
      return;
    }
    archiveDialogError.textContent = "";
    archiveDialogError.hidden = true;
  }

  function failArchiveDialogWait(message) {
    clearArchiveDialogPoll();
    archive.dialogPending = false;
    archive.dialogLoading = false;
    archive.dialogWaitStartedAt = 0;
    archive.dialogReadStartedAt = 0;
    archive.dialogPlanB = false;
    archive.dialogFullError =
      message ||
      "La lecture complète de la bibliothèque TikTok n'a pas abouti dans le délai maximal (3 min 30). Aucune suppression n'a été lancée.";
    archive.dialogRetryAvailable = true;
    if (archiveDialogLoading) archiveDialogLoading.hidden = true;
    renderArchiveDialogErrorBox();
    updateArchiveDialogConfirm();
  }

  function scheduleArchiveDialogPoll() {
    clearArchiveDialogPoll();
    archive.dialogPollTimer = setTimeout(() => {
      archive.dialogPollTimer = null;
      if (!archiveDialog?.open) return;
      if (
        archive.dialogWaitStartedAt &&
        Date.now() - archive.dialogWaitStartedAt >= ARCHIVE_DIALOG_MAX_WAIT_MS
      ) {
        failArchiveDialogWait(
          "La lecture complète de la bibliothèque TikTok n'a pas abouti dans le délai maximal (3 min 30). Aucune suppression n'a été lancée."
        );
        return;
      }
      loadArchiveDialogInventory();
    }, 2500);
  }

  async function loadArchiveDialogInventory({ retry = false } = {}) {
    if (archive.dialogInFlight) return;
    archive.dialogInFlight = true;
    archive.dialogLoading = true;
    let stillPending = false;
    if (retry) {
      archive.dialogFullError = null;
      archive.dialogPlanB = false;
      archive.dialogRetryAvailable = false;
      archive.dialogBlocker = null;
      archive.dialogWaitStartedAt = 0;
      archive.dialogReadStartedAt = 0;
      clearArchiveDialogPoll();
      if (archiveDialogLoading) {
        archiveDialogLoading.hidden = false;
        archiveDialogLoading.textContent = "Nouvelle lecture complète de la bibliothèque TikTok en cours…";
      }
      if (archiveDialogError) {
        archiveDialogError.className = "callout error";
        archiveDialogError.hidden = true;
        archiveDialogError.textContent = "";
      }
    }
    if (archiveDialogLoading) {
      archiveDialogLoading.hidden = false;
      if (!archive.dialogPending) {
        archiveDialogLoading.textContent = "Inventaire des archives, de TikTok et de Dropbox (/tk-cdn)…";
      }
    }
    if (archiveDialogError && !retry && !archive.dialogPending && !archive.dialogFullError && !archive.dialogBlocker) {
      archiveDialogError.hidden = true;
      archiveDialogError.textContent = "";
    }
    updateArchiveDialogConfirm();
    try {
      const query = new URLSearchParams({ fresh: "1" });
      if (retry) query.set("retry", "1");
      const payload = await fetchJsonWithTimeout(
        `/api/archive-cleanup/inventory?${query.toString()}`,
        {},
        45_000
      );
      archive.dialogInventory = payload;
      archive.inventory = payload;
      renderArchiveSummary();
      const counts = payload.counts || {};
      const dbx = payload.dropbox || {};
      const lib = payload.library || {};
      const pending = Boolean(payload.config?.tiktokConfigured && lib.pending);
      archive.dialogPlanBTargets = archivePlanBAllowed(payload) ? Number(counts.media) || 0 : 0;
      const items = [];
      if (payload.config?.tiktokConfigured && (lib.source !== "full" || lib.pending || lib.error)) {
        const progressBits = [];
        if (Number(lib.pages) > 0) progressBits.push(`${Number(lib.pages)} page(s) lue(s)`);
        if (Number(lib.images) > 0) progressBits.push(`${Number(lib.images)} image(s) repérée(s)`);
        if (Number(lib.elapsedMs) > 0) progressBits.push(`${Math.round(Number(lib.elapsedMs) / 1000)} s écoulées`);
        items.push(`<li><span>Lecture complète de la bibliothèque TikTok (toutes les pages${progressBits.length ? ` · ${progressBits.join(", ")}` : ""})</span><strong>${pending ? "en cours…" : lib.error ? (lib.timedOut ? "délai dépassé" : "indisponible") : "prête"}</strong></li>`);
      }
      items.push(`<li><span>Archives / médias à supprimer (fiches, jobs, liens publics, fichiers locaux)</span><strong>${Number(counts.media) || 0}</strong></li>`);
      items.push(`<li><span>Images TikTok associées (segments et couvertures)</span><strong>${Number(counts.images) || 0}</strong></li>`);
      if (Array.isArray(payload.protectedJobs) && payload.protectedJobs.length > 0) {
        const names = payload.protectedJobs
          .slice(0, 8)
          .map((job) => `« ${escapeHtml(job.name)} » (${escapeHtml(String(job.id || "").slice(0, 8))})`)
          .join(", ");
        const more = payload.protectedJobCount > payload.protectedJobs.length
          ? ` … et ${payload.protectedJobCount - payload.protectedJobs.length} autre(s)`
          : "";
        items.push(`<li><span>Médias du tableau de bord protégés (non ciblés) : ${names}${more}</span><strong>${Number(counts.protectedJobs) || 0}</strong></li>`);
      }
      if (Array.isArray(payload.media)) {
        for (const target of payload.media.slice(0, 15)) {
          items.push(`<li><span><code>${escapeHtml(target.name)}</code> (${escapeHtml(String(target.id || "").slice(0, 8))})</span><strong>${Number(target.imageCount) || 0} image(s) TikTok</strong></li>`);
        }
        if (payload.mediaTotal > 15) {
          items.push(`<li><span>… et ${payload.mediaTotal - 15} autre(s) archive(s) ciblée(s)</span><strong>—</strong></li>`);
        }
      }
      if (dbx.available) {
        items.push(`<li><span>Entrées Dropbox à purger sous /tk-cdn</span><strong>${Number(counts.dropboxEntries) || 0} · ${escapeHtml(formatBytes(counts.dropboxBytes || 0))}</strong></li>`);
        items.push(`<li><span>Entrées Dropbox protégées (médias du tableau de bord + sauvegarde d'état)</span><strong>${Number(dbx.protectedCount) || 0}</strong></li>`);
        if (Number(dbx.ignoredCount) > 0) {
          items.push(`<li><span>Entrées Dropbox non reconnues (jamais touchées)</span><strong>${Number(dbx.ignoredCount) || 0}</strong></li>`);
        }
        items.push(`<li><span>Sauvegarde d'état tkcdn-state.zip</span><strong>${dbx.stateBackup?.present ? "conservée puis reconstruite" : "absente"}</strong></li>`);
        for (const entry of (dbx.targets || []).slice(0, 15)) {
          items.push(`<li><span><code>${escapeHtml(entry.path)}</code></span><strong>${entry.type === "folder" ? "dossier" : "fichier"} · ${escapeHtml(formatBytes(entry.bytes))}</strong></li>`);
        }
        if ((dbx.targets || []).length > 15) {
          items.push(`<li><span>… et ${(dbx.targets || []).length - 15} autre(s) entrée(s) Dropbox</span><strong>—</strong></li>`);
        }
      } else if (pending) {
        items.push(`<li><span>Dropbox</span><strong>vérifiée à la fin de la lecture TikTok ou au plan B</strong></li>`);
      } else if (payload.config?.dropboxConfigured) {
        items.push(`<li><span>Dropbox</span><strong>non lue</strong></li>`);
      } else {
        items.push(`<li><span>Dropbox</span><strong>non configuré (ignoré)</strong></li>`);
      }
      if (archiveDialogList) archiveDialogList.innerHTML = items.join("");

      if (pending) {
        stillPending = true;
        archive.dialogPending = true;
        archive.dialogLoading = true;
        archive.dialogBlocker = null;
        archive.dialogRetryAvailable = false;
        archive.dialogFullError = null;
        // Le délai maximal se base sur la lecture réellement en cours côté
        // serveur (startedAt/elapsedMs), pas sur l'ouverture de la fenêtre.
        const serverStartedAt = Number(lib.startedAt) || 0;
        if (serverStartedAt > 0 && serverStartedAt !== archive.dialogReadStartedAt) {
          archive.dialogReadStartedAt = serverStartedAt;
          archive.dialogWaitStartedAt = serverStartedAt;
        }
        if (!archive.dialogWaitStartedAt) {
          archive.dialogWaitStartedAt = Date.now();
          archive.dialogReadStartedAt = archive.dialogReadStartedAt || archive.dialogWaitStartedAt;
        }
        const waitedMs = Math.max(
          Date.now() - archive.dialogWaitStartedAt,
          Number(lib.elapsedMs) || 0
        );
        if (waitedMs >= ARCHIVE_DIALOG_MAX_WAIT_MS) {
          stillPending = false;
          failArchiveDialogWait(
            `La lecture complète de la bibliothèque TikTok n'a pas abouti dans le délai maximal (3 min 30 ; ${Number(lib.pages) || 0} page(s) lue(s), ${Number(lib.images) || 0} image(s)).`
          );
          return;
        }
        if (archiveDialogLoading) {
          archiveDialogLoading.hidden = false;
          const bits = [];
          if (Number(lib.pages) > 0) bits.push(`${Number(lib.pages)} page(s) lue(s)`);
          if (Number(lib.images) > 0) bits.push(`${Number(lib.images)} image(s) repérée(s)`);
          bits.push(`${Math.round(waitedMs / 1000)} s écoulées`);
          archiveDialogLoading.textContent = `Lecture complète de la bibliothèque TikTok en cours (${bits.join(", ")}) : la confirmation s'activera dès que l'inventaire sera complet, ou tu peux réessayer / utiliser le plan B en cas d'échec.`;
        }
        if (archiveDialogError) {
          archiveDialogError.hidden = true;
          archiveDialogError.textContent = "";
        }
        updateArchiveDialogConfirm();
        scheduleArchiveDialogPoll();
        return;
      }
      archive.dialogPending = false;
      archive.dialogLoading = false;
      archive.dialogWaitStartedAt = 0;
      archive.dialogReadStartedAt = 0;
      clearArchiveDialogPoll();
      archive.dialogRetryAvailable = false;
      archive.dialogBlocker = null;
      archive.dialogFullError = null;
      archive.dialogPlanB = false;
      const fullReady =
        !payload.config?.tiktokConfigured ||
        (Boolean(lib.full) && !lib.pending && !lib.error);
      if (!fullReady && payload.config?.tiktokConfigured) {
        if (payload.libraryError || lib.error) {
          const reason = payload.libraryError || lib.error;
          archive.dialogFullError = lib.timedOut
            ? `La lecture complète de la bibliothèque TikTok a dépassé le délai maximal (${Number(lib.pages) || 0} page(s) lue(s), ${Number(lib.images) || 0} image(s)).`
            : `Lecture complète de la bibliothèque TikTok impossible : ${reason}.`;
        } else {
          archive.dialogFullError =
            "La lecture complète de la bibliothèque TikTok n'a pas abouti. Tu peux réessayer, ou utiliser le plan B sur les cibles confirmées par la lecture courte.";
        }
        archive.dialogRetryAvailable = true;
      } else if (payload.config?.dropboxConfigured && !dbx.available) {
        archive.dialogBlocker = `Lecture Dropbox impossible : ${dbx.error || "erreur inconnue"}. Aucune suppression n'a été lancée.`;
        archive.dialogRetryAvailable = true;
      } else if ((Number(counts.media) || 0) === 0 && (Number(counts.dropboxEntries) || 0) === 0) {
        archive.dialogBlocker = "Rien à nettoyer : aucun média archivé restant et aucune entrée Dropbox à purger.";
      } else if (fullReady) {
        // Lecture complète prête (ou réutilisée) : la confirmation s'active
        // tout de suite et reste active tant que le champ contient SUPPRIMER.
        archive.dialogBlocker = null;
        archive.dialogFullError = null;
        archive.dialogRetryAvailable = false;
      }
      renderArchiveDialogErrorBox();
    } catch (err) {
      archive.dialogInventory = null;
      archive.dialogPending = false;
      archive.dialogLoading = false;
      archive.dialogWaitStartedAt = 0;
      archive.dialogReadStartedAt = 0;
      archive.dialogPlanB = false;
      clearArchiveDialogPoll();
      const timedOut = err?.name === "AbortError" || /délai|timeout|abort/i.test(String(err?.message || ""));
      archive.dialogFullError = timedOut
        ? "TikTok n'a pas répondu à temps (délai maximal de l'inventaire dépassé). Tu peux réessayer."
        : `Inventaire impossible : ${err?.message || "erreur inconnue"}. Tu peux réessayer.`;
      archive.dialogRetryAvailable = true;
      archive.dialogPlanBTargets = 0;
      archive.dialogBlocker = null;
      if (archiveDialogList) archiveDialogList.innerHTML = "";
      renderArchiveDialogErrorBox();
    } finally {
      archive.dialogInFlight = false;
      if (!stillPending) {
        archive.dialogLoading = false;
        if (archiveDialogLoading) archiveDialogLoading.hidden = true;
        renderArchiveDialogErrorBox();
      } else {
        archive.dialogLoading = true;
      }
      updateArchiveDialogConfirm();
    }
  }

  function openArchiveDialog() {
    if (archive.submitting || archive.state?.running) return;
    clearArchiveDialogPoll();
    archive.dialogInventory = null;
    archive.dialogBlocker = null;
    archive.dialogFullError = null;
    archive.dialogRetryAvailable = false;
    archive.dialogPlanB = false;
    archive.dialogPlanBTargets = 0;
    archive.dialogPending = false;
    archive.dialogLoading = true;
    archive.dialogWaitStartedAt = 0;
    archive.dialogReadStartedAt = 0;
    if (archiveDialogLoading) {
      archiveDialogLoading.hidden = false;
      archiveDialogLoading.textContent = "Inventaire des archives, de TikTok et de Dropbox (/tk-cdn)…";
    }
    if (archiveDialogList) archiveDialogList.innerHTML = "";
    if (archiveDialogError) {
      archiveDialogError.className = "callout error";
      archiveDialogError.hidden = true;
      archiveDialogError.textContent = "";
    }
    if (archiveConfirmInput) archiveConfirmInput.value = "";
    if (archiveDialogOk) {
      archiveDialogOk.disabled = true;
      archiveDialogOk.textContent = "Lancer le nettoyage";
    }
    updateArchiveDialogConfirm();
    archiveDialog?.showModal();
    loadArchiveDialogInventory();
  }

  async function submitArchiveDialog() {
    const fullReadBlocked = !archive.dialogPlanB && Boolean(archive.dialogFullError);
    if (
      archive.submitting ||
      archive.dialogLoading ||
      archive.dialogPending ||
      !archive.dialogInventory ||
      archive.dialogBlocker ||
      fullReadBlocked
    ) {
      return;
    }
    if (archiveConfirmInput?.value.trim() !== "SUPPRIMER") {
      updateArchiveDialogConfirm();
      return;
    }
    const planB = archive.dialogPlanB;
    archive.submitting = true;
    updateArchiveButtons();
    updateArchiveDialogConfirm();
    if (archiveDialogError) {
      archiveDialogError.className = "callout error";
      archiveDialogError.hidden = true;
      archiveDialogError.textContent = "";
    }
    if (archiveDialogOk) {
      archiveDialogOk.disabled = true;
      archiveDialogOk.textContent = "Lancement…";
    }
    try {
      const payload = await fetchJsonWithTimeout(
        "/api/archive-cleanup/start",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            confirmation: archiveConfirmInput.value.trim(),
            libraryMode: planB ? "snapshot" : "full",
          }),
        },
        15_000
      );
      archive.state = payload.state || archive.state;
      archiveDialog?.close();
      archive.dialogInventory = null;
      renderArchiveState();
      startArchivePolling();
      toast(
        planB
          ? "Nettoyage plan B (cibles confirmées) lancé. Suivi de la progression dans Stockage."
          : "Nettoyage des archives lancé. Suivi de la progression dans Stockage.",
        "ok"
      );
    } catch (err) {
      if (archiveDialogError) {
        archiveDialogError.className = "callout error";
        archiveDialogError.textContent = `Nettoyage impossible : ${err.message}`;
        archiveDialogError.hidden = false;
      }
      toast(`Nettoyage impossible : ${err.message}`, "error");
      archive.submitting = false;
      if (archiveDialogOk) archiveDialogOk.textContent = "Lancer le nettoyage";
      updateArchiveButtons();
      updateArchiveDialogConfirm();
    }
  }

  archiveRefreshBtn?.addEventListener("click", () => {
    loadArchiveState();
    loadArchiveInventory({ remote: false });
  });
  archiveBtn?.addEventListener("click", () => openArchiveDialog());
  archiveDialogCancel?.addEventListener("click", () => {
    if (!archive.submitting) archiveDialog?.close();
  });
  archiveDialogRetry?.addEventListener("click", () => {
    if (archive.dialogInFlight || archive.dialogPending || archive.submitting) return;
    archive.dialogRetryAvailable = false;
    archive.dialogPlanBTargets = 0;
    loadArchiveDialogInventory({ retry: true });
  });
  archiveDialogPlanB?.addEventListener("click", () => {
    if (archive.submitting || archive.dialogPending || !(Number(archive.dialogPlanBTargets) > 0)) return;
    archive.dialogPlanB = true;
    renderArchiveDialogErrorBox();
    updateArchiveDialogConfirm();
  });
  archiveDialog?.addEventListener("click", (event) => {
    if (event.target === archiveDialog && !archive.submitting) archiveDialog.close();
  });
  archiveDialog?.addEventListener("close", () => {
    if (!archive.submitting) {
      clearArchiveDialogPoll();
      archive.dialogInventory = null;
      archive.dialogLoading = false;
      archive.dialogPending = false;
      archive.dialogPlanB = false;
      archive.dialogFullError = null;
      archive.dialogBlocker = null;
      archive.dialogRetryAvailable = false;
      archive.dialogPlanBTargets = 0;
      archive.dialogWaitStartedAt = 0;
      archive.dialogReadStartedAt = 0;
      if (archiveDialogRetry) archiveDialogRetry.hidden = true;
      if (archiveDialogPlanB) archiveDialogPlanB.hidden = true;
    }
  });
  archiveConfirmInput?.addEventListener("input", updateArchiveDialogConfirm);
  archiveConfirmInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submitArchiveDialog();
    }
  });
  archiveDialogOk?.addEventListener("click", () => submitArchiveDialog());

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
      loadLegacyState();
      loadLegacyInventory({ remote: false, silent: true });
      loadArchiveState();
      loadArchiveInventory({ remote: false, silent: true });
    },
    activate() {
      if (state.activeTab) return;
      state.activeTab = true;
      if (state.enabled) {
        load({ silent: state.loaded }).finally(schedule);
        loadLegacyState();
        loadLegacyInventory({ remote: false, silent: true });
        loadArchiveState();
        loadArchiveInventory({ remote: false, silent: true });
      }
    },
    deactivate() {
      state.activeTab = false;
    },
    refresh() {
      if (state.enabled) {
        load({ silent: state.loaded }).finally(schedule);
        loadLegacyState();
        loadLegacyInventory({ remote: false, silent: true });
        loadArchiveState();
        loadArchiveInventory({ remote: false, silent: true });
      }
    },
  };
})();
