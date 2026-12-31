// Onglet Contenus : liste les vidéos envoyées et permet de les gérer
// (lire, copier le lien, renommer, voir les fichiers, supprimer).
(() => {
  const $ = (id) => document.getElementById(id);

  const list = $("contentList");
  const skeleton = $("contentSkeleton");
  const empty = $("contentEmpty");
  const toolbar = $("contentToolbar");
  const selectAll = $("contentSelectAll");
  const countEl = $("contentCount");
  const refreshBtn = $("contentRefresh");
  const deleteBtn = $("contentDelete");
  const exportBtn = $("contentExport");
  const importBtn = $("contentImport");
  const importInput = $("contentImportInput");
  const recoverBtn = $("contentOnlineRecover");
  const dropboxStatusEl = $("dropboxStatus");
  const messageEl = $("contentMessage");
  const badge = $("contentsBadge");

  const dialog = $("contentDialog");
  const confirmTitle = $("contentConfirmTitle");
  const confirmText = $("contentConfirmText");
  const confirmList = $("contentConfirmList");
  const confirmOk = $("contentConfirmOk");
  const confirmCancel = $("contentConfirmCancel");

  const renameDialog = $("renameDialog");
  const renameForm = $("renameForm");
  const renameInput = $("renameInput");
  const renameCancel = $("renameCancel");
  const renameSubmit = $("renameSubmit");

  const state = {
    items: [],
    selected: new Set(),
    expanded: new Set(),
    loading: false,
    loaded: false,
    deleting: false,
    renamingId: null,
    dropboxConfigured: false,
    dropboxBackupIntervalMinutes: 30,
    user: null,
    isAdmin: false,
    recovering: false,
    libraryWaiting: false,
    libraryUpdatedAt: null,
    reloadQueued: false,
    fingerprint: "",
  };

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

  function toast(text, kind = "ok") {
    if (window.TkToast) return window.TkToast(text, kind);
    const el = $("toast");
    el.textContent = text;
    el.dataset.kind = kind;
    el.hidden = false;
    setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }

  function showMessage(text, kind = "error") {
    messageEl.textContent = text;
    messageEl.hidden = !text;
    messageEl.className = `callout ${kind}`;
  }

  function plural(n, word) {
    return `${n} ${word}${n > 1 ? "s" : ""}`;
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
  }

  function formatDate(ms) {
    if (!ms) return "Date inconnue";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "Date inconnue" : dateFmt.format(d);
  }

  function statusTag(item) {
    if (item.status === "done") return '<span class="status-tag ok">Prête</span>';
    if (item.status === "recovered") return '<span class="status-tag warn">Archive</span>';
    if (item.status === "error") return '<span class="status-tag err">Échec</span>';
    if (item.stage === "queued" || item.queuePosition) {
      return '<span class="status-tag live">En attente</span>';
    }
    return '<span class="status-tag live">En cours</span>';
  }

  const ICON = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7A.6.6 0 0 0 8 5.2Z" /></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1" /></svg>',
    pencil:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3ZM13.5 6.5l4 4" /></svg>',
    chevron:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>',
    check:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7" /></svg>',
    resume:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>',
    archive:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14" /></svg>',
    dropbox:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.9-8.9 6 6 0 0 1 11.6 1.4A3.8 3.8 0 0 1 17 18H7Zm5-3v-6m0 0-2.5 2.5M12 9l2.5 2.5" /></svg>',
  };

  function updateBackupNotice() {
    if (!dropboxStatusEl) return;
    dropboxStatusEl.hidden = false;
    if (recoverBtn) {
      recoverBtn.disabled = !state.dropboxConfigured || state.recovering || !state.isAdmin;
      recoverBtn.title = !state.dropboxConfigured
        ? "Sauvegarde en ligne non configurée sur le serveur."
        : !state.isAdmin
          ? "Récupération complète réservée à l'administrateur (comptes, dossiers et contenus de tous les comptes)"
          : "Restaurer l'état complet (comptes, dossiers, médias, couvertures) et les archives manquantes depuis la sauvegarde en ligne";
    }
    if (state.dropboxConfigured) {
      const minutes = Number(state.dropboxBackupIntervalMinutes) || 30;
      dropboxStatusEl.className = "archive-backup-status is-ok";
      dropboxStatusEl.innerHTML =
        `<strong>Sauvegarde en ligne active.</strong> Chaque contenu prêt est sauvegardé automatiquement, ainsi que l'état complet (comptes, dossiers, médias, corbeille, couvertures) après sa conversion puis toutes les ${escapeHtml(String(minutes))} min (rattrapage au démarrage). Un échec de sauvegarde ne change pas le statut du contenu.`;
    } else {
      dropboxStatusEl.className = "archive-backup-status is-warning";
      dropboxStatusEl.innerHTML =
        "<strong>Sauvegarde en ligne non configurée.</strong> Demande à l'administrateur de l'activer pour la sauvegarde automatique et la récupération. La conversion et la lecture fonctionnent sans sauvegarde en ligne.";
    }
  }

  function cardHtml(item) {
    const checked = state.selected.has(item.id);
    const expanded = state.expanded.has(item.id);
    const duration = formatDuration(item.duration);
    const size = formatSize(item.size);
    const segments = Array.isArray(item.segments) ? item.segments : null;
    const segCount = item.segmentsTotal || segments?.length || item.segmentsUploaded || 0;
    const missingImage = Number(item.segmentsWithoutImage) || 0;
    const canPlay = Boolean(item.playerUrl);
    const dropbox = item.dropbox && typeof item.dropbox === "object" ? item.dropbox : null;
    const dropboxSending = dropbox?.status === "sending";
    const dropboxSent = dropbox?.status === "sent";
    const dropboxOutdated = dropboxSent && Boolean(dropbox?.outdated);
    const dropboxFailed = dropbox?.status === "error";

    const actions = [];
    const resumeBlocked = item.origin === "local" && item.status === "error" && item.resumable === false;
    if (item.origin === "local" && item.status === "error") {
      const resumeIssue = item.resumeIssue || "les données nécessaires ne sont pas disponibles.";
      actions.push(
        `<button type="button" class="btn primary btn-sm" data-action="resume"${resumeBlocked ? ` disabled title="Reprise impossible : ${escapeHtml(resumeIssue)}"` : ' title="Finaliser ou relancer ce contenu"'}>${ICON.resume}<span>Reprendre</span></button>`
      );
    }
    if (canPlay) {
      actions.push(
        `<a class="btn secondary btn-sm" href="${escapeHtml(item.publicPlayerUrl || item.playerUrl)}" target="_blank" rel="noopener">${ICON.play}<span>Lire</span></a>`
      );
      actions.push(
        `<button type="button" class="btn ghost btn-sm" data-action="copy">${ICON.link}<span>Copier le lien public</span></button>`
      );
      if (item.m3u8Direct) {
        actions.push(
          `<button type="button" class="btn ghost btn-sm" data-action="copy-m3u8" title="Lien direct réservé à l'administrateur (application externe), valable 24 h">${ICON.link}<span>Copier le lien direct</span></button>`
        );
      }
    }
    if (item.origin === "local" && item.archivable) {
      actions.push(
        `<button type="button" class="btn ghost btn-sm" data-action="archive" title="Télécharger l'archive de sauvegarde (seul moyen de récupérer la vidéo si le disque ou le serveur est perdu)">${ICON.archive}<span>Archive</span></button>`
      );
      const dropboxLabel = dropboxSending
        ? "Sauvegarde…"
        : dropboxSent
          ? "Mettre à jour la sauvegarde"
          : "Sauvegarder en ligne";
      const dropboxTitle = !state.dropboxConfigured
        ? "Sauvegarde en ligne non configurée sur le serveur."
        : dropboxSent && dropbox?.path
          ? "Archive déjà sauvegardée en ligne"
          : "Enregistrer l'archive de sauvegarde en ligne";
      actions.push(
        `<button type="button" class="btn ghost btn-sm" data-action="dropbox" ${!state.dropboxConfigured || dropboxSending ? "disabled" : ""} title="${escapeHtml(dropboxTitle)}">${ICON.dropbox}<span>${dropboxLabel}</span></button>`
      );
    }
    if (item.origin === "local") {
      actions.push(
        `<button type="button" class="btn ghost btn-sm" data-action="rename">${ICON.pencil}<span>Renommer</span></button>`
      );
    }
    if (segCount > 0) {
      actions.push(
        `<button type="button" class="btn ghost btn-sm" data-action="segments" aria-expanded="${expanded}">${ICON.chevron}<span>${expanded ? "Masquer" : "Voir"} les fichiers (${segments ? segments.length : segCount})</span></button>`
      );
    }

    const segmentsHtml = expanded
      ? `<div class="content-segments">${
          segments
            ? segments
                .map((segment) => `<span class="segment-chip">${escapeHtml(segment.name)}</span>`)
                .join("")
            : '<span class="muted">Chargement des fichiers…</span>'
        }</div>`
      : "";

    const recoveredNote =
      item.origin === "library"
        ? '<p class="content-note">Fichiers de travail absents : parties récupérées depuis le stockage en ligne.</p>'
        : "";
    const missingImageNote =
      item.origin === "local" && missingImage > 0
        ? `<p class="content-note">${plural(missingImage, "partie")} introuvable${missingImage > 1 ? "s" : ""} sur le stockage : la lecture tente de les retrouver. Si elles restent introuvables, le lecteur indique ce qui manque.</p>`
        : "";
    const resumeBlockedNote = resumeBlocked
      ? `<p class="content-note content-resume-issue">Reprise impossible : ${escapeHtml(item.resumeIssue || "les données nécessaires ne sont pas disponibles.")}.</p>`
      : "";
    const diagnostic =
      item.diagnostic && typeof item.diagnostic === "object" ? item.diagnostic : null;
    const diagnosticDetails = diagnostic
      ? diagnostic.segmentsExpected
        ? `${escapeHtml(String(diagnostic.segmentsSent ?? 0))} / ${escapeHtml(String(diagnostic.segmentsExpected))} parties envoyées${
            diagnostic.percent != null ? ` (${escapeHtml(String(diagnostic.percent))} %)` : ""
          }`
        : diagnostic.segmentsSent
          ? `${escapeHtml(String(diagnostic.segmentsSent))} partie(s) envoyée(s)`
          : ""
      : "";
    const diagnosticNote =
      item.origin === "local" && item.status === "error" && diagnostic
        ? `<div class="content-note content-diagnostic"><strong>Diagnostic</strong> — échec ${escapeHtml(
            diagnostic.phaseLabel || "pendant le traitement"
          )}${diagnosticDetails ? ` : ${diagnosticDetails}` : ""}. ${escapeHtml(
            String(diagnostic.reason || "")
          )}. ${escapeHtml(String(diagnostic.action || ""))}</div>`
        : "";
    const queueNote =
      item.origin === "local" && item.status === "processing" && item.stage === "queued"
        ? `<p class="content-note">Vidéo en attente d'envoi dans la file du Dashboard${
            item.queuePosition
              ? ` : position n° ${escapeHtml(String(item.queuePosition))}${item.queueTotal ? ` sur ${escapeHtml(String(item.queueTotal))}` : ""}`
              : ""
          }. Elle part automatiquement dès que la précédente est prise en charge.</p>`
        : "";

    const dropboxNote = dropboxSent
      ? dropboxOutdated
        ? `<p class="content-note">Le contenu a changé depuis la dernière sauvegarde : l'archive sera renvoyée automatiquement (ou clique sur « Mettre à jour la sauvegarde »).</p>`
        : `<p class="content-note">Archive sauvegardée en ligne${dropbox.uploadedAt ? ` (${formatDate(dropbox.uploadedAt)})` : ""}.</p>`
      : dropboxSending
        ? '<p class="content-note">Enregistrement de la sauvegarde en ligne en cours…</p>'
        : dropboxFailed
          ? `<p class="content-error">Sauvegarde en ligne impossible : ${escapeHtml(dropbox.error || "réessaie plus tard.")}</p>`
          : "";

    return `
      <article class="content-card${checked ? " is-selected" : ""}" data-id="${escapeHtml(item.id)}">
        <label class="content-check" title="Sélectionner">
          <input class="content-check-input" type="checkbox" ${checked ? "checked" : ""} aria-label="Sélectionner ${escapeHtml(item.name)}" />
          <span class="content-check-ui" aria-hidden="true">${ICON.check}</span>
        </label>
        <div class="content-main">
          <div class="content-head">
            <h3 class="content-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</h3>
            <div class="content-meta">
              ${statusTag(item)}
              ${item.queuePosition ? `<span class="status-tag live" title="Position dans la file d'envoi">File n° ${escapeHtml(String(item.queuePosition))}${item.queueTotal ? ` / ${escapeHtml(String(item.queueTotal))}` : ""}</span>` : ""}
              ${item.encodeMode ? `<span class="status-tag ${item.encodeMode === "copy" ? "ok" : "warn"}" title="${escapeHtml(item.encodeLabel || (item.encodeMode === "copy" ? "Copié sans perte" : "Converti"))}">${escapeHtml(item.encodeMode === "copy" ? (item.audioAction === "convert" ? "Vidéo copiée, son converti" : "Copié sans perte") : "Converti")}</span>` : ""}
              ${missingImage > 0 ? `<span class="status-tag warn" title="Parties introuvables sur le stockage">${missingImage} introuvable${missingImage > 1 ? "s" : ""}</span>` : ""}
              ${dropboxSent ? `<span class="status-tag ${dropboxOutdated ? "warn" : "ok"}" title="${dropboxOutdated ? "Sauvegarde en ligne à mettre à jour" : "Archive sauvegardée en ligne"}">Sauvegarde</span>` : ""}
              ${dropboxSending ? '<span class="status-tag live">Sauvegarde…</span>' : ""}
              ${dropboxFailed ? '<span class="status-tag err" title="Échec de la sauvegarde en ligne">Sauvegarde</span>' : ""}
              <span>${formatDate(item.createdAt)}</span>
              ${duration ? `<span>${duration}</span>` : ""}
              ${size ? `<span>${escapeHtml(size)}</span>` : ""}
              <span>${plural(segCount, "partie")}</span>
            </div>
          </div>
          ${recoveredNote}
          ${queueNote}
          ${missingImageNote}
          ${item.error ? `<p class="content-error">${escapeHtml(item.error)}</p>` : ""}
          ${diagnosticNote}
          ${resumeBlockedNote}
          ${dropboxNote}
          <div class="content-actions">${actions.join("")}</div>
          ${segmentsHtml}
        </div>
      </article>`;
  }

  function updateSelectionUi() {
    const total = state.items.length;
    const count = state.selected.size;

    countEl.textContent =
      count > 0
        ? `${count} sélectionné${count > 1 ? "s" : ""} sur ${total}`
        : `${total} contenu${total > 1 ? "s" : ""}`;
    deleteBtn.disabled = count === 0 || state.deleting;
    deleteBtn.querySelector("span").textContent = state.deleting ? "Suppression…" : "Supprimer";

    const exportable = state.items.filter(
      (item) => state.selected.has(item.id) && item.origin === "local" && item.archivable
    ).length;
    exportBtn.disabled = exportable === 0;
    exportBtn.querySelector("span").textContent =
      exportable > 0 ? `Exporter (${exportable})` : "Exporter la sélection";

    selectAll.checked = total > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }

  let listPaintToken = 0;

  function paintCards(items) {
    const token = ++listPaintToken;
    const CHUNK = 40;
    list.innerHTML = items.slice(0, CHUNK).map(cardHtml).join("");
    if (items.length <= CHUNK) return;
    let index = CHUNK;
    const paintMore = () => {
      if (token !== listPaintToken) return;
      list.insertAdjacentHTML(
        "beforeend",
        items.slice(index, index + CHUNK).map(cardHtml).join("")
      );
      index += CHUNK;
      if (index < items.length) setTimeout(paintMore, 0);
    };
    setTimeout(paintMore, 0);
  }

  function render() {
    skeleton.hidden = true;
    const items = state.items;

    badge.hidden = items.length === 0;
    badge.textContent = items.length;

    empty.hidden = items.length !== 0;
    toolbar.hidden = items.length === 0;
    paintCards(items);
    updateSelectionUi();
  }

  function renderSkeleton() {
    skeleton.innerHTML = Array.from(
      { length: 3 },
      () => `
        <div class="content-card skeleton" aria-hidden="true">
          <div class="sk-line"></div>
          <div class="sk-line short"></div>
          <div class="sk-line tiny"></div>
        </div>`
    ).join("");
  }

  function hashText(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${value.length}:${(hash >>> 0).toString(16)}`;
  }

  // Un seul chargement à la fois : une demande arrivée pendant un chargement
  // est rejouée juste après au lieu de lancer une requête concurrente.
  function scheduleSilentReload() {
    if (state.loading) {
      state.reloadQueued = true;
      return;
    }
    load({ silent: true });
  }

  async function load({ silent = false } = {}) {
    if (state.loading) {
      state.reloadQueued = true;
      return;
    }
    state.loading = true;
    if (!silent) {
      showMessage("");
      empty.hidden = true;
      toolbar.hidden = true;
      listPaintToken += 1;
      list.innerHTML = "";
      skeleton.hidden = false;
      renderSkeleton();
      refreshBtn.disabled = true;
    }

    try {
      // Liste allégée : les fichiers sont chargés au clic sur « Voir les fichiers ».
      const response = await fetch("/api/contents?light=1");
      const text = await response.text();
      let payload = {};
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = {};
      }
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);

      const contents = Array.isArray(payload.contents) ? payload.contents : [];
      // Empreinte du contenu utile : si rien n'a changé, aucun rendu n'est
      // refait (pas de clignotement, sélection et fichiers ouverts gardés).
      const fingerprint = hashText(JSON.stringify([contents, payload.warning || null]));
      const changed = fingerprint !== state.fingerprint;
      if (changed) {
        state.items = contents;
        state.fingerprint = fingerprint;
      }
      state.dropboxConfigured = Boolean(payload.dropboxConfigured);
      state.dropboxBackupIntervalMinutes = Number(payload.dropboxBackupIntervalMinutes) || 30;
      state.user = payload.user || null;
      state.isAdmin = payload.user?.role === "admin";
      state.loaded = true;
      state.libraryUpdatedAt = payload.libraryUpdatedAt ?? null;
      updateBackupNotice();

      const existing = new Set(state.items.map((item) => item.id));
      state.selected = new Set([...state.selected].filter((id) => existing.has(id)));
      state.expanded = new Set([...state.expanded].filter((id) => existing.has(id)));

      // Les données en ligne sont lues en arrière-plan : le flux SSE prévient
      // dès qu'elle est prête (aucun sondage en boucle).
      const pending = Boolean(payload.libraryPending);
      if (pending) {
        state.libraryWaiting = true;
        window.TkLibrarySync?.setWaiting("contents", true);
      } else {
        if (state.libraryWaiting) window.TkLibrarySync?.setWaiting("contents", false);
        state.libraryWaiting = false;
      }

      // Rafraîchissement manuel : la liste a été vidée et le squelette
      // affiché, il faut donc toujours repeindre, même si rien n'a changé.
      if (changed || !silent) render();
      if (payload.warning) showMessage(payload.warning, "warning");
      else showMessage("");

      // Le flux a peut-être annoncé la fin de lecture pendant ce chargement.
      const known = window.TkLibrarySync?.getState?.();
      if (
        pending &&
        known &&
        known.libraryPending === false &&
        known.libraryUpdatedAt != null &&
        String(known.libraryUpdatedAt) !== String(state.libraryUpdatedAt)
      ) {
        scheduleSilentReload();
      }
    } catch (err) {
      if (silent && state.loaded) {
        // La liste reste à l'écran ; nouvel essai automatique à délai croissant.
        showMessage(`Mise à jour impossible : ${err.message}. Nouvelle tentative automatique…`, "warning");
      } else {
        skeleton.hidden = true;
        showMessage(`Impossible de charger les contenus : ${err.message}. Nouvelle tentative automatique…`);
      }
      state.libraryWaiting = true;
      window.TkLibrarySync?.setWaiting("contents", true);
      window.TkLibrarySync?.markFailure?.();
    } finally {
      state.loading = false;
      refreshBtn.disabled = false;
      if (state.reloadQueued) {
        state.reloadQueued = false;
        setTimeout(() => {
          if (state.loaded && !state.loading) load({ silent: true });
        }, 150);
      }
    }
  }

  // ---------- Sélection ----------

  list.addEventListener("change", (event) => {
    const checkbox = event.target;
    if (!checkbox.classList.contains("content-check-input")) return;
    const card = checkbox.closest(".content-card");
    const id = card?.dataset.id;
    if (!id) return;

    if (checkbox.checked) state.selected.add(id);
    else state.selected.delete(id);
    card.classList.toggle("is-selected", checkbox.checked);
    updateSelectionUi();
  });

  selectAll.addEventListener("change", () => {
    const all = selectAll.checked;
    state.selected = all ? new Set(state.items.map((item) => item.id)) : new Set();
    for (const card of list.querySelectorAll(".content-card")) {
      const checkbox = card.querySelector(".content-check-input");
      if (checkbox) checkbox.checked = all;
      card.classList.toggle("is-selected", all);
    }
    updateSelectionUi();
  });

  refreshBtn.addEventListener("click", () => {
    state.selected.clear();
    load();
  });

  // ---------- Actions sur une carte ----------

  async function copyText(url) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return;
    }
    const area = document.createElement("textarea");
    area.value = url;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }

  async function copyLink(item) {
    if (!item.publicPlayerUrl) {
      toast("Ce média n'a pas encore de lien public de lecture.", "error");
      return;
    }
    const url = new URL(item.publicPlayerUrl, window.location.origin).href;
    try {
      await copyText(url);
      toast("Lien public copié (lecture sans compte).", "ok");
    } catch {
      toast("Impossible de copier le lien.", "error");
    }
  }

  // Lien direct : demandé au serveur au clic (admin seulement), valable 24 h.
  async function copyM3u8Link(item, button) {
    if (!item.m3u8Direct || button.disabled) return;
    button.disabled = true;
    try {
      const response = await fetch(
        `/api/contents/${encodeURIComponent(item.id)}/direct-link`
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const url = new URL(payload.url, window.location.origin).href;
      await copyText(url);
      toast("Lien direct copié (valable 24 h).", "ok");
    } catch (err) {
      toast("Impossible de copier le lien pour le moment, réessaie plus tard.", "error");
    } finally {
      button.disabled = false;
    }
  }

  function openRename(item) {
    state.renamingId = item.id;
    renameInput.value = item.name;
    renameSubmit.disabled = false;
    renameSubmit.textContent = "Enregistrer";
    renameDialog.showModal();
    renameInput.focus();
    renameInput.select();
  }

  async function resumeContent(item, button) {
    if (button.disabled) return;
    button.disabled = true;
    const label = button.querySelector("span");
    if (label) label.textContent = "Reprise…";
    showMessage("");
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}/resume`, {
        method: "POST",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const text =
        payload.mode === "finalize"
          ? "Reprise : le média est finalisé sans renvoyer la vidéo."
          : payload.mode === "queued"
            ? "Reprise lancée : la conversion repart depuis la source conservée."
            : payload.mode === "restart"
              ? "Fichiers de travail absents : la conversion repart de zéro."
              : `Reprise lancée à partir de la partie ${payload.resumedFrom} sur ${payload.total}.`;
      toast(text, "ok");
      window.TkStatus?.refresh?.();
      state.selected.clear();
      load();
    } catch (err) {
      showMessage(`Reprise impossible : ${err.message}`);
      toast(`Reprise impossible : ${err.message}`, "error");
      button.disabled = false;
      if (label) label.textContent = "Reprendre";
    }
  }

  // ---------- Archives de sauvegarde ----------

  async function exportContents(ids, button) {
    if (!ids.length) return;
    const span = button?.querySelector("span");
    const previousLabel = span?.textContent;
    if (button) button.disabled = true;
    if (span) span.textContent = "Préparation…";
    showMessage("");
    try {
      const response = await fetch("/api/contents/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") || "";
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      let filename = match ? match[1] : "tk-cdn-archive.zip";
      try {
        filename = decodeURIComponent(filename);
      } catch {}
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(
        ids.length > 1 ? `Archive de ${ids.length} contenus téléchargée.` : "Archive téléchargée.",
        "ok"
      );
    } catch (err) {
      showMessage(`Export impossible : ${err.message}`);
      toast(`Export impossible : ${err.message}`, "error");
    } finally {
      if (button) button.disabled = false;
      if (span && previousLabel) span.textContent = previousLabel;
      updateSelectionUi();
    }
  }

  async function importArchive(file) {
    if (!file) return;
    showMessage("");
    const span = importBtn.querySelector("span");
    const previousLabel = span?.textContent;
    importBtn.disabled = true;
    if (span) span.textContent = "Import…";
    try {
      const body = new FormData();
      body.append("archive", file, file.name);
      const response = await fetch("/api/contents/import", { method: "POST", body });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const imported = Array.isArray(payload.imported) ? payload.imported : [];
      const failed = Array.isArray(payload.failed) ? payload.failed : [];
      const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
      state.selected.clear();
      await load();
      window.TkStatus?.refresh?.();
      window.TkMedia?.refreshIfLoaded?.();
      const parts = [];
      if (imported.length > 0) {
        parts.push(
          `${plural(imported.length, "contenu")} importé${imported.length > 1 ? "s" : ""} depuis l'archive.`
        );
      }
      if (failed.length > 0) parts.push(`${failed.length} en échec : ${failed[0].error}`);
      const summary = [...parts, ...warnings].join(" ");
      if (summary && (failed.length > 0 || warnings.length > 0)) {
        showMessage(summary, failed.length > 0 ? "error" : "warning");
      }
      toast(
        imported.length > 0
          ? `Archive importée : ${plural(imported.length, "contenu")}.`
          : "Aucun contenu importé.",
        imported.length > 0 ? "ok" : "error"
      );
    } catch (err) {
      showMessage(`Import impossible : ${err.message}`);
      toast(`Import impossible : ${err.message}`, "error");
    } finally {
      importInput.value = "";
      importBtn.disabled = false;
      if (span && previousLabel) span.textContent = previousLabel;
    }
  }

  async function sendToBackup(item) {
    if (!state.dropboxConfigured) {
      showMessage("La sauvegarde en ligne n'est pas configurée sur le serveur.");
      return;
    }
    item.dropbox = { ...(item.dropbox || {}), status: "sending", error: null };
    render();
    showMessage("");
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}/dropbox`, {
        method: "POST",
      });
      const payload = await response.json().catch(() => ({}));
      if (payload.dropbox) item.dropbox = payload.dropbox;
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      render();
      if (payload.stateWarning) {
        showMessage("Archive envoyée, mais la sauvegarde de l'état est incomplète.", "warning");
      }
      toast(
        payload.stateScheduled
          ? "Archive sauvegardée en ligne. Sauvegarde de l'état lancée en arrière-plan."
          : "Archive et état sauvegardés en ligne.",
        "ok"
      );
    } catch (err) {
      if (!item.dropbox || item.dropbox.status !== "error") {
        item.dropbox = { ...(item.dropbox || {}), status: "error", error: err.message };
      }
      render();
      showMessage("Impossible d'enregistrer la sauvegarde pour le moment, réessaie plus tard.");
      toast("Impossible d'enregistrer la sauvegarde pour le moment.", "error");
    }
  }

  // Récupération depuis la sauvegarde en ligne : liste les archives
  // absentes localement et les réimporte.
  async function recoverFromBackup() {
    if (!state.isAdmin) {
      showMessage("La récupération depuis la sauvegarde en ligne est réservée à l'administrateur.");
      return;
    }
    if (!state.dropboxConfigured) {
      showMessage("La sauvegarde en ligne n'est pas configurée sur le serveur.");
      return;
    }
    if (state.recovering) return;
    state.recovering = true;
    const span = recoverBtn?.querySelector("span");
    const previousLabel = span?.textContent;
    if (span) span.textContent = "Récupération…";
    updateBackupNotice();
    showMessage("");
    try {
      const response = await fetch("/api/contents/dropbox/restore", { method: "POST" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const recovered = Array.isArray(payload.recovered) ? payload.recovered : [];
      const skipped = Array.isArray(payload.skipped) ? payload.skipped : [];
      const failed = Array.isArray(payload.failed) ? payload.failed : [];
      const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
      const total = Number(payload.total) || 0;
      const restoredState = payload.stateRestored && typeof payload.stateRestored === "object" ? payload.stateRestored : null;
      state.selected.clear();
      await load();
      if (recovered.length > 0 || restoredState) {
        window.TkStatus?.refresh?.();
        window.TkMedia?.refreshIfLoaded?.();
      }
      if (total === 0 && !restoredState) {
        const text = "Aucune archive ni sauvegarde d'état trouvée en ligne.";
        showMessage(text, "warning");
        toast(text, "ok");
        return;
      }
      const stateSummary = restoredState
        ? ` État restauré : ${plural(Number(restoredState.users) || 0, "compte")}, ${plural(Number(restoredState.folders) || 0, "dossier")}, ${plural(Number(restoredState.items) || 0, "média")}, ${plural(Number(restoredState.covers) || 0, "couverture")}${Array.isArray(restoredState.coversMissing) && restoredState.coversMissing.length > 0 ? ` (${restoredState.coversMissing.length} couverture(s) signalée(s) indisponible(s))` : ""}.`
        : "";
      const summary = `${recovered.length} ${recovered.length > 1 ? "récupérées" : "récupérée"}, ${skipped.length} déjà ${skipped.length > 1 ? "présentes" : "présente"}, ${failed.length} ${failed.length > 1 ? "erreurs" : "erreur"} sur ${plural(total, "archive")} en ligne.${stateSummary}`;
      const details = [];
      for (const failure of failed) {
        details.push(`Échec${failure.file ? ` (${failure.file})` : ""} : ${failure.error}`);
      }
      for (const warning of warnings) details.push(warning);
      const fullText = details.length > 0 ? `${summary}\n${details.join("\n")}` : summary;
      showMessage(fullText, failed.length > 0 ? "error" : warnings.length > 0 ? "warning" : "ok");
      if (recovered.length > 0 && failed.length === 0) {
        toast(
          `${recovered.length} ${recovered.length > 1 ? "archives récupérées" : "archive récupérée"} depuis la sauvegarde en ligne.`,
          "ok"
        );
      } else if (!recovered.length && restoredState && failed.length === 0) {
        toast("Comptes, dossiers et médias restaurés depuis la sauvegarde en ligne.", "ok");
      } else if (recovered.length > 0) {
        toast(`${recovered.length} récupérée(s), ${failed.length} en échec.`, "error");
      } else if (failed.length > 0) {
        toast(`Aucune archive récupérée : ${failed.length} erreur(s).`, "error");
      } else {
        toast("Toutes les archives en ligne sont déjà présentes localement.", "ok");
      }
    } catch (err) {
      showMessage("Impossible de récupérer la sauvegarde pour le moment, réessaie plus tard.");
      toast("Impossible de récupérer la sauvegarde pour le moment.", "error");
    } finally {
      state.recovering = false;
      if (span && previousLabel) span.textContent = previousLabel;
      updateBackupNotice();
    }
  }

  recoverBtn?.addEventListener("click", () => recoverFromBackup());
  importBtn.addEventListener("click", () => importInput.click());
  importInput.addEventListener("change", () => {
    const file = importInput.files?.[0];
    if (file) importArchive(file);
  });

  exportBtn.addEventListener("click", () => {
    const ids = state.items
      .filter((item) => state.selected.has(item.id) && item.origin === "local" && item.archivable)
      .map((item) => item.id);
    if (ids.length === 0) {
      showMessage("Sélectionne au moins un contenu prêt à lire pour l'exporter.");
      return;
    }
    exportContents(ids, exportBtn);
  });

  async function loadSegments(item) {
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}/segments`);
      const payload = await response.json().catch(() => ({}));
      item.segments = response.ok && Array.isArray(payload.segments) ? payload.segments : [];
    } catch {
      item.segments = [];
    }
  }

  list.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const card = button.closest(".content-card");
    const item = state.items.find((entry) => entry.id === card?.dataset.id);
    if (!item) return;

    const action = button.dataset.action;
    if (action === "copy") {
      copyLink(item);
    } else if (action === "copy-m3u8") {
      copyM3u8Link(item, button);
    } else if (action === "resume") {
      resumeContent(item, button);
    } else if (action === "archive") {
      exportContents([item.id], button);
    } else if (action === "dropbox") {
      sendToBackup(item);
    } else if (action === "rename") {
      openRename(item);
    } else if (action === "segments") {
      if (state.expanded.has(item.id)) {
        state.expanded.delete(item.id);
        render();
      } else {
        state.expanded.add(item.id);
        render();
        if (!Array.isArray(item.segments)) {
          await loadSegments(item);
          if (state.expanded.has(item.id)) render();
        }
      }
    }
  });

  // ---------- Renommage ----------

  function closeRename() {
    state.renamingId = null;
    renameDialog.close();
  }

  renameCancel.addEventListener("click", closeRename);
  renameDialog.addEventListener("click", (event) => {
    if (event.target === renameDialog) closeRename();
  });

  renameForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = state.renamingId;
    if (!id) return;
    const name = renameInput.value.trim();
    if (!name) {
      toast("Le nom ne peut pas être vide.", "error");
      return;
    }

    renameSubmit.disabled = true;
    renameSubmit.textContent = "Enregistrement…";
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);

      const item = state.items.find((entry) => entry.id === id);
      if (item) item.name = payload.content?.name || name;
      renameDialog.close();
      state.renamingId = null;
      render();
      toast("Contenu renommé.", "ok");
    } catch (err) {
      toast(`Renommage impossible : ${err.message}`, "error");
      renameSubmit.disabled = false;
      renameSubmit.textContent = "Enregistrer";
    }
  });

  // ---------- Suppression ----------

  deleteBtn.addEventListener("click", () => {
    const chosen = state.items.filter((item) => state.selected.has(item.id));
    if (chosen.length === 0) return;

    confirmTitle.textContent =
      chosen.length === 1
        ? "Supprimer ce contenu ?"
        : `Supprimer ces ${chosen.length} contenus ?`;
    confirmText.textContent =
      "Les vidéos suivantes et tout ce qu'elles possèdent seront supprimés :";

    const shown = chosen.slice(0, 5);
    confirmList.innerHTML =
      shown.map((item) => `<li>${escapeHtml(item.name)}</li>`).join("") +
      (chosen.length > 5
        ? `<li class="more">et ${plural(chosen.length - 5, "autre")}…</li>`
        : "");

    confirmOk.disabled = false;
    confirmOk.textContent = "Supprimer définitivement";
    dialog.showModal();
  });

  confirmCancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  confirmOk.addEventListener("click", async () => {
    if (state.deleting) return;
    const ids = [...state.selected];
    if (ids.length === 0) return;

    state.deleting = true;
    confirmOk.disabled = true;
    confirmOk.textContent = "Suppression…";
    updateSelectionUi();

    const removed = [];
    const failures = [];

    try {
      for (const id of ids) {
        try {
          const response = await fetch(`/api/contents/${encodeURIComponent(id)}`, {
            method: "DELETE",
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) {
            failures.push(payload.error || `Erreur HTTP ${response.status}`);
          } else {
            removed.push(id);
          }
        } catch (err) {
          failures.push(err.message);
        }
      }

      const removedSet = new Set(removed);
      state.items = state.items.filter((item) => !removedSet.has(item.id));
      for (const id of removedSet) {
        state.selected.delete(id);
        state.expanded.delete(id);
      }
      dialog.close();
      render();


      if (failures.length === 0) {
        toast(`${plural(removed.length, "contenu")} supprimé${removed.length > 1 ? "s" : ""}.`, "ok");
      } else if (removed.length === 0) {
        showMessage(`Suppression impossible : ${failures[0]}`);
        toast("Aucun contenu supprimé.", "error");
      } else {
        showMessage(`${failures.length} suppression(s) ont échoué : ${failures[0]}`);
        toast(`${removed.length} supprimé(s), ${failures.length} en échec.`, "error");
      }
    } finally {
      state.deleting = false;
      confirmOk.disabled = false;
      confirmOk.textContent = "Supprimer définitivement";
      updateSelectionUi();
    }
  });

  // ---------- Point d'entrée ----------

  // Le flux SSE prévient quand les données en ligne sont prêtes : on relit la
  // liste une seule fois, silencieusement, seulement si elle a changé.
  window.TkLibrarySync?.subscribe((info) => {
    if (info.reason === "library") {
      const changed =
        state.loaded &&
        info.libraryUpdatedAt != null &&
        String(info.libraryUpdatedAt) !== String(state.libraryUpdatedAt ?? "");
      if (changed || (state.libraryWaiting && !info.libraryPending)) {
        scheduleSilentReload();
      }
    } else if (info.reason === "check") {
      if (state.libraryWaiting || (info.force && state.loaded)) scheduleSilentReload();
    }
  });

  window.TkContents = {
    init() {
      if (!state.loaded && !state.loading) load();
    },
    activate() {
      if (!state.loaded && !state.loading) load();
    },
    refreshIfLoaded() {
      if (!state.loaded) return;
      state.selected.clear();
      if (state.loading) {
        state.reloadQueued = true;
        return;
      }
      load();
    },
    onContentAdded() {
      state.selected.clear();
      load();
    },
  };
})();
