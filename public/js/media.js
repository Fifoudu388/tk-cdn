// Onglet Médias : espace personnel de rangement (dossiers, sous-dossiers),
// liste des médias, fiche média, déplacement et couverture.
(() => {
  const $ = (id) => document.getElementById(id);

  const panel = $("panel-media");
  const browser = $("mediaBrowser");
  const detail = $("mediaDetail");
  const messageEl = $("mediaMessage");
  const searchInput = $("mediaSearch");
  const sortSelect = $("mediaSort");
  const newFolderBtn = $("mediaNewFolder");
  const refreshBtn = $("mediaRefresh");
  const viewListBtn = $("mediaViewList");
  const viewGridBtn = $("mediaViewGrid");
  const badge = $("mediaBadge");

  const workspaceNameEl = $("mediaWorkspaceName");
  const workspaceStatsEl = $("mediaWorkspaceStats");
  const avatarEl = $("mediaAvatar");
  const breadcrumbEl = $("mediaBreadcrumb");
  const folderShareNotice = $("mediaFolderShareNotice");

  const upBtn = $("mediaUp");
  const listHead = $("mediaListHead");
  const listEl = $("mediaList");
  const emptyEl = $("mediaEmpty");
  const skeletonEl = $("mediaSkeleton");
  const selBar = $("mediaSelBar");

  const menuEl = $("mediaMenu");

  const nameDialog = $("mediaNameDialog");
  const nameForm = $("mediaNameForm");
  const nameTitle = $("mediaNameTitle");
  const nameLabel = $("mediaNameLabel");
  const nameInput = $("mediaNameInput");
  const nameCancel = $("mediaNameCancel");
  const nameSubmit = $("mediaNameSubmit");

  const moveDialog = $("mediaMoveDialog");
  const moveTitle = $("mediaMoveTitle");
  const moveText = $("mediaMoveText");
  const moveList = $("mediaMoveList");
  const moveError = $("mediaMoveError");
  const moveCancel = $("mediaMoveCancel");
  const moveOk = $("mediaMoveOk");

  const deleteFolderDialog = $("mediaDeleteFolderDialog");
  const deleteFolderTitle = $("mediaDeleteFolderTitle");
  const deleteFolderText = $("mediaDeleteFolderText");
  const deleteFolderChoices = $("mediaDeleteFolderChoices");
  const deleteFolderError = $("mediaDeleteFolderError");
  const deleteFolderCancel = $("mediaDeleteFolderCancel");
  const deleteFolderOk = $("mediaDeleteFolderOk");

  const deleteItemDialog = $("mediaDeleteItemDialog");
  const deleteItemTitle = $("mediaDeleteItemTitle");
  const deleteItemText = $("mediaDeleteItemText");
  const deleteItemError = $("mediaDeleteItemError");
  const deleteItemCancel = $("mediaDeleteItemCancel");
  const deleteItemOk = $("mediaDeleteItemOk");

  const coverDialog = $("mediaCoverDialog");
  const coverList = $("mediaCoverList");
  const coverDialogError = $("mediaCoverDialogError");
  const coverCancel = $("mediaCoverCancel");

  const folderShareDialog = $("mediaFolderShareDialog");
  const folderShareTitle = $("mediaFolderShareTitle");
  const folderShareStatus = $("mediaFolderShareStatus");
  const folderShareLinkBox = $("mediaFolderShareLinkBox");
  const folderShareInput = $("mediaFolderShareInput");
  const folderShareCopy = $("mediaFolderShareCopy");
  const folderShareError = $("mediaFolderShareError");
  const folderShareClose = $("mediaFolderShareClose");
  const folderShareEnable = $("mediaFolderShareEnable");
  const folderShareReset = $("mediaFolderShareReset");
  const folderShareDisable = $("mediaFolderShareDisable");

  const dateFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const dateTimeFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  const state = {
    folders: [],
    items: [],
    loaded: false,
    loading: false,
    username: "",
    userRole: "user",
    backupConfigured: false,
    backupIntervalMinutes: 30,
    currentFolderId: null, // null = racine, "unfiled", "trash" ou id de dossier
    selection: null, // { kind: "folder" | "item" | "special", id }
    openItemId: null,
    playingItemId: null,
    detailTab: "info",
    search: "",
    sort: "recent",
    view: "list",
    menuEntries: [],
    nameDialog: null,
    moveItemId: null,
    deleteFolderId: null,
    deleteItemId: null,
    coverItemId: null,
    shareFolderId: null,
    shareBusy: false,
    deleting: false,
    libraryWaiting: false,
    libraryUpdatedAt: null,
    reloadQueued: false,
    fingerprint: "",
  };

  try {
    const savedView = localStorage.getItem("tkcdn:mediaView");
    if (savedView === "grid" || savedView === "list") state.view = savedView;
  } catch {
    // stockage local indisponible
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function normalize(value) {
    return String(value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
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
    if (bytes < 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo`;
    }
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(".", ",")} Go`;
  }

  function formatDate(ms) {
    if (!ms) return "Date inconnue";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "Date inconnue" : dateFmt.format(d);
  }

  function formatDateTime(ms) {
    if (!ms) return "Date inconnue";
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "Date inconnue" : dateTimeFmt.format(d);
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

  function showMessage(text, kind = "error") {
    messageEl.textContent = text;
    messageEl.hidden = !text;
    messageEl.className = `callout ${kind}`;
  }

  const ICON = {
    folder:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z" /></svg>',
    folderOpen:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1H6.2a2 2 0 0 0-1.9 1.4L3 16V7.5Z" /><path d="m4.3 11.9a1 1 0 0 1 1-.8h15.4a1 1 0 0 1 1 1.2l-1.2 5.2a1 1 0 0 1-1 .8H5.1a2 2 0 0 1-1.9-1.4l1.1-5Z" /></svg>',
    inbox:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13.5 6.2 5.8A2 2 0 0 1 8.1 4.4h7.8a2 2 0 0 1 1.9 1.4L20 13.5" /><path d="M4 13.5h4.2l1.3 2.3h5l1.3-2.3H20v4.2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4.2Z" /></svg>',
    trash:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 12a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2l1-12M10 11v6M14 11v6" /></svg>',
    more:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>',
    play:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7A.6.6 0 0 0 8 5.2Z" /></svg>',
    playBig:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 5.15v13.7a.7.7 0 0 0 1.06.6l11.2-6.85a.7.7 0 0 0 0-1.2L10.06 4.55A.7.7 0 0 0 9 5.15Z" /></svg>',
    link:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1" /></svg>',
    share:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="2.6" /><circle cx="6" cy="12" r="2.6" /><circle cx="18" cy="19" r="2.6" /><path d="m8.4 10.7 7.2-4.2M8.4 13.3l7.2 4.2" /></svg>',
    pencil:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3ZM13.5 6.5l4 4" /></svg>',
    move:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z" /><path d="M12 10.5v5m0 0-2-2m2 2 2-2" /></svg>',
    backup:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 0 1-.9-8.9 6 6 0 0 1 11.6 1.4A3.8 3.8 0 0 1 17 18H7Zm5-3v-6m0 0-2.5 2.5M12 9l2.5 2.5" /></svg>',
    archive:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14" /></svg>',
    restore:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>',
    resume:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></svg>',
    info:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5h.01" /></svg>',
    image:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m21 15-5-5-9 9" /></svg>',
    upload:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V5m0 0 4 4m-4-4L8 9M5 19h14" /></svg>',
    film:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" /></svg>',
    chevron:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>',
    external:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8M11 5H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5" /></svg>',
  };

  // ---------- Statuts et libellés ----------

  function statusInfo(item) {
    if (item.status === "done") {
      return { key: "ready", label: "Prêt", hint: "Vidéo prête à lire" };
    }
    if (item.status === "error") {
      return { key: "error", label: "Échec", hint: item.error || "La conversion a échoué" };
    }
    if (item.status === "recovered") {
      return { key: "recovered", label: "Archive", hint: "Fichiers disponibles en ligne uniquement" };
    }
    if (item.status === "cancelled") {
      return { key: "error", label: "Annulée", hint: "Conversion annulée" };
    }
    return { key: "live", label: "En cours", hint: "Conversion en cours" };
  }

  function statusPill(item) {
    const info = statusInfo(item);
    return `<span class="media-status is-${info.key}"><span class="media-status-dot" aria-hidden="true"></span>${escapeHtml(info.label)}</span>`;
  }

  function segmentCount(item) {
    if (Number.isFinite(item.segmentsTotal) && item.segmentsTotal > 0) return item.segmentsTotal;
    if (Array.isArray(item.segments) && item.segments.length > 0) return item.segments.length;
    if (Number.isFinite(item.segmentsUploaded) && item.segmentsUploaded > 0) return item.segmentsUploaded;
    return 0;
  }

  function qualityLabel(item) {
    if (item.quality) return item.quality;
    if (item.resolution) return item.resolution;
    return "Vidéo";
  }

  function itemById(id) {
    return state.items.find((item) => item.id === id) || null;
  }

  function folderById(id) {
    return state.folders.find((folder) => folder.id === id) || null;
  }

  function descendantFolderIds(folderId) {
    const ids = new Set([folderId]);
    let added = true;
    while (added) {
      added = false;
      for (const folder of state.folders) {
        if (folder.parentId && ids.has(folder.parentId) && !ids.has(folder.id)) {
          ids.add(folder.id);
          added = true;
        }
      }
    }
    return ids;
  }

  function countFolderItems(folderId) {
    const ids = descendantFolderIds(folderId);
    return state.items.filter((item) => !item.trashedAt && item.folderId && ids.has(item.folderId)).length;
  }

  function folderPathLabel(folderId) {
    const names = [];
    const seen = new Set();
    let current = folderById(folderId);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      names.unshift(current.name);
      current = current.parentId ? folderById(current.parentId) : null;
    }
    return names.join(" › ");
  }

  function sortedFolders(folders) {
    return [...folders].sort((a, b) =>
      a.name.localeCompare(b.name, "fr", { sensitivity: "base", numeric: true })
    );
  }

  // ---------- Chargement et rendu ----------

  function showSkeleton() {
    skeletonEl.hidden = false;
    listHead.hidden = true;
    listEl.hidden = true;
    emptyEl.hidden = true;
    selBar.hidden = true;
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
    refreshBtn.disabled = true;
    if (!silent) {
      showMessage("");
      showSkeleton();
    }
    const scrollY = window.scrollY;
    try {
      // Liste allégée : le détail des fichiers est chargé à l'ouverture de la fiche.
      const response = await fetch("/api/media?light=1", { cache: "no-store" });
      const text = await response.text();
      let payload = {};
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = {};
      }
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);

      const folders = Array.isArray(payload.folders) ? payload.folders : [];
      const items = Array.isArray(payload.items) ? payload.items : [];
      // Empreinte du contenu utile : si la liste n'a pas changé, aucun rendu
      // n'est refait (pas de clignotement ni de perte de défilement).
      const fingerprint = hashText(JSON.stringify([folders, items, payload.warning || null]));
      const changed = fingerprint !== state.fingerprint;
      if (changed) {
        state.folders = folders;
        state.items = items;
        state.fingerprint = fingerprint;
      }
      if (payload.user?.username) state.username = payload.user.username;
      if (payload.user?.role) state.userRole = payload.user.role;
      state.backupConfigured = Boolean(payload.backupConfigured);
      state.backupIntervalMinutes = Number(payload.backupIntervalMinutes) || 30;
      state.loaded = true;
      state.loadedAt = Date.now();
      state.libraryUpdatedAt = payload.libraryUpdatedAt ?? null;

      const folderIds = new Set(state.folders.map((folder) => folder.id));
      if (
        state.currentFolderId &&
        !["unfiled", "trash"].includes(state.currentFolderId) &&
        !folderIds.has(state.currentFolderId)
      ) {
        state.currentFolderId = null;
      }
      if (state.openItemId && !itemById(state.openItemId)) {
        state.openItemId = null;
        state.playingItemId = null;
      }

      // Les données en ligne sont lues en arrière-plan : le flux SSE prévient
      // dès qu'elle est prête (aucun sondage en boucle).
      const pending = Boolean(payload.libraryPending);
      if (pending) {
        state.libraryWaiting = true;
        window.TkLibrarySync?.setWaiting("media", true);
      } else {
        if (state.libraryWaiting) window.TkLibrarySync?.setWaiting("media", false);
        state.libraryWaiting = false;
      }

      // Rafraîchissement manuel : le squelette a remplacé la liste, il faut
      // donc toujours repeindre, même si rien n'a changé.
      if (changed || !silent) {
        // Mise à jour silencieuse : fiche ouverte et position de lecture
        // conservées, peinture complète en une fois pour éviter tout saut.
        if (silent && state.openItemId) updateBadge();
        else render({ instant: silent });
        if (silent) window.scrollTo(0, scrollY);
      }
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
        skeletonEl.hidden = true;
        listEl.hidden = false;
        showMessage(`Impossible de charger les médias : ${err.message}. Nouvelle tentative automatique…`);
      }
      state.libraryWaiting = true;
      window.TkLibrarySync?.setWaiting("media", true);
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

  function updateBadge() {
    const active = state.items.filter((item) => !item.trashedAt).length;
    if (!badge) return;
    badge.hidden = active === 0;
    badge.textContent = String(active);
  }

  function updateWorkspace() {
    const name = state.username || "moi";
    workspaceNameEl.textContent = `Espace de ${name}`;
    const initials = name
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0].toUpperCase())
      .join("");
    avatarEl.textContent = initials || "M";
    const activeItems = state.items.filter((item) => !item.trashedAt).length;
    workspaceStatsEl.innerHTML =
      `<span><strong>${state.folders.length}</strong> ${state.folders.length > 1 ? "dossiers" : "dossier"}</span>` +
      `<span class="media-stats-sep">·</span>` +
      `<span><strong>${activeItems}</strong> ${activeItems > 1 ? "médias" : "média"}</span>`;
  }

  function updateToolbar() {
    browser.dataset.view = state.view;
    viewListBtn.classList.toggle("is-active", state.view === "list");
    viewGridBtn.classList.toggle("is-active", state.view === "grid");
    viewListBtn.setAttribute("aria-pressed", String(state.view === "list"));
    viewGridBtn.setAttribute("aria-pressed", String(state.view === "grid"));
    if (sortSelect.value !== state.sort) sortSelect.value = state.sort;
  }

  let listPaintToken = 0;

  function paintList(rows, { instant = false } = {}) {
    const token = ++listPaintToken;
    const CHUNK = 60;
    if (instant) {
      // Mise à jour silencieuse : tout d'un coup, la hauteur ne bouge pas.
      listEl.innerHTML = rows.join("");
      return;
    }
    listEl.innerHTML = rows.slice(0, CHUNK).join("");
    if (rows.length <= CHUNK) return;
    let index = CHUNK;
    const paintMore = () => {
      if (token !== listPaintToken) return;
      listEl.insertAdjacentHTML("beforeend", rows.slice(index, index + CHUNK).join(""));
      index += CHUNK;
      if (index < rows.length) setTimeout(paintMore, 0);
    };
    setTimeout(paintMore, 0);
  }

  function render({ instant = false } = {}) {
    updateBadge();
    if (!state.loaded) return;
    if (state.openItemId && itemById(state.openItemId)) {
      renderDetail();
      return;
    }
    renderBrowser({ instant });
  }

  function isRealFolderId(id) {
    return Boolean(id) && id !== "unfiled" && id !== "trash";
  }

  function explorerScope() {
    const id = state.currentFolderId;
    return {
      isRoot: !id,
      isFolder: isRealFolderId(id),
      isTrash: id === "trash",
      isUnfiled: id === "unfiled",
    };
  }

  function parentFolderOf(folderId) {
    if (!isRealFolderId(folderId)) return null;
    return folderById(folderId)?.parentId || null;
  }

  function folderTotalSize(folderId) {
    const ids = descendantFolderIds(folderId);
    return state.items.reduce((total, item) => {
      if (item.trashedAt || !item.folderId || !ids.has(item.folderId)) return total;
      return total + (Number.isFinite(item.size) && item.size > 0 ? item.size : 0);
    }, 0);
  }

  function canRenameItem(item) {
    return Boolean(item) && !item.trashedAt && (item.origin === "local" || state.userRole === "admin");
  }

  function isSelected(kind, id) {
    return Boolean(state.selection) && state.selection.kind === kind && state.selection.id === id;
  }

  // ---------- Rendu du navigateur (listes et grille) ----------

  function folderRowHtml(folder) {
    const selected = isSelected("folder", folder.id);
    const shared = Boolean(folder.shared && folder.publicFolderUrl);
    const count = countFolderItems(folder.id);
    const subCount = state.folders.filter((entry) => entry.parentId === folder.id).length;
    const sizeLabel = formatSize(folderTotalSize(folder.id)) || "—";
    const dateLabel = folder.createdAt ? formatDate(folder.createdAt) : "—";
    const parentLabel = folderPathLabel(folder.parentId) || "Mon espace";
    return `
      <article class="media-row media-entry is-folder${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="folder" data-entry-id="${escapeHtml(folder.id)}" data-folder-id="${escapeHtml(folder.id)}" data-drop-folder="${escapeHtml(folder.id)}">
        <button type="button" class="media-row-main" data-action="select-entry" data-entry-kind="folder" data-entry-id="${escapeHtml(folder.id)}" aria-pressed="${selected}">
          <span class="media-folder-icon" aria-hidden="true">${ICON.folder}</span>
          <span class="media-row-text">
            <span class="media-row-name">
              <span class="media-row-name-text">${escapeHtml(folder.name)}</span>
              ${shared ? '<span class="media-shared-pill" title="Dossier partagé publiquement">Partagé</span>' : ""}
            </span>
            <span class="media-row-sub media-row-meta-mobile">${plural(count, "média")}${subCount > 0 ? ` · ${plural(subCount, "sous-dossier")}` : ""}</span>
          </span>
        </button>
        <span class="media-col media-col-type">Dossier</span>
        <span class="media-col media-col-size media-cell-muted">${escapeHtml(sizeLabel)}</span>
        <span class="media-col media-col-date media-cell-muted">${escapeHtml(dateLabel)}</span>
        <span class="media-col media-col-folder media-cell-muted">${escapeHtml(parentLabel)}</span>
        <span class="media-row-actions">
          <button type="button" class="media-kebab media-open-btn" data-action="open-folder" data-folder-id="${escapeHtml(folder.id)}" title="Ouvrir le dossier" aria-label="Ouvrir le dossier ${escapeHtml(folder.name)}">${ICON.chevron}</button>
          <button type="button" class="media-kebab" data-action="folder-menu" data-folder-id="${escapeHtml(folder.id)}" aria-label="Actions du dossier ${escapeHtml(folder.name)}" title="Actions du dossier">${ICON.more}</button>
        </span>
      </article>`;
  }

  function trashRowHtml(count) {
    const selected = isSelected("special", "trash");
    return `
      <article class="media-row media-entry is-folder is-special${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="special" data-entry-id="trash">
        <button type="button" class="media-row-main" data-action="select-entry" data-entry-kind="special" data-entry-id="trash" aria-pressed="${selected}">
          <span class="media-folder-icon media-trash-icon" aria-hidden="true">${ICON.trash}</span>
          <span class="media-row-text">
            <span class="media-row-name"><span class="media-row-name-text">Corbeille</span></span>
            <span class="media-row-sub media-row-meta-mobile">${plural(count, "média")}</span>
          </span>
        </button>
        <span class="media-col media-col-type">Dossier</span>
        <span class="media-col media-col-size media-cell-muted">—</span>
        <span class="media-col media-col-date media-cell-muted">—</span>
        <span class="media-col media-col-folder media-cell-muted">Mon espace</span>
        <span class="media-row-actions">
          <button type="button" class="media-kebab media-open-btn" data-action="open-folder" data-folder-id="trash" title="Ouvrir la corbeille" aria-label="Ouvrir la corbeille">${ICON.chevron}</button>
        </span>
      </article>`;
  }

  function rowHtml(item) {
    const isTrash = Boolean(item.trashedAt);
    const selected = isSelected("item", item.id);
    const segCount = segmentCount(item);
    const playable = Boolean(item.playerUrl) && item.status === "done";
    const pathLabel = isTrash
      ? "Corbeille"
      : item.folderPath?.length
        ? item.folderPath.map((folder) => folder.name).join(" › ")
        : "Sans dossier";
    const typeLabel = item.origin === "online" ? "Archive" : "Vidéo";
    const sizeLabel = formatSize(item.size) || "—";
    const dateLabel = item.createdAt ? formatDate(item.createdAt) : "—";
    const mobileMeta = [
      typeLabel,
      qualityLabel(item),
      item.size ? formatSize(item.size) : null,
      item.createdAt ? formatDate(item.createdAt) : null,
      segCount > 0 ? plural(segCount, "partie") : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return `
      <article class="media-row media-entry${isTrash ? " is-trashed" : ""}${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="item" data-entry-id="${escapeHtml(item.id)}" data-id="${escapeHtml(item.id)}" draggable="${isTrash ? "false" : "true"}">
        <button type="button" class="media-row-main" data-action="select-entry" data-entry-kind="item" data-entry-id="${escapeHtml(item.id)}" aria-pressed="${selected}">
          <span class="media-thumb">
            ${
              item.coverUrl
                ? `<img src="${escapeHtml(item.coverUrl)}" alt="" loading="lazy" />`
                : `<span class="media-thumb-placeholder" aria-hidden="true">${ICON.film}</span>`
            }
            ${playable && !isTrash ? `<span class="media-thumb-play" aria-hidden="true">${ICON.play}</span>` : ""}
          </span>
          <span class="media-row-text">
            <span class="media-row-name">
              <span class="media-row-name-text">${escapeHtml(item.name)}</span>
              ${statusPill(item)}
            </span>
            <span class="media-row-sub media-row-meta-mobile">${escapeHtml(mobileMeta)}</span>
          </span>
        </button>
        <span class="media-col media-col-type">${escapeHtml(typeLabel)} <small>${escapeHtml(qualityLabel(item))}</small></span>
        <span class="media-col media-col-size media-cell-muted">${escapeHtml(sizeLabel)}</span>
        <span class="media-col media-col-date media-cell-muted">${escapeHtml(dateLabel)}</span>
        <span class="media-col media-col-folder media-cell-muted">${escapeHtml(pathLabel)}</span>
        <span class="media-row-actions">
          ${
            isTrash
              ? `<button type="button" class="btn ghost btn-sm media-restore-btn" data-action="restore-item">${ICON.restore}<span>Restaurer</span></button>`
              : playable
                ? `<button type="button" class="media-kebab media-share-btn" data-action="share-item" title="Copier le lien public de lecture" aria-label="Copier le lien public de lecture">${ICON.share}</button>`
                : ""
          }
          <button type="button" class="media-kebab" data-action="item-menu" aria-label="Actions pour ${escapeHtml(item.name)}" title="Actions">${ICON.more}</button>
        </span>
      </article>`;
  }

  function folderCardHtml(folder) {
    const selected = isSelected("folder", folder.id);
    const subCount = state.folders.filter((entry) => entry.parentId === folder.id).length;
    const count = countFolderItems(folder.id);
    const shared = Boolean(folder.shared && folder.publicFolderUrl);
    return `
      <article class="media-folder-card media-entry${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="folder" data-entry-id="${escapeHtml(folder.id)}" data-folder-id="${escapeHtml(folder.id)}" data-drop-folder="${escapeHtml(folder.id)}">
        <button type="button" class="media-folder-open" data-action="select-entry" data-entry-kind="folder" data-entry-id="${escapeHtml(folder.id)}" aria-pressed="${selected}">
          <span class="media-folder-icon" aria-hidden="true">${ICON.folder}</span>
          <span class="media-folder-body">
            <span class="media-folder-name">${escapeHtml(folder.name)}${shared ? '<span class="media-shared-pill" title="Dossier partagé publiquement">Partagé</span>' : ""}</span>
            <span class="media-folder-meta">${plural(count, "média")}${subCount > 0 ? ` · ${plural(subCount, "sous-dossier")}` : ""}</span>
          </span>
        </button>
        <span class="media-folder-card-actions">
          <button type="button" class="media-kebab media-open-btn" data-action="open-folder" data-folder-id="${escapeHtml(folder.id)}" title="Ouvrir le dossier" aria-label="Ouvrir le dossier ${escapeHtml(folder.name)}">${ICON.chevron}</button>
          <button type="button" class="media-kebab" data-action="folder-menu" data-folder-id="${escapeHtml(folder.id)}" aria-label="Actions du dossier ${escapeHtml(folder.name)}" title="Actions du dossier">${ICON.more}</button>
        </span>
      </article>`;
  }

  function trashCardHtml(count) {
    const selected = isSelected("special", "trash");
    return `
      <article class="media-folder-card media-entry is-pseudo${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="special" data-entry-id="trash">
        <button type="button" class="media-folder-open" data-action="select-entry" data-entry-kind="special" data-entry-id="trash" aria-pressed="${selected}">
          <span class="media-folder-icon" aria-hidden="true">${ICON.trash}</span>
          <span class="media-folder-body">
            <span class="media-folder-name">Corbeille</span>
            <span class="media-folder-meta">${plural(count, "média")}</span>
          </span>
        </button>
        <span class="media-folder-card-actions">
          <button type="button" class="media-kebab media-open-btn" data-action="open-folder" data-folder-id="trash" title="Ouvrir la corbeille" aria-label="Ouvrir la corbeille">${ICON.chevron}</button>
        </span>
      </article>`;
  }

  function gridCardHtml(item) {
    const isTrash = Boolean(item.trashedAt);
    const selected = isSelected("item", item.id);
    const segCount = segmentCount(item);
    const playable = Boolean(item.playerUrl) && item.status === "done";
    return `
      <article class="media-card media-entry${isTrash ? " is-trashed" : ""}${selected ? " is-selected" : ""}" role="listitem" data-entry-kind="item" data-entry-id="${escapeHtml(item.id)}" data-id="${escapeHtml(item.id)}" draggable="${isTrash ? "false" : "true"}">
        <div class="media-card-cover">
          ${
            item.coverUrl
              ? `<img src="${escapeHtml(item.coverUrl)}" alt="Couverture de ${escapeHtml(item.name)}" loading="lazy" />`
              : `<span class="media-card-cover-empty" aria-hidden="true">${ICON.film}</span>`
          }
          <span class="media-card-status">${statusPill(item)}</span>
          <button type="button" class="media-kebab media-card-kebab" data-action="item-menu" aria-label="Actions pour ${escapeHtml(item.name)}" title="Actions">${ICON.more}</button>
          ${playable && !isTrash ? `<span class="media-card-play" aria-hidden="true">${ICON.play}</span>` : ""}
        </div>
        <button type="button" class="media-card-body" data-action="select-entry" data-entry-kind="item" data-entry-id="${escapeHtml(item.id)}" aria-pressed="${selected}">
          <span class="media-card-name">${escapeHtml(item.name)}</span>
          <span class="media-card-meta">
            <span class="media-pill">${escapeHtml(qualityLabel(item))}</span>
            ${segCount > 0 ? `<span class="media-pill">${plural(segCount, "partie")}</span>` : ""}
            ${item.duration ? `<span class="media-pill">${escapeHtml(formatDuration(item.duration))}</span>` : ""}
            ${item.size ? `<span class="media-pill">${escapeHtml(formatSize(item.size))}</span>` : ""}
          </span>
        </button>
        ${
          isTrash
            ? `<div class="media-card-actions"><button type="button" class="btn ghost btn-sm" data-action="restore-item">${ICON.restore}<span>Restaurer</span></button></div>`
            : ""
        }
      </article>`;
  }

  function renderBreadcrumb() {
    const id = state.currentFolderId;
    const sep = '<span class="media-crumb-sep" aria-hidden="true">›</span>';
    const parts = [];
    if (!id) {
      parts.push('<span class="media-crumb-current">Mon espace</span>');
    } else {
      parts.push(
        '<button type="button" class="media-crumb" data-action="go-root" data-drop-folder="__root__" title="Revenir à tous les dossiers">Mon espace</button>'
      );
    }
    if (id === "unfiled") {
      parts.push(`${sep}<span class="media-crumb-current">Sans dossier</span>`);
    } else if (id === "trash") {
      parts.push(`${sep}<span class="media-crumb-current">Corbeille</span>`);
    } else if (id) {
      const chain = [];
      const seen = new Set();
      let current = folderById(id);
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        chain.unshift(current);
        current = current.parentId ? folderById(current.parentId) : null;
      }
      for (const folder of chain) {
        const isLast = folder.id === id;
        parts.push(
          `${sep}${
            isLast
              ? `<span class="media-crumb-current">${escapeHtml(folder.name)}</span>`
              : `<button type="button" class="media-crumb" data-action="go-folder" data-folder-id="${escapeHtml(folder.id)}" data-drop-folder="${escapeHtml(folder.id)}">${escapeHtml(folder.name)}</button>`
          }`
        );
      }
    }
    breadcrumbEl.hidden = false;
    breadcrumbEl.innerHTML = parts.join("");
    const canGoUp = Boolean(id);
    upBtn.disabled = !canGoUp;
    upBtn.setAttribute("aria-disabled", String(!canGoUp));
  }

  function renderFolderShareNotice(isFolder) {
    const folder = isFolder ? folderById(state.currentFolderId) : null;
    const shared = Boolean(folder?.shared && folder?.publicFolderUrl);
    folderShareNotice.hidden = !shared;
    if (!shared) {
      folderShareNotice.innerHTML = "";
      return;
    }
    folderShareNotice.innerHTML = `
      <span class="media-share-notice-icon" aria-hidden="true">${ICON.share}</span>
      <span class="media-share-notice-text">
        <strong>Dossier partagé publiquement</strong>
        <span>Toute personne avec le lien voit les vidéos prêtes de ce dossier et de ses sous-dossiers, sans compte.</span>
      </span>
      <span class="media-share-notice-actions">
        <button type="button" class="btn secondary btn-sm" data-action="folder-copy-link" data-folder-id="${escapeHtml(folder.id)}">${ICON.link}<span>Copier le lien</span></button>
        <button type="button" class="btn ghost btn-sm" data-action="folder-share" data-folder-id="${escapeHtml(folder.id)}">Gérer</button>
      </span>`;
  }

  function sortFolderEntries(entries) {
    const byName = (a, b) =>
      String(a.folder.name || "").localeCompare(String(b.folder.name || ""), "fr", {
        sensitivity: "base",
        numeric: true,
      });
    const sorted = [...entries];
    switch (state.sort) {
      case "oldest":
        sorted.sort((a, b) => (a.folder.createdAt || 0) - (b.folder.createdAt || 0));
        break;
      case "name-desc":
        sorted.sort((a, b) => byName(b, a));
        break;
      case "recent":
        sorted.sort((a, b) => (b.folder.createdAt || 0) - (a.folder.createdAt || 0));
        break;
      case "name-asc":
      case "size-desc":
      case "duration-desc":
      default:
        sorted.sort(byName);
        break;
    }
    return sorted;
  }

  function entryMatchesQuery(entry, query) {
    if (!query) return true;
    if (entry.kind === "folder") return normalize(entry.folder.name).includes(query);
    if (entry.kind === "item") {
      const item = entry.item;
      const haystack = [
        item.name,
        item.description,
        qualityLabel(item),
        ...(item.folderPath || []).map((folder) => folder.name),
      ]
        .map(normalize)
        .join(" ");
      return haystack.includes(query);
    }
    if (entry.kind === "special") return normalize("Corbeille").includes(query);
    return true;
  }

  // Un seul niveau à la fois, comme un explorateur : dossiers du dossier
  // courant, puis médias rangés ici (ou sans dossier à la racine), puis la
  // corbeille à la racine.
  function buildEntries(query) {
    const { isRoot, isTrash, isUnfiled } = explorerScope();
    let folderEntries = [];
    let items = [];
    let trashEntry = null;
    if (isTrash) {
      items = state.items.filter((item) => item.trashedAt);
    } else if (isUnfiled) {
      items = state.items.filter((item) => !item.trashedAt && !item.folderId);
    } else {
      const parentId = isRoot ? null : state.currentFolderId;
      folderEntries = state.folders
        .filter((folder) => (folder.parentId || null) === parentId)
        .map((folder) => ({ kind: "folder", id: folder.id, folder }));
      items = state.items.filter(
        (item) => !item.trashedAt && (item.folderId || null) === parentId
      );
      if (isRoot) {
        const trashCount = state.items.filter((item) => item.trashedAt).length;
        if (trashCount > 0) trashEntry = { kind: "special", id: "trash", count: trashCount };
      }
    }
    const entries = [
      ...sortFolderEntries(folderEntries),
      ...sortItems(items).map((item) => ({ kind: "item", id: item.id, item })),
    ];
    if (trashEntry) entries.push(trashEntry);
    return entries.filter((entry) => entryMatchesQuery(entry, query));
  }

  function renderBrowser({ instant = false } = {}) {
    browser.hidden = false;
    detail.hidden = true;
    skeletonEl.hidden = true;
    listEl.hidden = false;
    updateToolbar();
    updateWorkspace();
    renderBreadcrumb();

    const scope = explorerScope();
    const query = normalize(state.search);
    const entries = buildEntries(query);

    // La sélection disparaît si l'élément n'est plus dans la liste affichée
    // (déplacé, supprimé, filtré ou dossier quitté).
    if (state.selection) {
      const key = `${state.selection.kind}:${state.selection.id}`;
      if (!entries.some((entry) => `${entry.kind}:${entry.id}` === key)) {
        state.selection = null;
      }
    }

    renderFolderShareNotice(scope.isFolder);
    const isListView = state.view === "list";
    listHead.hidden = !isListView || entries.length === 0;
    listEl.dataset.view = state.view;
    newFolderBtn.hidden = scope.isTrash || scope.isUnfiled;
    newFolderBtn.disabled = scope.isTrash || scope.isUnfiled;

    const dropFolder = scope.isTrash || scope.isUnfiled
      ? null
      : scope.isRoot
        ? "__root__"
        : state.currentFolderId;
    for (const zone of [listEl, emptyEl]) {
      if (dropFolder) zone.dataset.dropFolder = dropFolder;
      else delete zone.dataset.dropFolder;
      zone.classList.toggle("is-drop-zone", Boolean(dropFolder));
    }

    const rows = entries.map((entry) => {
      if (entry.kind === "folder") {
        return state.view === "grid" ? folderCardHtml(entry.folder) : folderRowHtml(entry.folder);
      }
      if (entry.kind === "special") {
        return state.view === "grid" ? trashCardHtml(entry.count) : trashRowHtml(entry.count);
      }
      return state.view === "grid" ? gridCardHtml(entry.item) : rowHtml(entry.item);
    });
    paintList(rows, { instant });

    if (entries.length === 0) {
      renderEmpty({ ...scope, query });
    } else {
      emptyEl.hidden = true;
      emptyEl.innerHTML = "";
    }
    renderSelectionBar();
  }

  function renderEmpty({ isRoot, isFolder, isTrash, isUnfiled, query }) {
    let title = "Ton espace est vide";
    let text = "Envoie une vidéo depuis l'onglet Convertir ou crée un dossier pour ranger tes médias.";
    let action =
      '<a class="btn primary btn-sm" href="#convert">Convertir une vidéo</a>' +
      '<button type="button" class="btn ghost btn-sm" data-action="new-folder">Nouveau dossier</button>';
    if (query) {
      title = "Aucun résultat dans ce dossier";
      text = `Aucun élément ne correspond à « ${state.search.trim()} ».`;
      action = '<button type="button" class="btn ghost btn-sm" data-action="clear-search">Effacer le filtre</button>';
    } else if (isTrash) {
      title = "La corbeille est vide";
      text = "Les médias supprimés depuis la liste apparaîtront ici, prêts à être restaurés.";
      action = "";
    } else if (isFolder) {
      title = "Ce dossier est vide";
      text = "Dépose un média ici ou utilise « Déplacer vers… » depuis la liste pour le ranger dans ce dossier.";
      action = '<button type="button" class="btn ghost btn-sm" data-action="go-root">Retour à Mon espace</button>';
    } else if (isUnfiled) {
      title = "Aucun média sans dossier";
      text = "Tous tes médias sont rangés dans un dossier.";
      action = '<button type="button" class="btn ghost btn-sm" data-action="go-root">Retour à Mon espace</button>';
    } else if (!isRoot) {
      title = "Aucun média";
    }
    emptyEl.hidden = false;
    emptyEl.innerHTML = `
      <span class="media-empty-icon" aria-hidden="true">${isTrash ? ICON.trash : isRoot ? ICON.folderOpen : ICON.film}</span>
      <p class="media-empty-title">${escapeHtml(title)}</p>
      <p class="muted">${escapeHtml(text)}</p>
      ${action ? `<div class="media-empty-action">${action}</div>` : ""}
    `;
  }

  function sortItems(items) {
    const sorted = [...items];
    const byName = (a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), "fr", {
        sensitivity: "base",
        numeric: true,
      });
    switch (state.sort) {
      case "oldest":
        sorted.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        break;
      case "name-asc":
        sorted.sort(byName);
        break;
      case "name-desc":
        sorted.sort((a, b) => byName(b, a));
        break;
      case "size-desc":
        sorted.sort((a, b) => (b.size || 0) - (a.size || 0));
        break;
      case "duration-desc":
        sorted.sort((a, b) => (b.duration || 0) - (a.duration || 0));
        break;
      case "recent":
      default:
        sorted.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        break;
    }
    return sorted;
  }

  // ---------- Sélection et barre d'actions ----------

  function resolveSelection() {
    const selection = state.selection;
    if (!selection) return null;
    if (selection.kind === "folder") {
      const folder = folderById(selection.id);
      return folder ? { kind: "folder", id: folder.id, folder } : null;
    }
    if (selection.kind === "item") {
      const item = itemById(selection.id);
      return item ? { kind: "item", id: item.id, item } : null;
    }
    if (selection.kind === "special" && selection.id === "trash") {
      return { kind: "special", id: "trash" };
    }
    return null;
  }

  function renderSelectionBar() {
    const selection = resolveSelection();
    if (!selection) {
      selBar.hidden = false;
      selBar.classList.remove("is-active");
      selBar.innerHTML = `
        <span class="media-selbar-hint">
          ${ICON.info}
          <span>Sélectionne un élément pour le renommer, le déplacer ou le supprimer. Double-clique pour l'ouvrir, ou glisse un média sur un dossier pour le ranger.</span>
        </span>`;
      return;
    }
    selBar.hidden = false;
    selBar.classList.add("is-active");
    const closeBtn = `<button type="button" class="media-kebab media-selbar-close" data-action="clear-selection" title="Fermer la sélection" aria-label="Annuler la sélection">${ICON.close}</button>`;

    if (selection.kind === "folder") {
      const folder = selection.folder;
      const shared = Boolean(folder.shared && folder.publicFolderUrl);
      selBar.innerHTML = `
        <span class="media-selbar-info">
          <span class="media-selbar-icon" aria-hidden="true">${ICON.folder}</span>
          <span class="media-selbar-text">
            <strong>${escapeHtml(folder.name)}</strong>
            <small>Dossier · ${plural(countFolderItems(folder.id), "média")}</small>
          </span>
        </span>
        <span class="media-selbar-actions">
          <button type="button" class="btn primary btn-sm" data-action="open-folder" data-folder-id="${escapeHtml(folder.id)}">${ICON.folderOpen}<span>Ouvrir</span></button>
          <button type="button" class="btn ghost btn-sm" data-action="sel-rename-folder">${ICON.pencil}<span>Renommer</span></button>
          <button type="button" class="btn ghost btn-sm" data-action="folder-share" data-folder-id="${escapeHtml(folder.id)}">${ICON.share}<span>${shared ? "Partage" : "Partager"}</span></button>
          <button type="button" class="btn ghost btn-sm is-danger-text" data-action="sel-delete-folder">${ICON.trash}<span>Supprimer</span></button>
          ${closeBtn}
        </span>`;
      return;
    }

    if (selection.kind === "special") {
      selBar.innerHTML = `
        <span class="media-selbar-info">
          <span class="media-selbar-icon" aria-hidden="true">${ICON.trash}</span>
          <span class="media-selbar-text">
            <strong>Corbeille</strong>
            <small>${plural(state.items.filter((item) => item.trashedAt).length, "média")}</small>
          </span>
        </span>
        <span class="media-selbar-actions">
          <button type="button" class="btn primary btn-sm" data-action="open-folder" data-folder-id="trash">${ICON.folderOpen}<span>Ouvrir</span></button>
          ${closeBtn}
        </span>`;
      return;
    }

    const item = selection.item;
    const cover = item.coverUrl
      ? `<img src="${escapeHtml(item.coverUrl)}" alt="" />`
      : ICON.film;
    const meta = [
      qualityLabel(item),
      formatSize(item.size),
      item.createdAt ? formatDate(item.createdAt) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    if (item.trashedAt) {
      selBar.innerHTML = `
        <span class="media-selbar-info">
          <span class="media-selbar-icon media-selbar-thumb" aria-hidden="true">${cover}</span>
          <span class="media-selbar-text">
            <strong>${escapeHtml(item.name)}</strong>
            <small>Dans la corbeille · ${escapeHtml(formatDate(item.trashedAt))}</small>
          </span>
        </span>
        <span class="media-selbar-actions">
          <button type="button" class="btn secondary btn-sm" data-action="sel-restore-item">${ICON.restore}<span>Restaurer</span></button>
          <button type="button" class="btn ghost btn-sm is-danger-text" data-action="sel-delete-item" ${item.status === "processing" ? "disabled" : ""}>${ICON.trash}<span>Supprimer définitivement</span></button>
          ${closeBtn}
        </span>`;
      return;
    }

    const playable = Boolean(item.playerUrl) && item.status === "done";
    selBar.innerHTML = `
      <span class="media-selbar-info">
        <span class="media-selbar-icon media-selbar-thumb" aria-hidden="true">${cover}</span>
        <span class="media-selbar-text">
          <strong>${escapeHtml(item.name)}</strong>
          <small>${escapeHtml(meta || "Média")}</small>
        </span>
      </span>
      <span class="media-selbar-actions">
        <button type="button" class="btn primary btn-sm" data-action="sel-open-item"><span>Ouvrir la fiche</span></button>
        ${playable ? `<button type="button" class="btn secondary btn-sm" data-action="sel-play-item">${ICON.play}<span>Lire</span></button>` : ""}
        ${canRenameItem(item) ? `<button type="button" class="btn ghost btn-sm" data-action="sel-rename-item">${ICON.pencil}<span>Renommer</span></button>` : ""}
        <button type="button" class="btn ghost btn-sm" data-action="sel-move-item">${ICON.move}<span>Déplacer</span></button>
        ${item.status === "processing" ? `<button type="button" class="btn cancel-btn btn-sm" data-action="sel-cancel-item">${ICON.close}<span>Annuler</span></button>` : ""}
        <button type="button" class="btn ghost btn-sm is-danger-text" data-action="sel-delete-item" ${item.status === "processing" ? 'disabled title="Conversion en cours : attends la fin avant de supprimer"' : ""}>${ICON.trash}<span>Supprimer</span></button>
        ${closeBtn}
      </span>`;
  }

  function refreshSelectionUi() {
    if (listEl.querySelectorAll) {
      for (const entry of listEl.querySelectorAll(".media-entry")) {
        const selected = isSelected(entry.dataset.entryKind, entry.dataset.entryId);
        entry.classList.toggle("is-selected", selected);
        const button = entry.querySelector?.(".media-row-main, .media-card-body, .media-folder-open");
        if (button) button.setAttribute("aria-pressed", String(selected));
      }
    }
    renderSelectionBar();
  }

  function clearSelection() {
    if (!state.selection) return;
    state.selection = null;
    refreshSelectionUi();
  }

  async function moveItemToFolder(item, folderId) {
    if (!item || item.trashedAt) return false;
    const target = folderId || null;
    const current = item.folderId || null;
    if (current === target) return false;
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId: target }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      state.selection = null;
      await load({ silent: true });
      const destination = target ? folderById(target) : null;
      toast(
        destination
          ? `« ${item.name} » déplacé dans « ${destination.name} ».`
          : `« ${item.name} » déplacé vers « Sans dossier ».`,
        "ok"
      );
      return true;
    } catch (err) {
      toast(`Déplacement impossible : ${err.message}`, "error");
      return false;
    }
  }

  // ---------- Fiche média ----------

  function renderDetail() {
    const item = itemById(state.openItemId);
    if (!item) {
      state.openItemId = null;
      render();
      return;
    }
    browser.hidden = true;
    detail.hidden = false;
    updateBadge();

    const st = statusInfo(item);
    const playable = Boolean(item.playerUrl) && item.status === "done";
    const playing = playable && state.playingItemId === item.id;
    const activeTab = state.detailTab === "files" ? "files" : "info";
    const segCount = segmentCount(item);
    const segments = Array.isArray(item.segments) ? item.segments : [];
    const pathParts = (item.folderPath || [])
      .map(
        (folder) =>
          `<span class="media-crumb-sep" aria-hidden="true">›</span><button type="button" class="media-crumb" data-action="go-folder" data-folder-id="${escapeHtml(folder.id)}">${escapeHtml(folder.name)}</button>`
      )
      .join("");

    const previewInner = playing
      ? `<iframe class="media-preview-frame" src="${escapeHtml(item.playerUrl)}" title="Lecteur vidéo – ${escapeHtml(item.name)}" allowfullscreen></iframe>`
      : `
          ${
            item.coverUrl
              ? `<img class="media-preview-cover" src="${escapeHtml(item.coverUrl)}" alt="Couverture de ${escapeHtml(item.name)}" />`
              : `<div class="media-preview-placeholder" aria-hidden="true">${ICON.film}</div>`
          }
          <div class="media-preview-shade" aria-hidden="true"></div>
          <div class="media-preview-overlay">
            ${
              playable
                ? `<button type="button" class="media-play-btn" data-action="play" aria-label="Lire la vidéo">${ICON.playBig}</button>`
                : `<span class="media-preview-state">${escapeHtml(st.label)}</span>`
            }
            <span class="media-preview-caption">${
              playable
                ? "Lecture dans le lecteur"
                : escapeHtml(st.hint || "Lecture indisponible")
            }</span>
          </div>`;

    const infoTab = `
      <form id="mediaInfoForm" class="media-info-form">
        <div class="media-form-grid">
          <label class="media-field media-field-title">
            <span>Titre</span>
            <input id="mediaTitleInput" type="text" maxlength="120" value="${escapeHtml(item.name)}" required autocomplete="off" />
          </label>
          <label class="media-field media-field-desc">
            <span>Description</span>
            <textarea id="mediaDescriptionInput" maxlength="2000" rows="3" placeholder="Ajoute une description, des notes, un lien…">${escapeHtml(item.description || "")}</textarea>
          </label>
        </div>
        <div class="media-meta-grid">
          <div class="media-meta-item">
            <span>Durée</span>
            <strong>${item.duration ? escapeHtml(formatDuration(item.duration)) : "—"}</strong>
          </div>
          <div class="media-meta-item">
            <span>Taille</span>
            <strong>${item.size ? escapeHtml(formatSize(item.size)) : "—"}</strong>
          </div>
          <div class="media-meta-item">
            <span>Qualité</span>
            <strong>${escapeHtml(qualityLabel(item))}${item.resolution ? ` <small>${escapeHtml(item.resolution)}</small>` : ""}</strong>
          </div>
          <div class="media-meta-item">
            <span>Parties</span>
            <strong>${plural(segCount, "partie")}</strong>
          </div>
          <div class="media-meta-item">
            <span>Ajouté le</span>
            <strong>${escapeHtml(formatDateTime(item.createdAt))}</strong>
          </div>
          <div class="media-meta-item media-meta-folder">
            <span>Dossier</span>
            <strong>${escapeHtml(item.folderPath?.length ? item.folderPath.map((f) => f.name).join(" › ") : "Sans dossier")}</strong>
            <button type="button" class="btn ghost btn-sm" data-action="move">${ICON.move}<span>Déplacer</span></button>
          </div>
        </div>
        ${
          item.origin === "local" && item.publicPlayerUrl && !item.trashedAt
            ? `<div class="media-public-link">
                 <label for="mediaPublicLinkInput">Lien public (lecture sans compte)</label>
                 <div class="media-public-link-row">
                   <input id="mediaPublicLinkInput" type="text" readonly value="${escapeHtml(item.publicPlayerUrl)}" aria-label="Lien public de lecture" />
                   <button type="button" class="btn ghost btn-sm" data-action="copy-link">${ICON.link}<span>Copier</span></button>
                   <button type="button" class="btn ghost btn-sm" data-action="reset-public-link" title="Crée un nouveau lien et invalide l'ancien">${ICON.restore}<span>Réinitialiser</span></button>
                 </div>
                 <p class="muted">Chaque ouverture du player crée une lecture temporaire liée à l'adresse IP du visiteur, valable 4 h. Le reste du site reste privé. Le lien de partage reste le même après une restauration de la sauvegarde en ligne.</p>
               </div>`
            : ""
        }
        <div class="media-form-actions">
          <span class="muted">Les modifications sont visibles dans tous les onglets.</span>
          <button type="submit" class="btn primary btn-sm" id="mediaInfoSave">Enregistrer</button>
        </div>
      </form>`;

    const filesTab = `
      <div class="media-files">
        <div class="media-files-head">
          <div>
            <p class="media-files-title">${plural(segCount, "partie")} enregistrée${segCount > 1 ? "s" : ""}</p>
            <p class="muted">Les fichiers de cette vidéo sont hébergés en ligne. Le serveur ne garde que les petites fichiers nécessaires à la lecture.</p>
          </div>
          <div class="media-files-actions">
            ${
              item.archivable
                ? `<button type="button" class="btn secondary btn-sm" data-action="archive">${ICON.archive}<span>Télécharger l'archive</span></button>
                   <button type="button" class="btn ghost btn-sm" data-action="backup" ${!state.backupConfigured || item.backup?.status === "sending" ? "disabled" : ""}>${ICON.backup}<span>${
                     item.backup?.status === "sending"
                       ? "Sauvegarde…"
                       : item.backup?.status === "sent"
                         ? "Mettre à jour la sauvegarde"
                         : "Sauvegarder en ligne"
                   }</span></button>`
                : ""
            }
          </div>
        </div>
        <ul class="media-file-list">
          ${
            segments.length > 0
              ? segments
                  .map(
                    (segment, index) => `
                <li class="media-file-row">
                  <span class="media-file-index">${String(index + 1).padStart(2, "0")}</span>
                  <span class="media-file-name">${escapeHtml(segment.name || segment.segment || `Partie ${index + 1}`)}</span>
                  ${segment.fileId ? `<span class="media-file-id">#${escapeHtml(String(segment.fileId))}</span>` : ""}
                </li>`
                  )
                  .join("")
              : '<li class="media-file-row is-empty">Aucune partie enregistrée pour ce média.</li>'
          }
        </ul>
      </div>`;

    detail.innerHTML = `
      <nav class="media-breadcrumb" aria-label="Chemin du média">
        <button type="button" class="media-crumb" data-action="go-root">Mon espace</button>
        ${pathParts}
        <span class="media-crumb-sep" aria-hidden="true">›</span>
        <span class="media-crumb-current">${escapeHtml(item.name)}</span>
      </nav>

      <div class="media-detail-head">
        <div class="media-detail-title-wrap">
          <p class="eyebrow">Fiche média</p>
          <h1 class="media-detail-title">
            <span id="mediaDetailTitle">${escapeHtml(item.name)}</span>
            ${statusPill(item)}
          </h1>
        </div>
        <div class="media-detail-actions">
          ${
            playable
              ? `<button type="button" class="btn primary btn-sm" data-action="play">${ICON.play}<span>Lire la vidéo</span></button>`
              : ""
          }
          ${
            playable
              ? `<button type="button" class="btn secondary btn-sm" data-action="copy-link">${ICON.link}<span>Copier le lien public</span></button>`
              : ""
          }
          ${
            item.m3u8Direct
              ? `<button type="button" class="btn ghost btn-sm" data-action="copy-m3u8">${ICON.link}<span>Lien direct</span></button>`
              : ""
          }
          ${
            item.status === "processing"
              ? `<button type="button" class="btn cancel-btn btn-sm" data-action="cancel-conversion" title="Arrêter cette conversion">${ICON.close}<span>Annuler</span></button>`
              : ""
          }
          <button type="button" class="btn ghost btn-sm" data-action="item-menu" aria-label="Actions du média">${ICON.more}<span>Actions</span></button>
        </div>
      </div>

      <div class="media-detail-layout">
        <section class="media-preview-panel">
          <div class="media-preview" id="mediaPreview">
            ${previewInner}
          </div>
          <div class="media-pills-row">
            <span class="media-pill media-pill-quality">${escapeHtml(qualityLabel(item))}</span>
            ${item.duration ? `<span class="media-pill">${escapeHtml(formatDuration(item.duration))}</span>` : ""}
            ${item.size ? `<span class="media-pill">${escapeHtml(formatSize(item.size))}</span>` : ""}
            ${segCount > 0 ? `<span class="media-pill">${plural(segCount, "partie")}</span>` : ""}
            ${statusPill(item)}
          </div>
          ${
            item.error
              ? `<p class="content-error">${escapeHtml(item.error)}</p>`
              : ""
          }
          ${
            playable
              ? `<div class="media-detail-links">
                   <a class="btn ghost btn-sm" href="${escapeHtml(item.publicPlayerUrl || item.playerUrl)}" target="_blank" rel="noopener">${ICON.external}<span>Ouvrir dans un onglet</span></a>
                   ${playing ? `<span class="muted">Lecture en cours dans le player.</span>` : `<span class="muted">Clique sur la vignette pour lire la vidéo.</span>`}
                 </div>`
              : ""
          }
        </section>

        <aside class="media-side">
          <section class="media-panel media-poster-panel">
            <div class="media-panel-head">
              <h2>Poster</h2>
              <span class="muted">Couverture</span>
            </div>
            <div class="media-poster">
              ${
                item.coverUrl
                  ? `<img src="${escapeHtml(item.coverUrl)}" alt="Couverture de ${escapeHtml(item.name)}" />`
                  : `<div class="media-poster-empty">${ICON.image}<span>Aucune couverture</span></div>`
              }
            </div>
            <div class="media-poster-actions">
              <button type="button" class="btn secondary btn-sm" data-action="cover-upload">${ICON.upload}<span>${item.coverUrl ? "Changer l'image" : "Choisir une image"}</span></button>
              <button type="button" class="btn ghost btn-sm" data-action="cover-video" ${segments.length === 0 ? "disabled" : ""} title="${segments.length === 0 ? "Aucune image disponible" : "Extraire une image fixe de la vidéo"}">${ICON.image}<span>Depuis la vidéo</span></button>
              ${item.coverUrl ? `<button type="button" class="btn ghost btn-sm" data-action="cover-remove">Retirer</button>` : ""}
            </div>
            <input type="file" id="mediaCoverInput" accept="image/*" hidden />
            <p class="media-poster-hint">Image · 2 Mo max. L'image est redimensionnée (640 px max) puis enregistrée dans ton espace.</p>
            <p id="mediaCoverError" class="callout error media-inline-error" ${item.coverMissing ? "" : "hidden"}>${item.coverMissing ? "Couverture introuvable sur le stockage : envoie une nouvelle image ou réessaie plus tard." : ""}</p>
          </section>
        </aside>
      </div>

      <section class="media-panel media-info-panel">
        <div class="media-tabs" role="tablist" aria-label="Détails du média">
          <button type="button" class="media-tab${activeTab === "info" ? " is-active" : ""}" data-action="detail-tab" data-tab="info" role="tab" aria-selected="${activeTab === "info"}">Informations</button>
          <button type="button" class="media-tab${activeTab === "files" ? " is-active" : ""}" data-action="detail-tab" data-tab="files" role="tab" aria-selected="${activeTab === "files"}">Fichiers</button>
        </div>
        ${activeTab === "info" ? infoTab : filesTab}
      </section>
    `;
  }

  // ---------- Actions ----------

  function navigateRoot() {
    state.currentFolderId = null;
    state.openItemId = null;
    state.playingItemId = null;
    state.selection = null;
    state.search = "";
    searchInput.value = "";
    render();
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function navigateFolder(folderId) {
    if (!folderId) {
      navigateRoot();
      return;
    }
    state.currentFolderId = folderId;
    state.openItemId = null;
    state.playingItemId = null;
    state.selection = null;
    state.search = "";
    searchInput.value = "";
    render();
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function goUp() {
    if (!state.currentFolderId) return;
    if (!isRealFolderId(state.currentFolderId)) {
      navigateRoot();
      return;
    }
    const parentId = folderById(state.currentFolderId)?.parentId || null;
    if (parentId) navigateFolder(parentId);
    else navigateRoot();
  }

  async function ensureSegments(item) {
    if (!item || Array.isArray(item.segments)) return;
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}/segments`);
      const payload = await response.json().catch(() => ({}));
      item.segments = response.ok && Array.isArray(payload.segments) ? payload.segments : [];
    } catch {
      item.segments = [];
    }
  }

  async function openDetail(itemId) {
    const item = itemById(itemId);
    if (!item || item.trashedAt) return;
    if (!Array.isArray(item.segments)) await ensureSegments(item);
    const stillThere = itemById(itemId);
    if (!stillThere) return;
    state.openItemId = itemId;
    state.playingItemId = null;
    state.detailTab = "info";
    render();
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function playItem(item) {
    if (!item?.playerUrl || item.status !== "done") {
      toast("Ce média n'est pas prêt à être lu.", "error");
      return;
    }
    if (state.openItemId !== item.id) {
      state.openItemId = item.id;
      state.detailTab = "info";
      render();
    }
    state.playingItemId = item.id;
    renderDetail();
    const preview = $("mediaPreview");
    if (preview) preview.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function copyText(text) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }

  async function copyPlayerLink(item) {
    if (!item?.publicPlayerUrl) {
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

  function folderShareUrl(folder) {
    if (!folder?.publicFolderUrl) return "";
    return new URL(folder.publicFolderUrl, window.location.origin).href;
  }

  async function copyFolderLink(folder) {
    if (!folder?.shared || !folder?.publicFolderUrl) {
      toast("Ce dossier n'est pas partagé publiquement.", "error");
      return;
    }
    try {
      await copyText(folderShareUrl(folder));
      toast("Lien public du dossier copié (lecture sans compte).", "ok");
    } catch {
      toast("Impossible de copier le lien.", "error");
    }
  }

  function renderFolderShareDialog() {
    const folder = folderById(state.shareFolderId);
    if (!folder) {
      if (folderShareDialog.open) folderShareDialog.close();
      state.shareFolderId = null;
      return;
    }
    const shared = Boolean(folder.shared && folder.publicFolderUrl);
    folderShareTitle.textContent = shared
      ? `Partage de « ${folder.name} »`
      : `Partager « ${folder.name} »`;
    folderShareStatus.textContent = shared
      ? "Ce dossier est partagé publiquement. Toute personne qui a le lien peut voir et lire ses vidéos prêtes, sans compte."
      : "Ce dossier n'est pas encore partagé. Active le partage pour obtenir un lien public en lecture seule.";
    folderShareLinkBox.hidden = !shared;
    if (shared) folderShareInput.value = folderShareUrl(folder);
    folderShareInput.scrollLeft = 0;
    folderShareEnable.hidden = shared;
    folderShareReset.hidden = !shared;
    folderShareDisable.hidden = !shared;
    const busy = state.shareBusy;
    for (const button of [folderShareEnable, folderShareCopy, folderShareReset, folderShareDisable]) {
      button.disabled = busy;
    }
    folderShareClose.disabled = busy;
  }

  function openFolderShareDialog(folder) {
    if (!folder) return;
    state.shareFolderId = folder.id;
    state.shareBusy = false;
    folderShareError.hidden = true;
    folderShareError.textContent = "";
    renderFolderShareDialog();
    folderShareDialog.showModal();
    const shared = Boolean(folder.shared && folder.publicFolderUrl);
    if (shared) {
      folderShareCopy.focus();
      folderShareInput.scrollLeft = 0;
      requestAnimationFrame(() => {
        folderShareInput.scrollLeft = 0;
      });
    } else {
      folderShareEnable.focus();
    }
  }

  function closeFolderShareDialog() {
    if (state.shareBusy) return;
    state.shareFolderId = null;
    folderShareDialog.close();
  }

  async function folderShareAction(method, suffix, successMessage) {
    const folder = folderById(state.shareFolderId);
    if (!folder || state.shareBusy) return;
    state.shareBusy = true;
    folderShareError.hidden = true;
    folderShareError.textContent = "";
    renderFolderShareDialog();
    try {
      const response = await fetch(
        `/api/media/folders/${encodeURIComponent(folder.id)}/public-share${suffix}`,
        { method }
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      render();
      renderFolderShareDialog();
      toast(successMessage, "ok");
    } catch (err) {
      folderShareError.textContent = `Partage impossible : ${err.message}`;
      folderShareError.hidden = false;
    } finally {
      state.shareBusy = false;
      renderFolderShareDialog();
    }
  }

  folderShareEnable.addEventListener("click", () => {
    folderShareAction("POST", "", "Partage activé : le lien public du dossier est prêt.");
  });

  folderShareReset.addEventListener("click", () => {
    if (state.shareBusy) return;
    const ok = window.confirm(
      "Réinitialiser le lien public du dossier ? L'ancien lien et les lectures ouvertes depuis ce partage ne fonctionneront plus."
    );
    if (!ok) return;
    folderShareAction(
      "POST",
      "/reset",
      "Lien public du dossier réinitialisé : l'ancien lien ne fonctionne plus."
    );
  });

  folderShareDisable.addEventListener("click", () => {
    if (state.shareBusy) return;
    const ok = window.confirm(
      "Désactiver le partage public du dossier ? L'ancien lien et les lectures ouvertes depuis ce partage ne fonctionneront plus."
    );
    if (!ok) return;
    folderShareAction(
      "DELETE",
      "",
      "Partage public du dossier désactivé : l'ancien lien ne fonctionne plus."
    );
  });

  folderShareCopy.addEventListener("click", async () => {
    const folder = folderById(state.shareFolderId);
    if (!folder || !folder.publicFolderUrl) return;
    try {
      await copyText(folderShareUrl(folder));
      toast("Lien public du dossier copié.", "ok");
    } catch {
      folderShareError.textContent = "Impossible de copier le lien. Sélectionne-le et copie-le manuellement.";
      folderShareError.hidden = false;
    }
  });

  folderShareClose.addEventListener("click", closeFolderShareDialog);
  folderShareDialog.addEventListener("click", (event) => {
    if (event.target === folderShareDialog) closeFolderShareDialog();
  });

  async function resetPublicLink(item) {
    if (!item?.id) return;
    const ok = window.confirm(
      "Réinitialiser le lien public ? L'ancien lien et les lectures en cours ne fonctionneront plus."
    );
    if (!ok) return;
    try {
      const response = await fetch(
        `/api/media/${encodeURIComponent(item.id)}/public-link/reset`,
        { method: "POST" }
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      window.TkContents?.refreshIfLoaded?.();
      toast("Lien public réinitialisé : l'ancien lien ne fonctionne plus.", "ok");
    } catch (err) {
      toast(`Réinitialisation impossible : ${err.message}`, "error");
    }
  }

  async function copyM3u8(item) {
    if (!item?.m3u8Direct) return;
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}/direct-link`);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const url = new URL(payload.url, window.location.origin).href;
      await copyText(url);
      toast("Lien direct copié (valable 24 h).", "ok");
    } catch (err) {
      toast("Impossible de copier le lien pour le moment, réessaie plus tard.", "error");
    }
  }

  async function exportArchive(item) {
    if (!item?.archivable) return;
    try {
      const response = await fetch("/api/contents/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [item.id] }),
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
      toast("Archive téléchargée.", "ok");
    } catch (err) {
      toast(`Export impossible : ${err.message}`, "error");
    }
  }

  async function sendBackup(item) {
    if (!state.backupConfigured) {
      toast(
        "La sauvegarde en ligne n'est pas configurée sur le serveur.",
        "error"
      );
      return;
    }
    item.backup = { ...(item.backup || {}), status: "sending", error: null };
    render();
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}/backup`, {
        method: "POST",
      });
      const payload = await response.json().catch(() => ({}));
      if (payload.backup) item.backup = payload.backup;
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      render();
      toast("Archive sauvegardée en ligne.", "ok");
    } catch (err) {
      if (!item.backup || item.backup.status !== "error") {
        item.backup = { ...(item.backup || {}), status: "error", error: err.message };
      }
      render();
      toast("Impossible d'enregistrer la sauvegarde pour le moment, réessaie plus tard.", "error");
    }
  }

  function requestCancelConversion(item) {
    if (!item || item.status !== "processing") return;
    if (!window.TkCancelConversion?.request) {
      toast("Annulation indisponible pour le moment.", "error");
      return;
    }
    window.TkCancelConversion.request({
      id: item.id,
      name: item.name,
      onDone: async () => {
        state.selection = null;
        if (state.openItemId === item.id) state.openItemId = null;
        if (state.playingItemId === item.id) state.playingItemId = null;
        closeMenu();
        await load({ silent: true });
      },
    });
  }

  async function resumeContent(item) {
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
      await load({ silent: true });
    } catch (err) {
      toast(`Reprise impossible : ${err.message}`, "error");
    }
  }

  async function restoreItem(item) {
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}/restore`, {
        method: "POST",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      toast("Média restauré.", "ok");
    } catch (err) {
      toast(`Restauration impossible : ${err.message}`, "error");
    }
  }

  async function removeCover(item) {
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}/cover`, {
        method: "DELETE",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      toast("Couverture retirée.", "ok");
    } catch (err) {
      toast(`Retrait impossible : ${err.message}`, "error");
    }
  }

  // ---------- Menu d'actions flottant ----------

  function closeMenu() {
    menuEl.hidden = true;
    menuEl.innerHTML = "";
    state.menuEntries = [];
  }

  function openMenu(anchor, entries) {
    closeMenu();
    state.menuEntries = entries;
    menuEl.innerHTML = entries
      .map((entry, index) => {
        if (entry.separator) return '<div class="media-menu-sep" role="separator"></div>';
        return `<button type="button" class="media-menu-item${entry.danger ? " is-danger" : ""}" role="menuitem" data-menu-index="${index}" ${entry.disabled ? "disabled" : ""} title="${escapeHtml(entry.hint || "")}">${entry.icon || ""}<span>${escapeHtml(entry.label)}</span></button>`;
      })
      .join("");
    menuEl.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    let left = rect.right - menuRect.width;
    left = Math.max(8, Math.min(left, window.innerWidth - menuRect.width - 8));
    let top = rect.bottom + 6;
    if (top + menuRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - menuRect.height - 6);
    }
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
  }

  menuEl.addEventListener("click", (event) => {
    const button = event.target.closest("[data-menu-index]");
    if (!button || button.disabled) return;
    const entry = state.menuEntries[Number(button.dataset.menuIndex)];
    closeMenu();
    if (entry?.onClick) entry.onClick();
  });

  document.addEventListener("pointerdown", (event) => {
    if (menuEl.hidden) return;
    if (menuEl.contains(event.target)) return;
    if (event.target.closest?.("[data-action='item-menu'], [data-action='folder-menu']")) return;
    closeMenu();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    closeMenu();
    const dialogOpen = [
      nameDialog,
      moveDialog,
      deleteFolderDialog,
      deleteItemDialog,
      coverDialog,
      folderShareDialog,
    ].some((dialog) => dialog?.open);
    if (!dialogOpen && state.selection && !state.openItemId) clearSelection();
  });

  window.addEventListener("resize", closeMenu);
  window.addEventListener(
    "wheel",
    (event) => {
      if (!menuEl.hidden && !menuEl.contains(event.target)) closeMenu();
    },
    { passive: true }
  );

  function openFolderMenu(folder, anchor) {
    const entries = [
      {
        label: "Ouvrir le dossier",
        icon: ICON.folderOpen,
        onClick: () => navigateFolder(folder.id),
      },
      ...(folder.shared && folder.publicFolderUrl
        ? [
            {
              label: "Copier le lien public",
              icon: ICON.link,
              hint: "Lien de lecture du dossier, sans compte",
              onClick: () => copyFolderLink(folder),
            },
          ]
        : []),
      {
        label: folder.shared && folder.publicFolderUrl ? "Gérer le partage…" : "Partager ce dossier…",
        icon: ICON.share,
        onClick: () => openFolderShareDialog(folder),
      },
      {
        label: "Nouveau sous-dossier",
        icon: ICON.folder,
        onClick: () =>
          openNameDialog({
            mode: "folder-create",
            parentId: folder.id,
            title: "Nouveau sous-dossier",
            label: "Nom du sous-dossier",
            placeholder: `Dans « ${folder.name} »`,
            submitLabel: "Créer le dossier",
          }),
      },
      {
        label: "Renommer le dossier",
        icon: ICON.pencil,
        onClick: () =>
          openNameDialog({
            mode: "folder-rename",
            folderId: folder.id,
            title: "Renommer le dossier",
            label: "Nom du dossier",
            value: folder.name,
            submitLabel: "Enregistrer",
          }),
      },
      { separator: true },
      {
        label: "Supprimer le dossier…",
        icon: ICON.trash,
        danger: true,
        onClick: () => openDeleteFolderDialog(folder),
      },
    ];
    openMenu(anchor, entries);
  }

  function openItemMenu(item, anchor) {
    const entries = [];
    if (!item.trashedAt) {
      entries.push({
        label: "Ouvrir la fiche",
        icon: ICON.info,
        onClick: () => openDetail(item.id),
      });
    }
    if (!item.trashedAt && item.status === "processing") {
      entries.push({
        label: "Annuler la conversion",
        icon: ICON.close,
        danger: true,
        hint: "Arrête la conversion en cours et retire ce média des listes",
        onClick: () => requestCancelConversion(item),
      });
    }
    if (item.origin === "local" && item.status === "error") {
      const blocked = item.resumable === false;
      entries.push({
        label: "Reprendre",
        icon: ICON.resume,
        disabled: blocked,
        hint: blocked
          ? `Reprise impossible : ${item.resumeIssue || "les données nécessaires ne sont pas disponibles."}`
          : "Finaliser ou relancer ce contenu",
        onClick: () => resumeContent(item),
      });
    }
    if (item.playerUrl) {
      entries.push({
        label: "Lire la vidéo",
        icon: ICON.play,
        onClick: () => playItem(item),
      });
    }
    if (item.publicPlayerUrl) {
      entries.push({
        label: "Copier le lien public",
        icon: ICON.link,
        onClick: () => copyPlayerLink(item),
      });
      entries.push({
        label: "Réinitialiser le lien public",
        icon: ICON.restore,
        hint: "Crée un nouveau lien et invalide l'ancien",
        onClick: () => resetPublicLink(item),
      });
    }
    if (item.m3u8Direct) {
      entries.push({
        label: "Copier le lien direct",
        icon: ICON.link,
        hint: "Lien direct réservé à l'administrateur (application externe), valable 24 h",
        onClick: () => copyM3u8(item),
      });
    }
    if (canRenameItem(item)) {
      entries.push({
        label: "Renommer",
        icon: ICON.pencil,
        onClick: () =>
          openNameDialog({
            mode: "item-rename",
            itemId: item.id,
            title: "Renommer le média",
            label: "Titre",
            value: item.name,
            submitLabel: "Enregistrer",
          }),
      });
    }
    if (!item.trashedAt) {
      entries.push({
        label: "Déplacer vers…",
        icon: ICON.move,
        onClick: () => openMoveDialog(item),
      });
    }
    if (item.archivable) {
      entries.push({ separator: true });
      const backupSending = item.backup?.status === "sending";
      entries.push({
        label: backupSending
          ? "Sauvegarde…"
          : item.backup?.status === "sent"
            ? "Mettre à jour la sauvegarde"
            : "Sauvegarder en ligne",
        icon: ICON.backup,
        disabled: !state.backupConfigured || backupSending,
        hint: state.backupConfigured
          ? "Enregistrer l'archive de sauvegarde en ligne"
          : "Sauvegarde en ligne non configurée sur le serveur.",
        onClick: () => sendBackup(item),
      });
      entries.push({
        label: "Télécharger l'archive",
        icon: ICON.archive,
        onClick: () => exportArchive(item),
      });
    }
    entries.push({ separator: true });
    if (item.trashedAt) {
      entries.push({
        label: "Restaurer",
        icon: ICON.restore,
        onClick: () => restoreItem(item),
      });
      entries.push({
        label: "Supprimer définitivement",
        icon: ICON.trash,
        danger: true,
        disabled: item.status === "processing",
        onClick: () => openDeleteItemDialog(item),
      });
    } else {
      entries.push({
        label: "Supprimer…",
        icon: ICON.trash,
        danger: true,
        disabled: item.status === "processing",
        hint:
          item.status === "processing"
            ? "Conversion en cours : attends la fin avant de supprimer"
            : "Supprime le média et tous ses fichiers",
        onClick: () => openDeleteItemDialog(item),
      });
    }
    openMenu(anchor, entries);
  }

  // ---------- Dialogues ----------

  function openNameDialog(config) {
    state.nameDialog = config;
    nameTitle.textContent = config.title;
    nameLabel.textContent = config.label || "Nom";
    nameInput.value = config.value || "";
    nameInput.placeholder = config.placeholder || "";
    nameSubmit.textContent = config.submitLabel || "Enregistrer";
    nameSubmit.disabled = false;
    nameDialog.showModal();
    nameInput.focus();
    nameInput.select();
  }

  function closeNameDialog() {
    state.nameDialog = null;
    nameDialog.close();
  }

  nameCancel.addEventListener("click", closeNameDialog);
  nameDialog.addEventListener("click", (event) => {
    if (event.target === nameDialog) closeNameDialog();
  });

  nameForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const config = state.nameDialog;
    if (!config || nameSubmit.disabled) return;
    const name = nameInput.value.trim();
    if (!name) {
      toast("Le nom ne peut pas être vide.", "error");
      return;
    }
    nameSubmit.disabled = true;
    const previousLabel = nameSubmit.textContent;
    nameSubmit.textContent = "Enregistrement…";
    try {
      let response;
      if (config.mode === "folder-create") {
        response = await fetch("/api/media/folders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, parentId: config.parentId ?? null }),
        });
      } else if (config.mode === "folder-rename") {
        response = await fetch(`/api/media/folders/${encodeURIComponent(config.folderId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
      } else {
        response = await fetch(`/api/media/${encodeURIComponent(config.itemId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: name }),
        });
      }
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      nameDialog.close();
      state.nameDialog = null;
      await load({ silent: true });
      toast(
        config.mode === "folder-create"
          ? "Dossier créé."
          : config.mode === "folder-rename"
            ? "Dossier renommé."
            : "Média renommé.",
        "ok"
      );
    } catch (err) {
      toast(`Enregistrement impossible : ${err.message}`, "error");
      nameSubmit.disabled = false;
      nameSubmit.textContent = previousLabel;
    }
  });

  function buildMoveChoices(selectedFolderId) {
    const options = [{ id: null, label: "Sans dossier", depth: 0, hint: "Aucun dossier" }];
    const walk = (parentId, depth) => {
      const children = sortedFolders(
        state.folders.filter((folder) => (folder.parentId || null) === parentId)
      );
      for (const folder of children) {
        options.push({ id: folder.id, label: folder.name, depth });
        walk(folder.id, depth + 1);
      }
    };
    walk(null, 0);
    return options
      .map((option) => {
        const checked = (option.id || null) === (selectedFolderId || null);
        return `<label class="media-radio media-radio-row" style="--depth:${option.depth}">
          <input type="radio" name="mediaMoveTarget" value="${option.id ? escapeHtml(option.id) : "__none__"}" ${checked ? "checked" : ""} />
          <span>
            <strong>${escapeHtml(option.label)}</strong>
            <small>${option.id ? (folderPathLabel(option.id) || "Dossier") : "Retirer du dossier actuel"}</small>
          </span>
        </label>`;
      })
      .join("");
  }

  function openMoveDialog(item) {
    state.moveItemId = item.id;
    moveTitle.textContent = `Déplacer « ${item.name} »`;
    moveText.textContent = "Choisis le dossier de destination dans ton espace.";
    moveList.innerHTML = buildMoveChoices(item.folderId || null);
    moveError.hidden = true;
    moveError.textContent = "";
    moveOk.disabled = false;
    moveOk.textContent = "Déplacer";
    moveDialog.showModal();
  }

  function closeMoveDialog() {
    state.moveItemId = null;
    moveDialog.close();
  }

  moveCancel.addEventListener("click", closeMoveDialog);
  moveDialog.addEventListener("click", (event) => {
    if (event.target === moveDialog) closeMoveDialog();
  });

  moveOk.addEventListener("click", async () => {
    const item = itemById(state.moveItemId);
    if (!item || moveOk.disabled) return;
    const selected = moveList.querySelector('input[name="mediaMoveTarget"]:checked');
    if (!selected) return;
    const value = selected.value === "__none__" ? null : selected.value;
    moveOk.disabled = true;
    moveOk.textContent = "Déplacement…";
    moveError.hidden = true;
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId: value }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      moveDialog.close();
      state.moveItemId = null;
      await load({ silent: true });
      const destination = value ? folderById(value) : null;
      toast(
        destination
          ? `« ${item.name} » déplacé dans « ${destination.name} ».`
          : `« ${item.name} » retiré de son dossier.`,
        "ok"
      );
    } catch (err) {
      moveError.textContent = `Déplacement impossible : ${err.message}`;
      moveError.hidden = false;
      moveOk.disabled = false;
      moveOk.textContent = "Déplacer";
    }
  });

  function openDeleteFolderDialog(folder) {
    state.deleteFolderId = folder.id;
    const ids = descendantFolderIds(folder.id);
    const totalItems = state.items.filter(
      (item) => item.folderId && ids.has(item.folderId)
    ).length;
    deleteFolderTitle.textContent = `Supprimer « ${folder.name} » ?`;
    deleteFolderText.textContent =
      totalItems > 0
        ? `Ce dossier contient ${plural(totalItems, "média")}. Choisis ce qu'ils deviennent :`
        : "Ce dossier est vide. Il sera supprimé, sans toucher aux autres dossiers.";
    deleteFolderChoices.hidden = totalItems === 0;
    const defaultMode = deleteFolderChoices.querySelector('input[value="unfile"]');
    if (defaultMode) defaultMode.checked = true;
    deleteFolderError.hidden = true;
    deleteFolderError.textContent = "";
    deleteFolderOk.disabled = false;
    deleteFolderOk.textContent = "Supprimer le dossier";
    deleteFolderDialog.showModal();
  }

  function closeDeleteFolderDialog() {
    state.deleteFolderId = null;
    deleteFolderDialog.close();
  }

  deleteFolderCancel.addEventListener("click", closeDeleteFolderDialog);
  deleteFolderDialog.addEventListener("click", (event) => {
    if (event.target === deleteFolderDialog) closeDeleteFolderDialog();
  });

  deleteFolderOk.addEventListener("click", async () => {
    const folder = folderById(state.deleteFolderId);
    if (!folder || deleteFolderOk.disabled) return;
    const choice = deleteFolderChoices.querySelector('input[name="mediaDeleteMode"]:checked');
    const mode = choice?.value === "trash" ? "trash" : "unfile";
    deleteFolderOk.disabled = true;
    deleteFolderOk.textContent = "Suppression…";
    deleteFolderError.hidden = true;
    try {
      const response = await fetch(
        `/api/media/folders/${encodeURIComponent(folder.id)}?contents=${mode}`,
        { method: "DELETE" }
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      deleteFolderDialog.close();
      state.deleteFolderId = null;
      if (
        state.currentFolderId &&
        Array.isArray(payload.removedFolderIds) &&
        payload.removedFolderIds.includes(state.currentFolderId)
      ) {
        state.currentFolderId = null;
      }
      await load({ silent: true });
      const moved = Number(payload.movedItems) || 0;
      if (moved === 0) {
        toast("Dossier supprimé.", "ok");
      } else if (mode === "trash") {
        toast(
          `Dossier supprimé : ${plural(moved, "média")} mis à la corbeille.`,
          "ok"
        );
      } else {
        toast(`Dossier supprimé : ${plural(moved, "média")} déplacé${moved > 1 ? "s" : ""} vers « Sans dossier ».`, "ok");
      }
    } catch (err) {
      deleteFolderError.textContent = `Suppression impossible : ${err.message}`;
      deleteFolderError.hidden = false;
      deleteFolderOk.disabled = false;
      deleteFolderOk.textContent = "Supprimer le dossier";
    }
  });

  function openDeleteItemDialog(item) {
    state.deleteItemId = item.id;
    deleteItemTitle.textContent = `Supprimer « ${item.name} » ?`;
    deleteItemText.textContent =
      "Le média et tous ses fichiers seront supprimés définitivement.";
    deleteItemError.hidden = true;
    deleteItemError.textContent = "";
    deleteItemOk.disabled = false;
    deleteItemOk.textContent = "Supprimer définitivement";
    deleteItemDialog.showModal();
  }

  function closeDeleteItemDialog() {
    state.deleteItemId = null;
    deleteItemDialog.close();
  }

  deleteItemCancel.addEventListener("click", closeDeleteItemDialog);
  deleteItemDialog.addEventListener("click", (event) => {
    if (event.target === deleteItemDialog) closeDeleteItemDialog();
  });

  deleteItemOk.addEventListener("click", async () => {
    const item = itemById(state.deleteItemId);
    if (!item || deleteItemOk.disabled) return;
    deleteItemOk.disabled = true;
    deleteItemOk.textContent = "Suppression…";
    deleteItemError.hidden = true;
    try {
      const response = await fetch(`/api/contents/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      deleteItemDialog.close();
      state.deleteItemId = null;
      if (state.openItemId === item.id) {
        state.openItemId = null;
        state.playingItemId = null;
      }
      await load({ silent: true });
      window.TkContents?.refreshIfLoaded?.();
      toast("Média supprimé.", "ok");
    } catch (err) {
      deleteItemError.textContent = `Suppression impossible : ${err.message}`;
      deleteItemError.hidden = false;
      deleteItemOk.disabled = false;
      deleteItemOk.textContent = "Supprimer définitivement";
    }
  });

  async function openCoverDialog(item) {
    if (!Array.isArray(item.segments)) await ensureSegments(item);
    state.coverItemId = item.id;
    coverDialogError.hidden = true;
    coverDialogError.textContent = "";
    const segments = Array.isArray(item.segments) ? item.segments : [];
    coverList.innerHTML =
      segments.length > 0
        ? segments
            .map(
              (segment, index) => `
            <button type="button" class="media-cover-option" data-segment-name="${escapeHtml(segment.segment || segment.name || "")}">
              <span class="media-cover-index">${index + 1}</span>
              <span class="media-cover-text">
                <strong>Image ${index + 1}</strong>
                <small>${escapeHtml(segment.name || segment.segment || "")}</small>
              </span>
            </button>`
            )
            .join("")
        : '<p class="muted">Aucune image n\'est associée à ce contenu.</p>';
    coverDialog.showModal();
  }

  function closeCoverDialog() {
    state.coverItemId = null;
    coverDialog.close();
  }

  coverCancel.addEventListener("click", closeCoverDialog);
  coverDialog.addEventListener("click", (event) => {
    if (event.target === coverDialog) closeCoverDialog();
  });

  coverList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-segment-name]");
    if (!button || button.disabled) return;
    const item = itemById(state.coverItemId);
    if (!item) return;
    const buttons = [...coverList.querySelectorAll("[data-segment-name]")];
    buttons.forEach((entry) => {
      entry.disabled = true;
    });
    coverDialogError.hidden = true;
    button.classList.add("is-loading");
    try {
      const response = await fetch(
        `/api/media/${encodeURIComponent(item.id)}/cover/from-video`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ segmentName: button.dataset.segmentName }),
        }
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      coverDialog.close();
      state.coverItemId = null;
      await load({ silent: true });
      toast("Couverture extraite et enregistrée.", "ok");
    } catch (err) {
      coverDialogError.textContent = `Extraction impossible : ${err.message}`;
      coverDialogError.hidden = false;
      buttons.forEach((entry) => {
        entry.disabled = false;
        entry.classList.remove("is-loading");
      });
    }
  });

  // ---------- Formulaire fiche + couverture ----------

  panel.addEventListener("submit", async (event) => {
    const form = event.target;
    if (form?.id !== "mediaInfoForm") return;
    event.preventDefault();
    const item = itemById(state.openItemId);
    if (!item) return;
    const titleInput = $("mediaTitleInput");
    const descriptionInput = $("mediaDescriptionInput");
    const saveBtn = $("mediaInfoSave");
    const title = titleInput.value.trim();
    if (!title) {
      toast("Le titre ne peut pas être vide.", "error");
      titleInput.focus();
      return;
    }
    saveBtn.disabled = true;
    saveBtn.textContent = "Enregistrement…";
    try {
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, description: descriptionInput.value }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      window.TkContents?.refreshIfLoaded?.();
      toast("Fiche média enregistrée.", "ok");
    } catch (err) {
      toast(`Enregistrement impossible : ${err.message}`, "error");
      const currentSave = $("mediaInfoSave");
      if (currentSave) {
        currentSave.disabled = false;
        currentSave.textContent = "Enregistrer";
      }
    }
  });

  // Une couverture dont le fichier a disparu ne casse pas la fiche :
  // l'image est remplacée par un visuel de secours et un message clair s'affiche.
  function handleBrokenCover(img) {
    const poster = img.closest(".media-poster");
    if (poster) {
      img.remove();
      const empty = document.createElement("div");
      empty.className = "media-poster-empty";
      empty.innerHTML = `${ICON.image}<span>Couverture indisponible</span>`;
      poster.appendChild(empty);
      const notice = document.getElementById("mediaCoverError");
      if (notice) {
        notice.textContent =
          "Couverture introuvable sur le stockage. Choisis une nouvelle image ou réessaie plus tard.";
        notice.hidden = false;
      }
    }
    const preview = img.closest(".media-preview");
    if (preview) {
      img.remove();
      if (!preview.querySelector(".media-preview-placeholder")) {
        const placeholder = document.createElement("div");
        placeholder.className = "media-preview-placeholder";
        placeholder.setAttribute("aria-hidden", "true");
        placeholder.innerHTML = ICON.film;
        preview.prepend(placeholder);
      }
    }
    const card = img.closest(".media-card-cover");
    if (card) {
      img.remove();
      if (!card.querySelector(".media-card-cover-empty")) {
        const empty = document.createElement("span");
        empty.className = "media-card-cover-empty";
        empty.setAttribute("aria-hidden", "true");
        empty.innerHTML = ICON.film;
        card.prepend(empty);
      }
    }
    const thumb = img.closest(".media-thumb");
    if (thumb) {
      img.remove();
      if (!thumb.querySelector(".media-thumb-placeholder")) {
        const placeholder = document.createElement("span");
        placeholder.className = "media-thumb-placeholder";
        placeholder.setAttribute("aria-hidden", "true");
        placeholder.innerHTML = ICON.film;
        thumb.prepend(placeholder);
      }
    }
  }

  for (const container of [panel, detail]) {
    container.addEventListener(
      "error",
      (event) => {
        const img = event.target;
        if (img instanceof HTMLImageElement && img.closest(".media-poster, .media-preview, .media-card-cover, .media-thumb")) {
          handleBrokenCover(img);
        }
      },
      true
    );
  }

  detail.addEventListener("change", async (event) => {
    if (event.target?.id !== "mediaCoverInput") return;
    const item = itemById(state.openItemId);
    const file = event.target.files?.[0];
    if (!item || !file) return;
    const errorEl = $("mediaCoverError");
    const showCoverError = (message) => {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.hidden = false;
    };
    if (errorEl) {
      errorEl.hidden = true;
      errorEl.textContent = "";
    }
    if (file.size > 2 * 1024 * 1024) {
      showCoverError("Image trop volumineuse (2 Mo maximum).");
      toast("Image trop volumineuse (2 Mo maximum).", "error");
      return;
    }
    const okType =
      !file.type ||
      file.type.startsWith("image/");
    if (!okType) {
      showCoverError("Format d'image non pris en charge : utilise une image.");
      toast("Format d'image non pris en charge.", "error");
      return;
    }
    const buttons = [...detail.querySelectorAll(".media-poster-actions button")];
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      const body = new FormData();
      body.append("cover", file, file.name);
      const response = await fetch(`/api/media/${encodeURIComponent(item.id)}/cover`, {
        method: "POST",
        body,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      await load({ silent: true });
      toast("Couverture enregistrée.", "ok");
    } catch (err) {
      showCoverError(`Couverture impossible : ${err.message}`);
      toast(`Couverture impossible : ${err.message}`, "error");
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  });

  // ---------- Délégation de clics dans l'onglet ----------

  panel.addEventListener("click", (event) => {
    const actionEl = event.target.closest("[data-action]");
    if (!actionEl || !panel.contains(actionEl)) return;
    const action = actionEl.dataset.action;
    if (!action || action === "none") return;
    const rowEl = actionEl.closest(".media-row, .media-card");
    const rowItem = rowEl ? itemById(rowEl.dataset.id) : null;
    const item = rowItem || (state.openItemId ? itemById(state.openItemId) : null);
    const folderId =
      actionEl.dataset.folderId ||
      actionEl.closest("[data-folder-id]")?.dataset.folderId ||
      null;

    if (action === "select-entry") {
      const kind = actionEl.dataset.entryKind;
      const entryId = actionEl.dataset.entryId;
      if (!entryId || !["folder", "item", "special"].includes(kind)) return;
      state.selection = { kind, id: entryId };
      refreshSelectionUi();
      return;
    }
    if (action === "clear-selection") {
      clearSelection();
      return;
    }
    if (action === "new-folder") {
      startNewFolder();
      return;
    }
    const selection = resolveSelection();
    if (action === "sel-rename-folder") {
      const folder = selection?.kind === "folder" ? selection.folder : folderById(folderId);
      if (!folder) return;
      openNameDialog({
        mode: "folder-rename",
        folderId: folder.id,
        title: "Renommer le dossier",
        label: "Nom du dossier",
        value: folder.name,
        submitLabel: "Enregistrer",
      });
      return;
    }
    if (action === "sel-delete-folder") {
      const folder = selection?.kind === "folder" ? selection.folder : folderById(folderId);
      if (folder) openDeleteFolderDialog(folder);
      return;
    }
    if (action === "sel-open-item") {
      if (selection?.kind === "item") openDetail(selection.item.id);
      return;
    }
    if (action === "sel-play-item") {
      if (selection?.kind === "item") playItem(selection.item);
      return;
    }
    if (action === "sel-rename-item") {
      const item = selection?.kind === "item" ? selection.item : null;
      if (!item || !canRenameItem(item)) return;
      openNameDialog({
        mode: "item-rename",
        itemId: item.id,
        title: "Renommer le média",
        label: "Titre",
        value: item.name,
        submitLabel: "Enregistrer",
      });
      return;
    }
    if (action === "sel-move-item") {
      if (selection?.kind === "item") openMoveDialog(selection.item);
      return;
    }
    if (action === "sel-delete-item") {
      if (selection?.kind === "item") openDeleteItemDialog(selection.item);
      return;
    }
    if (action === "sel-cancel-item") {
      if (selection?.kind === "item") requestCancelConversion(selection.item);
      return;
    }
    if (action === "sel-restore-item") {
      if (selection?.kind === "item") {
        state.selection = null;
        restoreItem(selection.item);
      }
      return;
    }

    if (action === "go-root" || action === "clear-search") {
      if (action === "clear-search") {
        state.search = "";
        searchInput.value = "";
        render();
      } else {
        navigateRoot();
      }
      return;
    }
    if (action === "go-folder") {
      if (folderId) navigateFolder(folderId);
      return;
    }
    if (action === "open-folder") {
      if (folderId) navigateFolder(folderId);
      return;
    }
    if (action === "open-item") {
      if (item) openDetail(item.id);
      return;
    }
    if (action === "folder-menu") {
      const folder = folderById(folderId);
      if (folder) openFolderMenu(folder, actionEl);
      return;
    }
    if (action === "folder-share") {
      const folder = folderById(folderId);
      if (folder) openFolderShareDialog(folder);
      return;
    }
    if (action === "folder-copy-link") {
      const folder = folderById(folderId);
      if (folder) copyFolderLink(folder);
      return;
    }
    if (action === "item-menu") {
      if (item) openItemMenu(item, actionEl);
      return;
    }
    if (action === "share-item") {
      if (item) copyPlayerLink(item);
      return;
    }
    if (action === "restore-item") {
      if (item) restoreItem(item);
      return;
    }
    if (action === "play") {
      if (item) playItem(item);
      return;
    }
    if (action === "copy-link") {
      if (item) copyPlayerLink(item);
      return;
    }
    if (action === "reset-public-link") {
      if (item) resetPublicLink(item);
      return;
    }
    if (action === "copy-m3u8") {
      if (item) copyM3u8(item);
      return;
    }
    if (action === "archive") {
      if (item) exportArchive(item);
      return;
    }
    if (action === "backup") {
      if (item) sendBackup(item);
      return;
    }
    if (action === "resume") {
      if (item) resumeContent(item);
      return;
    }
    if (action === "cancel-conversion") {
      if (item) requestCancelConversion(item);
      return;
    }
    if (action === "move") {
      if (item) openMoveDialog(item);
      return;
    }
    if (action === "detail-tab") {
      state.detailTab = actionEl.dataset.tab === "files" ? "files" : "info";
      renderDetail();
      return;
    }
    if (action === "cover-upload") {
      $("mediaCoverInput")?.click();
      return;
    }
    if (action === "cover-video") {
      if (item) openCoverDialog(item);
      return;
    }
    if (action === "cover-remove") {
      if (item) removeCover(item);
    }
  });

  // ---------- Barre d'outils ----------

  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    if (state.openItemId) {
      state.openItemId = null;
      state.playingItemId = null;
    }
    render();
  });

  sortSelect.addEventListener("change", () => {
    state.sort = sortSelect.value;
    render();
  });

  function startNewFolder() {
    const inFolder = isRealFolderId(state.currentFolderId) ? state.currentFolderId : null;
    openNameDialog({
      mode: "folder-create",
      parentId: inFolder,
      title: inFolder ? "Nouveau sous-dossier" : "Nouveau dossier",
      label: inFolder ? "Nom du sous-dossier" : "Nom du dossier",
      placeholder: inFolder ? `Dans « ${folderById(inFolder)?.name || ""} »` : "Ex. Film, Série, Projets…",
      submitLabel: "Créer le dossier",
    });
  }

  newFolderBtn.addEventListener("click", startNewFolder);
  upBtn.addEventListener("click", goUp);

  // Double-clic dans la liste (ou la grille) : ouvre le dossier ou la fiche.
  listEl.addEventListener("dblclick", (event) => {
    const entry = event.target?.closest?.(".media-entry");
    if (!entry) return;
    const kind = entry.dataset.entryKind;
    const entryId = entry.dataset.entryId;
    if (kind === "folder") {
      if (entryId) navigateFolder(entryId);
      return;
    }
    if (kind === "special") {
      navigateFolder("trash");
      return;
    }
    if (kind === "item") {
      const item = itemById(entryId);
      if (item && !item.trashedAt) openDetail(item.id);
    }
  });

  // Glisser-déposer : un média se dépose sur un dossier, dans le fil
  // d'Ariane (dossier parent) ou dans la zone de la liste courante.
  let draggedItemId = null;
  let draggedEl = null;
  let dropTargetEl = null;

  function clearDropTarget() {
    if (dropTargetEl) dropTargetEl.classList.remove("is-drop-target");
    dropTargetEl = null;
  }

  function dropTargetFrom(target) {
    return target?.closest?.("[data-drop-folder]") || null;
  }

  panel.addEventListener("dragstart", (event) => {
    const entry = event.target?.closest?.(".media-entry[data-entry-kind='item']");
    const item = entry ? itemById(entry.dataset.entryId) : null;
    if (!entry || !item || item.trashedAt) {
      event.preventDefault?.();
      return;
    }
    draggedItemId = item.id;
    draggedEl = entry;
    entry.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
      try {
        event.dataTransfer.setData("application/x-tkcdn-media", item.id);
      } catch {
        // type personnalisé refusé par certains navigateurs
      }
    }
  });

  panel.addEventListener("dragend", () => {
    if (draggedEl) draggedEl.classList.remove("is-dragging");
    draggedEl = null;
    draggedItemId = null;
    clearDropTarget();
  });

  panel.addEventListener("dragover", (event) => {
    if (!draggedItemId) return;
    const target = dropTargetFrom(event.target);
    if (!target) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    if (dropTargetEl !== target) {
      clearDropTarget();
      dropTargetEl = target;
      dropTargetEl.classList.add("is-drop-target");
    }
  });

  panel.addEventListener("dragleave", (event) => {
    if (!dropTargetEl) return;
    if (event.target === dropTargetEl && !dropTargetEl.contains?.(event.relatedTarget)) {
      clearDropTarget();
    }
  });

  panel.addEventListener("drop", (event) => {
    if (!draggedItemId) return;
    const target = dropTargetFrom(event.target);
    if (!target) return;
    event.preventDefault();
    const itemId = draggedItemId;
    const rawFolder = target.dataset.dropFolder;
    const folderId = rawFolder === "__root__" ? null : rawFolder || null;
    if (draggedEl) draggedEl.classList.remove("is-dragging");
    draggedEl = null;
    draggedItemId = null;
    clearDropTarget();
    moveItemToFolder(itemById(itemId), folderId);
  });

  function setView(view) {
    state.view = view === "grid" ? "grid" : "list";
    try {
      localStorage.setItem("tkcdn:mediaView", state.view);
    } catch {
      // stockage local indisponible
    }
    render();
  }

  viewListBtn.addEventListener("click", () => setView("list"));
  viewGridBtn.addEventListener("click", () => setView("grid"));

  refreshBtn.addEventListener("click", () => {
    load({ silent: state.openItemId !== null });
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

  window.TkMedia = {
    init() {
      if (!state.loaded && !state.loading) load();
    },
    activate() {
      // Ne recharge pas la liste à chaque aller-retour entre onglets : elle
      // est relue si elle n'est pas chargée ou si elle date de plus de 10 s.
      if (state.loading) return;
      if (!state.loaded) return load();
      if (Date.now() - (state.loadedAt || 0) > 10_000) load({ silent: true });
    },
    refreshIfLoaded() {
      if (!state.loaded) return;
      if (state.loading) {
        state.reloadQueued = true;
        return;
      }
      load({ silent: true });
    },
  };
})();
