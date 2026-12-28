// Fenêtre de dates (st/et) à demander à la liste TikTok pour retrouver les
// images d'un média sans parcourir toute la bibliothèque. On prend toutes les
// dates connues du job (conversion, envoi, fin, import d'archive) avec un jour
// de marge de chaque côté. L'heure d'import n'est retenue que si elle reste
// proche des autres dates : un vieil archive importé des mois plus tard ne
// doit pas élargir la fenêtre à toute la bibliothèque.
const DAY_MS = 24 * 3600 * 1000;
const IMPORTED_AT_MAX_GAP_MS = 7 * DAY_MS;
const JOB_DATE_FIELDS = [
  "finishedAt",
  "createdAt",
  "convertStartedAt",
  "uploadStartedAt",
  "finalizingStartedAt",
];

function stampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function jobLibraryDateScope(job) {
  if (!job || typeof job !== "object") return null;
  const stamps = [];
  for (const field of JOB_DATE_FIELDS) {
    const value = stampMs(job[field]);
    if (value !== null) stamps.push(value);
  }
  const importedAt = stampMs(job.importedAt);
  if (importedAt !== null) {
    if (stamps.length === 0) {
      stamps.push(importedAt);
    } else {
      const earliest = Math.min(...stamps);
      const latest = Math.max(...stamps);
      const gap = importedAt > latest ? importedAt - latest : earliest - importedAt;
      if (gap <= IMPORTED_AT_MAX_GAP_MS) stamps.push(importedAt);
    }
  }
  if (stamps.length === 0) return null;
  const earliest = Math.min(...stamps);
  const latest = Math.max(...stamps);
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { st: isoDay(earliest - DAY_MS), et: isoDay(latest + DAY_MS) };
}
