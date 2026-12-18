// Page publique dédiée au partage d'un dossier (lecture seule, sans compte).
// Ne contient que le nom du dossier, les titres/durées des vidéos prêtes et
// des liens vers le player public. Aucun identifiant TikTok, aucune description,
// aucun jeton stable de média et aucune donnée du compte ne sont exposés.

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
}

function plural(count, singular, pluralForm) {
  return `${count} ${count > 1 ? pluralForm : singular}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const ICONS = {
  play:
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7A.6.6 0 0 0 8 5.2Z" /></svg>',
  film:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" /></svg>',
  lock:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" /></svg>',
};

function cardHtml(item, token) {
  const duration = formatDuration(item.duration);
  const cover = item.coverUrl
    ? `<img class="share-card-img" src="${escapeHtml(item.coverUrl)}" alt="" loading="lazy" onerror="this.remove()" />`
    : "";
  return `
    <a class="share-card" href="/partage/${encodeURIComponent(token)}/video/${encodeURIComponent(item.id)}" aria-label="Lire ${escapeHtml(item.title)}">
      <span class="share-card-cover">
        <span class="share-card-placeholder" aria-hidden="true">${ICONS.film}</span>
        ${cover}
        <span class="share-card-play" aria-hidden="true">${ICONS.play}</span>
      </span>
      <span class="share-card-body">
        <span class="share-card-title">${escapeHtml(item.title)}</span>
        <span class="share-card-meta">${duration ? `<span>${escapeHtml(duration)}</span><span class="share-card-dot">·</span>` : ""}<span>Vidéo prête</span></span>
      </span>
    </a>`;
}

export function renderPublicFolderPage({ folderName, token, sections = [], videoCount = 0 }) {
  const sectionsHtml = sections
    .map(
      (section) => `
        <section class="share-section">
          <div class="share-section-head">
            <h2>${escapeHtml(section.label)}</h2>
            <span class="muted">${plural(section.items.length, "vidéo", "vidéos")}</span>
          </div>
          <div class="share-grid">
            ${section.items.map((item) => cardHtml(item, token)).join("")}
          </div>
        </section>`
    )
    .join("");

  const body =
    videoCount > 0
      ? sectionsHtml
      : `<section class="share-empty">
           <span class="share-empty-icon" aria-hidden="true">${ICONS.film}</span>
           <h2>Aucune vidéo prête pour le moment</h2>
           <p class="muted">Ce dossier ne contient aucune vidéo disponible à la lecture. Reviens plus tard ou demande un nouveau lien.</p>
         </section>`;

  return `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>${escapeHtml(folderName)} — Dossier partagé — TK-CDN</title>
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%238b7cff'/%3E%3Cpath d='M9 6.5v11l8.5-5.5z' fill='white'/%3E%3C/svg%3E" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Sora:wght@600;700&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body class="share-page">
    <div class="share-backdrop" aria-hidden="true"></div>
    <header class="share-top">
      <div class="share-brand">
        <span class="brand-mark" aria-hidden="true">${ICONS.play}</span>
        <span class="brand-name">tk<span>-cdn</span></span>
      </div>
      <span class="share-private-pill">${ICONS.lock}<span>Partage en lecture seule</span></span>
    </header>
    <main class="share-shell">
      <section class="share-hero">
        <p class="eyebrow">Dossier partagé</p>
        <h1>${escapeHtml(folderName)}</h1>
        <p class="share-lead">${plural(videoCount, "vidéo prête", "vidéos prêtes")} · Lecture sans compte</p>
      </section>
      ${body}
      <footer class="share-foot">
        <p>Partagé avec TK-CDN. Chaque lecture ouvre une session temporaire liée à ton adresse IP (4 h). Les vidéos sont lues directement depuis le CDN TikTok.</p>
      </footer>
    </main>
  </body>
</html>`;
}

export function renderPublicFolderError(message) {
  return `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>Lien indisponible — TK-CDN</title>
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%238b7cff'/%3E%3Cpath d='M9 6.5v11l8.5-5.5z' fill='white'/%3E%3C/svg%3E" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Sora:wght@600;700&display=swap" rel="stylesheet" />
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body class="share-page share-page-error">
    <div class="share-backdrop" aria-hidden="true"></div>
    <main class="share-shell">
      <section class="share-error-card">
        <span class="share-error-icon" aria-hidden="true">${ICONS.lock}</span>
        <h1>Lien indisponible</h1>
        <p>${escapeHtml(message)}</p>
      </section>
    </main>
  </body>
</html>`;
}
