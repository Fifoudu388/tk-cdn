// Battement de cœur des liens signés TikTok : choisit un petit lot de médias
// prêts et rafraîchit leurs URLs (sans télécharger aucun segment) pour que la
// lecture n'ait pas à attendre une recherche dans la bibliothèque.
//
// Module volontairement sans dépendance au serveur : le serveur fournit la
// liste des médias, l'instantané du cache d'URLs et la fonction de résolution.

// Construit les candidats à partir des contenus : seuls les médias prêts
// (status "done"), non mis à la corbeille, avec au moins un segment distant
// (web_uri) et sans fichier local sont retenus. `earliestExpiresAt` est la
// date d'expiration la plus proche parmi les URLs connues (0 si une URL n'est
// pas encore connue : ce média est prioritaire).
export function collectMediaUrlRefreshCandidates(
  jobs,
  { snapshotUrls = null, isTrashed = () => false, isLocalSegment = () => false } = {}
) {
  const candidates = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || !job.id) continue;
    if (job.status !== "done") continue;
    if (!Array.isArray(job.segments) || job.segments.length === 0) continue;
    if (isTrashed(job.id)) continue;
    const uris = [];
    const seen = new Set();
    for (const segment of job.segments) {
      if (!segment || !segment.segment || !segment.webUri) continue;
      if (isLocalSegment(job.id, segment.segment)) continue;
      const uri = String(segment.webUri);
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      uris.push(uri);
    }
    if (uris.length === 0) continue;
    let earliest = Infinity;
    if (typeof snapshotUrls === "function") {
      const cached = snapshotUrls(uris);
      const entryFor = (uri) =>
        cached instanceof Map ? cached.get(uri) : cached && typeof cached === "object" ? cached[uri] : null;
      for (const uri of uris) {
        const entry = entryFor(uri);
        const exp = Number(entry?.expiresAt);
        const value = Number.isFinite(exp) && exp > 0 ? exp : 0;
        if (value < earliest) earliest = value;
      }
    }
    candidates.push({
      id: String(job.id),
      uris,
      earliestExpiresAt: Number.isFinite(earliest) ? earliest : 0,
    });
  }
  return candidates;
}

// Trie les candidats : d'abord ceux qui n'ont pas été tentés depuis le plus
// longtemps (rotation garantie, même après un échec), puis ceux dont le lien
// expire le plus tôt (0 = URL inconnue, donc prioritaire), puis par
// identifiant pour un ordre stable. Garde au maximum `batchSize` médias.
export function selectRefreshCandidates(
  candidates,
  { batchSize = 10, lastAttemptAt = new Map() } = {}
) {
  const limit =
    Number.isFinite(batchSize) && batchSize >= 0 ? Math.floor(batchSize) : 10;
  const list = (Array.isArray(candidates) ? candidates : []).filter(
    (candidate) =>
      candidate &&
      candidate.id &&
      Array.isArray(candidate.uris) &&
      candidate.uris.length > 0
  );
  const attempted = (id) => {
    const value = lastAttemptAt instanceof Map ? lastAttemptAt.get(id) : lastAttemptAt?.[id];
    return Number.isFinite(value) ? value : 0;
  };
  const expiry = (candidate) =>
    Number.isFinite(candidate.earliestExpiresAt) && candidate.earliestExpiresAt > 0
      ? candidate.earliestExpiresAt
      : 0;
  list.sort((a, b) => {
    const attemptA = attempted(a.id);
    const attemptB = attempted(b.id);
    if (attemptA !== attemptB) return attemptA - attemptB;
    const expiryA = expiry(a);
    const expiryB = expiry(b);
    if (expiryA !== expiryB) return expiryA - expiryB;
    return String(a.id).localeCompare(String(b.id));
  });
  return list.slice(0, limit);
}

function shortFailure(reason) {
  const text = String(reason || "échec inconnu").replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function shortId(id) {
  const text = String(id || "");
  return text.length > 8 ? text.slice(0, 8) : text;
}

// Planificateur : un seul passage à la fois, premier passage après
// `initialDelayMs`, puis un passage toutes les `intervalMs` (le suivant n'est
// programmé qu'après la fin du précédent : aucun passage ne s'empile).
// `stop()` annule le minuteur et interrompt la boucle entre deux médias ; la
// promesse renvoyée se résout quand le passage en cours est terminé.
export function createMediaUrlRefreshScheduler({
  intervalMs = 30 * 60_000,
  batchSize = 10,
  initialDelayMs = 120_000,
  getCandidates,
  refresh,
  refreshBatch = null,
  now = () => Date.now(),
  log = () => {},
  warn = () => {},
} = {}) {
  const periodMs = Math.max(1, Number(intervalMs) || 30 * 60_000);
  const delayMs = Math.max(0, Number(initialDelayMs) || 0);
  const limit =
    Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : 10;
  const lastAttemptAt = new Map();
  const stats = { passes: 0, skipped: 0, lastAt: 0, lastSummary: null };
  let timer = null;
  let stopped = false;
  let running = null;

  function pruneAttempts() {
    while (lastAttemptAt.size > 500) {
      lastAttemptAt.delete(lastAttemptAt.keys().next().value);
    }
  }

  async function runOnce(trigger = "planifiée") {
    if (stopped) return { skipped: true, reason: "arrêté" };
    if (running) {
      stats.skipped += 1;
      warn("[urls] rafraîchissement des liens : passage ignoré (un passage est déjà en cours).");
      return { skipped: true, reason: "en cours" };
    }
    running = (async () => {
      let candidates = [];
      try {
        candidates = await getCandidates();
      } catch (err) {
        const reason = shortFailure(err?.userMessage || err?.message || err);
        const summary = {
          trigger,
          at: now(),
          selected: 0,
          processed: 0,
          succeeded: 0,
          ignored: 0,
          failed: 0,
          failures: [],
          skipped: false,
          stopped: false,
          error: reason,
        };
        stats.passes += 1;
        stats.lastAt = summary.at;
        stats.lastSummary = summary;
        warn(`[urls] rafraîchissement des liens (${trigger}) : liste des médias impossible — ${reason}.`);
        return summary;
      }
      const selected = selectRefreshCandidates(candidates, {
        batchSize: limit,
        lastAttemptAt,
      });
      if (selected.length === 0) {
        const summary = {
          trigger,
          at: now(),
          selected: 0,
          processed: 0,
          succeeded: 0,
          ignored: 0,
          failed: 0,
          failures: [],
          skipped: false,
          stopped: false,
        };
        stats.passes += 1;
        stats.lastAt = summary.at;
        stats.lastSummary = summary;
        log(`[urls] rafraîchissement des liens (${trigger}) : aucun média prêt à rafraîchir.`);
        return summary;
      }
      let processed = 0;
      let succeeded = 0;
      let ignored = 0;
      const failures = [];
      if (typeof refreshBatch === "function") {
        for (const candidate of selected) {
          lastAttemptAt.delete(candidate.id);
          lastAttemptAt.set(candidate.id, now());
        }
        pruneAttempts();
        let batchResult = null;
        let batchError = null;
        try {
          batchResult = await refreshBatch(
            selected.map((candidate) => ({ ...candidate })),
            { shouldStop: () => stopped }
          );
        } catch (err) {
          batchError = err;
        }
        const lookup =
          batchResult instanceof Map
            ? batchResult
            : new Map(
                (Array.isArray(batchResult) ? batchResult : []).map((outcome) => [
                  outcome?.id,
                  outcome,
                ])
              );
        for (const candidate of selected) {
          const outcome = lookup.get(candidate.id);
          if (outcome?.skipped) {
            ignored += 1;
            continue;
          }
          processed += 1;
          if (outcome?.ok) {
            succeeded += 1;
          } else {
            failures.push({
              id: candidate.id,
              reason: shortFailure(
                outcome?.reason ||
                  outcome?.error ||
                  batchError?.userMessage ||
                  batchError?.message ||
                  batchError
              ),
            });
          }
        }
      } else {
        for (const candidate of selected) {
          if (stopped) break;
          processed += 1;
          lastAttemptAt.delete(candidate.id);
          lastAttemptAt.set(candidate.id, now());
          pruneAttempts();
          try {
            const result = await refresh(candidate);
            if (result?.ok) {
              succeeded += 1;
            } else {
              failures.push({
                id: candidate.id,
                reason: shortFailure(result?.reason || result?.error),
              });
            }
          } catch (err) {
            failures.push({
              id: candidate.id,
              reason: shortFailure(err?.userMessage || err?.message || err),
            });
          }
        }
      }
      const summary = {
        trigger,
        at: now(),
        selected: selected.length,
        processed,
        succeeded,
        ignored,
        failed: failures.length,
        failures,
        skipped: false,
        stopped,
      };
      stats.passes += 1;
      stats.lastAt = summary.at;
      stats.lastSummary = summary;
      const failureText =
        failures.length > 0
          ? ` — échec(s) : ${failures
              .map((failure) => `${shortId(failure.id)} (${failure.reason})`)
              .join(" ; ")}`
          : "";
      log(
        `[urls] rafraîchissement des liens (${trigger}) : ${processed} média(s) traité(s), ${succeeded} réussi(s), ${failures.length} échec(s)${ignored > 0 ? `, ${ignored} ignoré(s) (scan TikTok partagé en cours)` : ""}${failureText}${stopped ? " [arrêt demandé]" : ""}.`
      );
      return summary;
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      void runOnce("planifiée").finally(() => {
        if (!stopped) schedule(periodMs);
      });
    }, Math.max(0, delay));
    timer.unref?.();
  }

  const handle = {
    intervalMs: periodMs,
    batchSize: limit,
    initialDelayMs: delayMs,
    start() {
      if (stopped || timer || running) return handle;
      schedule(delayMs);
      return handle;
    },
    runOnce,
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const id of lastAttemptAt.keys()) lastAttemptAt.delete(id);
      return running || Promise.resolve();
    },
    getState() {
      return {
        running: Boolean(running),
        stopped,
        intervalMs: periodMs,
        batchSize: limit,
        initialDelayMs: delayMs,
        attempts: [...lastAttemptAt.entries()],
        stats: { ...stats },
      };
    },
  };
  return handle;
}
