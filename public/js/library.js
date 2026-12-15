// Onglet Bibliothèque : liste les images envoyées à TikTok et permet de les supprimer.
(() => {
  const $ = (id) => document.getElementById(id);

  const grid = $("libGrid");
  const skeleton = $("libSkeleton");
  const empty = $("libEmpty");
  const toolbar = $("libToolbar");
  const selectAll = $("libSelectAll");
  const countEl = $("libCount");
  const refreshBtn = $("libRefresh");
  const deleteBtn = $("libDelete");
  const messageEl = $("libMessage");
  const badge = $("libraryBadge");

  const dialog = $("confirmDialog");
  const confirmTitle = $("confirmTitle");
  const confirmText = $("confirmText");
  const confirmList = $("confirmList");
  const confirmOk = $("confirmOk");
  const confirmCancel = $("confirmCancel");
  const toast = $("toast");

  const state = {
    items: [],
    selected: new Set(),
    loading: false,
    loaded: false,
    deleting: false,
  };

  const dateFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "short",
    year: "numeric",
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

  let toastTimer;
  function showToast(text, kind = "ok") {
    toast.textContent = text;
    toast.dataset.kind = kind;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 4500);
  }

  window.TkToast = showToast;

  function showMessage(text) {
    messageEl.textContent = text;
    messageEl.hidden = !text;
  }

  function plural(n, word) {
    return `${n} ${word}${n > 1 ? "s" : ""}`;
  }

  function cardHtml(item) {
    const checked = state.selected.has(item.fileId);
    const date = item.createdAt
      ? dateFmt.format(new Date(`${item.createdAt}T00:00:00`))
      : "Date inconnue";
    const isSegment = /-seg_\d+$/.test(item.name);
    const dims = item.width && item.height ? `${item.width} × ${item.height} px` : "";
    const thumb = item.imageUrl
      ? `<img src="${escapeHtml(item.imageUrl)}" alt="Aperçu de ${escapeHtml(item.name)}" loading="lazy" />`
      : `<span class="thumb-empty">Pas d'aperçu</span>`;

    return `
      <label class="lib-card${checked ? " is-selected" : ""}" data-id="${escapeHtml(item.fileId)}">
        <input class="lib-check" type="checkbox" ${checked ? "checked" : ""} aria-label="Sélectionner ${escapeHtml(item.name)}" />
        <span class="lib-check-ui" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7" /></svg>
        </span>
        <span class="thumb">${thumb}</span>
        <span class="lib-meta">
          <span class="lib-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          <span class="lib-sub">
            ${isSegment ? '<span class="tag">segment</span>' : ""}
            <span>${date}</span>
            ${dims ? `<span>·</span><span>${dims}</span>` : ""}
          </span>
        </span>
      </label>`;
  }

  function updateSelectionUi() {
    const total = state.items.length;
    const count = state.selected.size;

    countEl.textContent =
      count > 0 ? `${count} sélectionnée${count > 1 ? "s" : ""} sur ${total}` : plural(total, "image");
    deleteBtn.disabled = count === 0 || state.deleting;
    deleteBtn.querySelector("span").textContent = state.deleting ? "Suppression…" : "Supprimer";

    selectAll.checked = total > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
  }

  function render() {
    skeleton.hidden = true;
    const items = state.items;

    badge.hidden = items.length === 0;
    badge.textContent = items.length;

    empty.hidden = items.length !== 0;
    toolbar.hidden = items.length === 0;
    grid.innerHTML = items.map(cardHtml).join("");
    updateSelectionUi();
  }

  function renderSkeleton() {
    skeleton.innerHTML = Array.from(
      { length: 6 },
      () => `
        <div class="lib-card skeleton" aria-hidden="true">
          <div class="thumb sk"></div>
          <div class="lib-meta">
            <div class="sk-line"></div>
            <div class="sk-line short"></div>
          </div>
        </div>`
    ).join("");
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    showMessage("");
    empty.hidden = true;
    toolbar.hidden = true;
    grid.innerHTML = "";
    skeleton.hidden = false;
    renderSkeleton();
    refreshBtn.disabled = true;

    try {
      const response = await fetch("/api/library");
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);

      state.items = Array.isArray(payload.images) ? payload.images : [];
      state.loaded = true;

      const existing = new Set(state.items.map((item) => item.fileId));
      state.selected = new Set([...state.selected].filter((id) => existing.has(id)));

      render();
    } catch (err) {
      skeleton.hidden = true;
      showMessage(`Impossible de charger la bibliothèque : ${err.message}`);
    } finally {
      state.loading = false;
      refreshBtn.disabled = false;
    }
  }

  // ---------- Sélection ----------

  grid.addEventListener("change", (event) => {
    const checkbox = event.target;
    if (!checkbox.classList.contains("lib-check")) return;
    const card = checkbox.closest(".lib-card");
    const id = card?.dataset.id;
    if (!id) return;

    if (checkbox.checked) state.selected.add(id);
    else state.selected.delete(id);
    card.classList.toggle("is-selected", checkbox.checked);
    updateSelectionUi();
  });

  selectAll.addEventListener("change", () => {
    const all = selectAll.checked;
    state.selected = all ? new Set(state.items.map((item) => item.fileId)) : new Set();
    for (const card of grid.querySelectorAll(".lib-card")) {
      const checkbox = card.querySelector(".lib-check");
      if (checkbox) checkbox.checked = all;
      card.classList.toggle("is-selected", all);
    }
    updateSelectionUi();
  });

  refreshBtn.addEventListener("click", () => {
    state.selected.clear();
    load();
  });

  // ---------- Suppression ----------

  deleteBtn.addEventListener("click", () => {
    const chosen = state.items.filter((item) => state.selected.has(item.fileId));
    if (chosen.length === 0) return;

    confirmTitle.textContent =
      chosen.length === 1 ? "Supprimer cette image ?" : `Supprimer ces ${chosen.length} images ?`;
    confirmText.textContent = "Ces images seront retirées de ta bibliothèque TikTok Business.";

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

    try {
      const response = await fetch("/api/library", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(payload.results)) {
        throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      }

      const okIds = new Set(payload.results.filter((r) => r.ok).map((r) => r.fileId));
      const failed = payload.results.filter((r) => !r.ok);

      state.items = state.items.filter((item) => !okIds.has(item.fileId));
      for (const id of okIds) state.selected.delete(id);
      dialog.close();
      render();

      if (failed.length === 0) {
        showToast(`${plural(okIds.size, "image")} supprimée${okIds.size > 1 ? "s" : ""}.`, "ok");
      } else if (okIds.size === 0) {
        showMessage(`Suppression impossible : ${failed[0].error}`);
        showToast("Aucune image supprimée.", "error");
      } else {
        showMessage(`${failed.length} suppression(s) ont échoué : ${failed[0].error}`);
        showToast(`${okIds.size} supprimée(s), ${failed.length} en échec.`, "error");
      }
    } catch (err) {
      dialog.close();
      showMessage(`Suppression impossible : ${err.message}`);
      showToast("La suppression a échoué.", "error");
    } finally {
      state.deleting = false;
      confirmOk.disabled = false;
      confirmOk.textContent = "Supprimer définitivement";
      updateSelectionUi();
    }
  });

  // ---------- Point d'entrée ----------

  window.TkLibrary = {
    activate() {
      if (!state.loaded && !state.loading) load();
    },
    refresh() {
      state.selected.clear();
      load();
    },
    refreshIfLoaded() {
      if (state.loaded) {
        state.selected.clear();
        load();
      }
    },
  };
})();
