// Scan complet du catalogue TikTok (onglet Journaux, administrateur) :
// bouton « Scan manuel » et affichage de l'état côté serveur (en cours,
// pages lues, curseur, segments restants, pause éventuelle, dernière erreur
// et détail par média). Le scan tourne côté serveur : recharger la page ou
// quitter le Dashboard ne l'interrompt pas.
(() => {
  const $ = (id) => document.getElementById(id);

  const stateEl = $("sweepState");
  const startBtn = $("sweepStartBtn");
  const restartBtn = $("sweepRestartBtn");
  const refreshBtn = $("sweepRefreshBtn");
  const messageEl = $("sweepMessage");
  const pagesEl = $("sweepPages");
  const cursorEl = $("sweepCursor");
  const remainingEl = $("sweepRemaining");
  const passesEl = $("sweepPasses");
  const errorEl = $("sweepError");
  const mediaEl = $("sweepMedia");

  if (!startBtn || !stateEl) return;

  const POLL_MS = 2000;
  const timeFmt = new Intl.DateTimeFormat("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const state = {
    active: false,
    timer: null,
    loading: false,
    busy: false,
    last: null,
  };

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[c]);
  }

  function showError(message) {
    if (!messageEl) return;
    messageEl.textContent = message || "";
    messageEl.hidden = !message;
  }

  function plural(count, singular, pluralForm) {
    return `${count} ${count > 1 ? pluralForm : singular}`;
  }

  function statusOf(payload) {
    if (payload.running) {
      if (payload.paused) return { label: `En pause (${payload.pauseSeconds} s)`, cls: "is-running" };
      return { label: "Scan en cours", cls: "is-running" };
    }
    if (payload.done) {
      if (payload.libraryComplete) {
        return payload.remainingSegments > 0
          ? { label: "Terminé — couverture complète", cls: "is-done" }
          : { label: "Terminé", cls: "is-done" };
      }
      if (payload.lastError) return { label: "Arrêté (erreur)", cls: "is-error" };
      return { label: "Terminé", cls: "is-done" };
    }
    return { label: "Inactif", cls: "" };
  }

  function renderMedia(media) {
    if (!mediaEl) return;
    const list = Array.isArray(media) ? media : [];
    const shown = list.filter((entry) => entry && (entry.remaining > 0 || entry.namedImages > 0));
    if (shown.length === 0) {
      mediaEl.innerHTML = "";
      return;
    }
    mediaEl.innerHTML = shown
      .map((entry) => {
        const id = entry.shortId || String(entry.id || "").slice(0, 8);
        const label = entry.label ? ` — ${escapeHtml(entry.label)}` : "";
        const named = Number(entry.namedImages) || 0;
        return `<li><strong>${escapeHtml(id)}</strong>${label} : ${plural(
          Number(entry.remaining) || 0,
          "segment restant",
          "segments restants"
        )} sur ${Number(entry.total) || 0} · ${plural(named, "image nommée vue", "images nommées vues")}</li>`;
      })
      .join("");
  }

  function render(payload) {
    if (!payload || typeof payload !== "object") return;
    state.last = payload;
    const status = statusOf(payload);
    stateEl.textContent = status.label;
    stateEl.className = `sweep-badge ${status.cls}`.trim();

    if (pagesEl) {
      const pages = Number(payload.pagesRead) || 0;
      pagesEl.textContent = payload.lastPage
        ? `${pages} (dernière page lue : ${payload.lastPage})`
        : String(pages);
    }
    if (cursorEl) {
      cursorEl.textContent = payload.cursor != null ? `page ${payload.cursor}` : "—";
    }
    if (remainingEl) {
      const remaining = Number(payload.remainingSegments) || 0;
      const total = Number(payload.totalSegments) || 0;
      remainingEl.textContent = total ? `${remaining} sur ${total}` : String(remaining);
    }
    if (passesEl) {
      const passes = Number(payload.passes) || 0;
      const at = payload.lastPassAt ? ` · dernier à ${timeFmt.format(new Date(payload.lastPassAt))}` : "";
      passesEl.textContent = `${passes}${at}`;
    }
    if (errorEl) {
      if (payload.paused) {
        errorEl.textContent = `Pause ${payload.pauseSeconds} s (${
          payload.pauseReason || "limite TikTok 10009"
        })`;
      } else if (payload.lastError) {
        errorEl.textContent = String(payload.lastError);
      } else {
        errorEl.textContent = "—";
      }
    }
    renderMedia(payload.media);

    if (startBtn) {
      const running = Boolean(payload.running);
      const complete =
        !running && Boolean(payload.done) && Boolean(payload.libraryComplete);
      startBtn.disabled = running || complete || state.busy;
      startBtn.textContent = running
        ? "Scan en cours…"
        : complete
          ? "Terminé — couverture complète"
          : "Scan manuel";
      if (restartBtn) restartBtn.disabled = running || state.busy;
    }
  }

  async function load() {
    if (state.loading) return;
    state.loading = true;
    try {
      const response = await fetch("/api/tiktok/sweep", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      showError("");
      render(payload);
    } catch (err) {
      showError(`Impossible de lire l'état du scan : ${err.message || "erreur inconnue"}`);
    } finally {
      state.loading = false;
    }
  }

  async function startManual(restart = false) {
    if (state.busy) return;
    if (
      restart &&
      typeof window.confirm === "function" &&
      !window.confirm(
        "Repartir de zéro ? Les curseurs seront effacés et le scan relira la bibliothèque depuis la page 1."
      )
    ) {
      return;
    }
    state.busy = true;
    if (startBtn) startBtn.disabled = true;
    if (restartBtn) restartBtn.disabled = true;
    showError("");
    try {
      const response = await fetch("/api/tiktok/sweep", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ restart: Boolean(restart) }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
      render(payload);
    } catch (err) {
      showError(`Lancement du scan impossible : ${err.message || "erreur inconnue"}`);
    } finally {
      state.busy = false;
      const busyNow =
        Boolean(state.last?.running) ||
        (!state.last?.running && Boolean(state.last?.done) && Boolean(state.last?.libraryComplete));
      if (startBtn) startBtn.disabled = busyNow;
      if (restartBtn) restartBtn.disabled = Boolean(state.last?.running);
    }
  }

  function stopPoll() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function startPoll() {
    if (state.timer || !state.active || document.hidden) return;
    state.timer = setInterval(() => {
      if (!state.active || document.hidden) return;
      void load();
    }, POLL_MS);
  }

  startBtn.addEventListener("click", () => {
    void startManual(false);
  });

  restartBtn?.addEventListener("click", () => {
    void startManual(true);
  });

  refreshBtn?.addEventListener("click", () => {
    void load();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPoll();
    else if (state.active) {
      void load();
      startPoll();
    }
  });

  window.TkSweep = {
    activate() {
      state.active = true;
      void load();
      startPoll();
    },
    deactivate() {
      state.active = false;
      stopPoll();
    },
    refresh() {
      return load();
    },
  };
})();
