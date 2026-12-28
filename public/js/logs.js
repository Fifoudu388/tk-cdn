// Onglet Journaux (administrateur) : derniers messages du serveur, filtre
// texte/niveau, rafraîchissement automatique doux (5 s) uniquement quand
// l'onglet est ouvert et la page visible, copie d'une ligne ou de l'affichage.
(() => {
  const $ = (id) => document.getElementById(id);

  const listEl = $("logsList");
  const emptyEl = $("logsEmpty");
  const statusEl = $("logsStatus");
  const errorEl = $("logsError");
  const searchEl = $("logsFilterText");
  const levelEl = $("logsFilterLevel");
  const refreshBtn = $("logsRefresh");
  const copyAllBtn = $("logsCopyAll");

  const AUTO_REFRESH_MS = 5000;
  const DISPLAY_LIMIT = 500;
  const LEVEL_LABELS = { info: "INFO", warn: "AVERT.", error: "ERREUR" };

  const state = {
    active: false,
    loaded: false,
    loading: false,
    entries: [],
    latestSeq: 0,
    filterKey: "",
    autoTimer: null,
    debounceTimer: null,
    pendingReload: false,
    lastUpdated: null,
  };

  const dateTimeFmt = new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const timeFmt = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function levelFor(raw) {
    return Object.prototype.hasOwnProperty.call(LEVEL_LABELS, raw) ? raw : "info";
  }

  function labelFor(level) {
    return LEVEL_LABELS[levelFor(level)];
  }

  function formatDateTime(at) {
    const date = new Date(Number(at) || Date.now());
    return Number.isNaN(date.getTime()) ? "—" : dateTimeFmt.format(date);
  }

  function formatEntry(entry) {
    return `${formatDateTime(entry.at)} [${labelFor(entry.level)}] ${entry.text}`;
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Repli ci-dessous (permission refusée ou contexte non sécurisé).
    }
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand?.("copy") !== false;
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function flashButton(button, text) {
    if (!button) return;
    if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
    button.textContent = text;
    clearTimeout(button._logsFlashTimer);
    button._logsFlashTimer = setTimeout(() => {
      button.textContent = button.dataset.originalLabel || "";
    }, 1500);
  }

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || "";
    errorEl.hidden = !message;
  }

  function readFilter() {
    const q = String(searchEl?.value || "").trim();
    const level = String(levelEl?.value || "");
    return { q, level, key: `${level}|${q.toLowerCase()}` };
  }

  function updateStatus() {
    if (!statusEl) return;
    const count = state.entries.length;
    const parts = [`${count} ligne${count > 1 ? "s" : ""} affichée${count > 1 ? "s" : ""}`];
    if (state.lastUpdated) parts.push(`maj ${timeFmt.format(new Date(state.lastUpdated))}`);
    if (state.active && !document.hidden) parts.push("auto 5 s");
    statusEl.textContent = parts.join(" · ");
  }

  function lineHtml(entry) {
    const level = levelFor(entry.level);
    const iso = new Date(Number(entry.at) || Date.now()).toISOString();
    return `
      <article class="log-line level-${level}" data-log-seq="${Number(entry.seq)}">
        <time class="log-time" datetime="${escapeHtml(iso)}" title="${escapeHtml(formatDateTime(entry.at))}">${escapeHtml(formatDateTime(entry.at))}</time>
        <span class="log-level">${escapeHtml(labelFor(level))}</span>
        <pre class="log-text">${escapeHtml(entry.text)}</pre>
        <button type="button" class="btn ghost btn-sm log-copy" data-log-copy="${Number(entry.seq)}" title="Copier cette ligne" aria-label="Copier cette ligne">Copier</button>
      </article>`;
  }

  function render({ preserveScroll = false } = {}) {
    if (!listEl) return;
    const previousTop = listEl.scrollTop;
    const previousHeight = listEl.scrollHeight;
    const wasAtTop = previousTop <= 4;
    listEl.innerHTML = state.entries.map(lineHtml).join("");
    if (emptyEl) emptyEl.hidden = state.entries.length > 0;
    if (preserveScroll && !wasAtTop && previousHeight > 0) {
      // Garde le même endroit de lecture quand de nouvelles lignes arrivent en haut.
      listEl.scrollTop = previousTop + Math.max(0, listEl.scrollHeight - previousHeight);
    } else if (!preserveScroll) {
      listEl.scrollTop = 0;
    }
    updateStatus();
  }

  async function load({ mode = "incremental", preserveScroll = false } = {}) {
    if (state.loading) {
      if (mode !== "incremental") state.pendingReload = true;
      return;
    }
    const filter = readFilter();
    const incremental =
      mode === "incremental" &&
      state.loaded &&
      state.latestSeq > 0 &&
      filter.key === state.filterKey;
    state.loading = true;
    const params = new URLSearchParams();
    if (filter.level) params.set("level", filter.level);
    if (filter.q) params.set("q", filter.q);
    if (incremental) params.set("after", String(state.latestSeq));
    params.set("limit", String(DISPLAY_LIMIT));
    try {
      const response = await fetch(`/api/logs?${params.toString()}`, { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      const incoming = (Array.isArray(payload.logs) ? payload.logs : []).filter(
        (entry) => entry && Number.isFinite(entry.seq)
      );
      const latestSeq = Number(payload.latestSeq) || 0;
      if (incremental) {
        const fresh = incoming.filter((entry) => entry.seq > state.latestSeq);
        const known = new Set(state.entries.map((entry) => entry.seq));
        const newOnes = fresh.filter((entry) => !known.has(entry.seq));
        state.latestSeq = Math.max(
          state.latestSeq,
          latestSeq,
          ...fresh.map((entry) => entry.seq)
        );
        if (newOnes.length > 0) {
          state.entries = [...newOnes, ...state.entries].slice(0, DISPLAY_LIMIT);
          render({ preserveScroll: true });
        } else {
          updateStatus();
        }
      } else {
        state.entries = incoming.slice(0, DISPLAY_LIMIT);
        state.latestSeq = latestSeq;
        state.loaded = true;
        state.filterKey = filter.key;
        render({ preserveScroll });
      }
      showError("");
    } catch (err) {
      showError(`Impossible de lire les journaux : ${err.message || "erreur inconnue"}`);
    } finally {
      state.loading = false;
      state.lastUpdated = Date.now();
      updateStatus();
      if (state.pendingReload) {
        state.pendingReload = false;
        void load({ mode: "full", preserveScroll: true });
      }
    }
  }

  function stopAuto() {
    if (state.autoTimer) {
      clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
    updateStatus();
  }

  function startAuto() {
    if (state.autoTimer || !state.active || document.hidden) return;
    state.autoTimer = setInterval(() => {
      if (!state.active || document.hidden) return;
      void load({ mode: "incremental" });
    }, AUTO_REFRESH_MS);
    updateStatus();
  }

  listEl?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-log-copy]");
    if (!button) return;
    const seq = Number(button.dataset.logCopy);
    const entry = state.entries.find((item) => Number(item.seq) === seq);
    if (!entry) return;
    void copyText(formatEntry(entry)).then((ok) => {
      flashButton(button, ok ? "Copié" : "Échec");
    });
  });

  copyAllBtn?.addEventListener("click", () => {
    if (state.entries.length === 0) {
      flashButton(copyAllBtn, "Vide");
      return;
    }
    const text = state.entries.map(formatEntry).join("\n");
    void copyText(text).then((ok) => {
      flashButton(copyAllBtn, ok ? "Copié" : "Échec");
    });
  });

  refreshBtn?.addEventListener("click", () => {
    void load({ mode: "full", preserveScroll: true });
  });

  searchEl?.addEventListener("input", () => {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      void load({ mode: "full", preserveScroll: false });
    }, 250);
  });

  levelEl?.addEventListener("change", () => {
    clearTimeout(state.debounceTimer);
    void load({ mode: "full", preserveScroll: false });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopAuto();
    } else if (state.active) {
      void load({ mode: "incremental" });
      startAuto();
    }
  });

  window.TkLogs = {
    activate() {
      state.active = true;
      if (!state.loaded) void load({ mode: "full", preserveScroll: false });
      else void load({ mode: "incremental" });
      startAuto();
    },
    deactivate() {
      state.active = false;
      clearTimeout(state.debounceTimer);
      stopAuto();
    },
    refresh() {
      return load({ mode: "full", preserveScroll: true });
    },
  };
})();
