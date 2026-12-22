// Synchronisation de la bibliothèque TikTok entre le serveur et le Dashboard.
// Le serveur pousse l'état par un flux d'événements (SSE, /api/events) quand
// la lecture en arrière-plan se termine. Au repos : aucune requête de liste.
// Si le flux n'est pas disponible (proxy qui bufferise, navigateur ancien),
// repli automatique sur un sondage lent à délai croissant, uniquement tant
// qu'une liste attend la bibliothèque. Onglet caché : tout est mis en pause.
(() => {
  const SSE_URL = "/api/events";
  const SSE_OPEN_TIMEOUT_MS = 8000;
  const WATCHDOG_MS = 20000;
  const FALLBACK_POLL_MS = [4000, 8000, 16000, 30000];
  const SSE_RECONNECT_MS = 60000;

  const subscribers = new Set();
  const waiting = new Set();
  let source = null;
  let openTimer = null;
  let tickTimer = null;
  let reconnectTimer = null;
  let failures = 0;
  let fallback = false;
  let failureBackoff = false;
  let pollIndex = 0;
  let visibilityBound = false;
  let lastLibrary = null;
  const supported = typeof window.EventSource === "function";

  function emit(info) {
    for (const fn of [...subscribers]) {
      try {
        fn(info);
      } catch (err) {
        console.warn("[sync] abonné :", err?.message || err);
      }
    }
  }

  function parseEvent(event) {
    try {
      return JSON.parse(event.data || "{}");
    } catch {
      return null;
    }
  }

  function clearTimer(name) {
    if (name === "open" && openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    } else if (name === "tick" && tickTimer) {
      clearTimeout(tickTimer);
      tickTimer = null;
    } else if (name === "reconnect" && reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  // Un seul minuteur à la fois : soit un contrôle de sécurité lent quand le
  // flux est ouvert, soit le sondage de repli à délai croissant.
  function armWatchdog() {
    clearTimer("tick");
    if (!subscribers.size || document.hidden || waiting.size === 0) return;
    if (failureBackoff || fallback || !source || !supported) {
      const delay = FALLBACK_POLL_MS[Math.min(pollIndex, FALLBACK_POLL_MS.length - 1)];
      tickTimer = setTimeout(() => {
        tickTimer = null;
        if (document.hidden || waiting.size === 0) return;
        pollIndex += 1;
        emit({ reason: "check", fallback: true });
        armWatchdog();
      }, delay);
      return;
    }
    tickTimer = setTimeout(() => {
      tickTimer = null;
      if (document.hidden || waiting.size === 0) return;
      // Filet de sécurité : si l'événement a été perdu (proxy), on relit
      // l'état réel sans jamais boucler vite.
      emit({ reason: "check", fallback: false });
      armWatchdog();
    }, WATCHDOG_MS);
  }

  function closeSource() {
    clearTimer("open");
    if (source) {
      try {
        source.close();
      } catch {
        // déjà fermé
      }
      source = null;
    }
  }

  function scheduleReconnect() {
    if (!subscribers.size || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (document.hidden || !subscribers.size) return;
      connect();
    }, SSE_RECONNECT_MS);
  }

  function enterFallback() {
    fallback = true;
    closeSource();
    armWatchdog();
    scheduleReconnect();
  }

  function connect() {
    if (!subscribers.size || document.hidden) return;
    clearTimer("reconnect");
    if (!supported) {
      fallback = true;
      armWatchdog();
      return;
    }
    if (source) return;
    let current = null;
    try {
      current = new EventSource(SSE_URL);
    } catch {
      source = null;
      enterFallback();
      return;
    }
    source = current;

    const onFail = () => {
      if (source !== current) return;
      clearTimer("open");
      failures += 1;
      // Flux refusé, coupé ou bloqué par un proxy : on passe tout de suite au
      // sondage de repli à délai croissant, puis on retente le flux plus tard.
      enterFallback();
    };

    current.onopen = () => {
      if (source !== current) return;
      failures = 0;
    };
    current.addEventListener("library", (event) => {
      if (source !== current) return;
      const payload = parseEvent(event);
      if (!payload) return;
      clearTimer("open");
      failures = 0;
      fallback = false;
      failureBackoff = false;
      pollIndex = 0;
      lastLibrary = payload;
      emit({
        reason: "library",
        libraryPending: Boolean(payload.libraryPending),
        libraryUpdatedAt: payload.libraryUpdatedAt ?? null,
        libraryError: payload.libraryError || null,
      });
      armWatchdog();
    });
    current.onerror = onFail;

    // Si rien n'arrive après l'ouverture, le flux est probablement bloqué
    // par un proxy : on bascule sans attendre indéfiniment.
    clearTimer("open");
    openTimer = setTimeout(() => {
      openTimer = null;
      if (source !== current) return;
      closeSource();
      failures = 0;
      enterFallback();
    }, SSE_OPEN_TIMEOUT_MS);
  }

  function setWaiting(id, isWaiting) {
    const already = waiting.has(id);
    if (Boolean(isWaiting) === already) return;
    const wasEmpty = waiting.size === 0;
    if (isWaiting) waiting.add(id);
    else waiting.delete(id);
    if (waiting.size === 0) {
      pollIndex = 0;
      failureBackoff = false;
      clearTimer("tick");
      return;
    }
    if (wasEmpty) pollIndex = 0;
    if (!source && !fallback) connect();
    armWatchdog();
  }

  function bindVisibility() {
    if (visibilityBound) return;
    visibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        // Onglet caché : aucune requête, aucune connexion gardée ouverte.
        closeSource();
        clearTimer("tick");
        clearTimer("reconnect");
        return;
      }
      failures = 0;
      failureBackoff = false;
      pollIndex = 0;
      connect();
      if (fallback || !source) emit({ reason: "check", force: true });
      armWatchdog();
    });
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    subscribers.add(fn);
    bindVisibility();
    connect();
    return () => {
      subscribers.delete(fn);
      if (subscribers.size === 0) {
        closeSource();
        clearTimer("tick");
        clearTimer("reconnect");
        waiting.clear();
        fallback = false;
        failureBackoff = false;
        pollIndex = 0;
      }
    };
  }

  // Un chargement de liste a échoué (réseau, 500) : on réessaie avec un délai
  // croissant (4 s, 8 s, 16 s, 30 s plafonné), sans boucle rapide.
  function markFailure() {
    if (!waiting.size || failureBackoff) return;
    failureBackoff = true;
    pollIndex = 0;
    armWatchdog();
  }

  function getState() {
    return {
      fallback,
      connected: Boolean(source) && source.readyState === 1,
      libraryPending: lastLibrary ? Boolean(lastLibrary.libraryPending) : null,
      libraryUpdatedAt: lastLibrary ? lastLibrary.libraryUpdatedAt ?? null : null,
    };
  }

  window.TkLibrarySync = { subscribe, setWaiting, markFailure, getState };
})();
