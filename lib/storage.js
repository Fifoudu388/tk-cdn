// Rapport d'occupation du stockage du Dashboard et nettoyage sûr.
// Le disque du serveur Wispbyte est petit (1 Go) : ce module liste ce qui
// occupe la place, à quoi chaque élément sert et ce qui peut être supprimé
// sans risque. Il ne supprime jamais un fichier utile d'un média prêt, un
// fichier d'une conversion en cours, une clé (enc.key, jetons, workers.json)
// ni un fichier de suivi ou de données. Les chemins renvoyés sont relatifs à
// DATA_DIR : aucun chemin absolu du serveur n'est exposé.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { getDiskInfo } from "./disk.js";
import { UUID_RE } from "./jobs.js";

// Limites du serveur Wispbyte fournies à l'interface pour situer le stockage.
export const WISPBYTE_LIMITS = {
  diskBytes: 1024 * 1024 * 1024,
  ramBytes: 512 * 1024 * 1024,
};

const SEGMENT_RE = /^seg_\d{5}\.ts$/;
const SOURCE_PART_RE = /^source\.part\.\d+$/;
const TMP_RE = /\.tmp$/;
// Un fichier temporaire, un dossier orphelin ou une écriture .tmp n'est
// supprimable qu'après ce délai : évite de toucher un fichier en cours de
// création au démarrage d'un job ou d'une écriture (job.json, media.json…).
export const STALE_MIN_AGE_MS = 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set([
  "queued",
  "downloading",
  "converting",
  "uploading",
  "finalizing",
]);
const PROTECTED_JOB_FILES = new Set([
  "job.json",
  "master.m3u8",
  "enc.key",
  "public-token",
  "cover.jpg",
]);
const DATA_FILES = [
  {
    rel: "users.json",
    purpose: "Comptes utilisateurs du Dashboard (mots de passe hachés)",
  },
  {
    rel: "worker.pid",
    purpose: "Identifiant du processus worker local",
  },
  {
    rel: "data/media.json",
    purpose: "Rangement des médias, jetons publics et partages de dossiers",
  },
  {
    rel: "data/workers.json",
    purpose: "Workers configurés et empreintes SHA-256 de leurs jetons",
  },
  {
    rel: "data/dropbox-backup.json",
    purpose: "Empreinte de la dernière sauvegarde d'état Dropbox",
  },
  {
    rel: "data/url-cache.json",
    purpose: "Cache local des URLs signées du serveur TikTok",
  },
];

const GROUPS = [
  {
    id: "active",
    label: "Conversions en cours (protégées)",
    description:
      "Fichiers utilisés par un traitement en cours. Rien n'est supprimé tant que le traitement tourne.",
  },
  {
    id: "ready",
    label: "Médias prêts (protégés)",
    description:
      "Playlist, clé AES, suivi et jeton public sont conservés. Seuls les restes inutiles (source, segments déjà envoyés) peuvent être supprimés.",
  },
  {
    id: "failed",
    label: "Contenus terminés ou en échec — restes",
    description:
      "Restes de traitements arrêtés. Les fichiers de suivi et les clés sont toujours conservés.",
  },
  {
    id: "orphan",
    label: "Fichiers orphelins",
    description:
      "Dossiers ou fichiers sans suivi valide, restes d'anciens envois. Supprimables après une heure d'ancienneté.",
  },
  {
    id: "tmp",
    label: "Dossier temporaire (tmp/)",
    description:
      "Fichiers temporaires abandonnés. Seuls ceux de plus d'une heure sont supprimés.",
  },
  {
    id: "data",
    label: "Données et clés du serveur (protégées)",
    description:
      "Comptes, médias, configuration des workers et jetons. Jamais supprimés.",
  },
];

function resolveDirs(options = {}) {
  const dataDir = path.resolve(options.dataDir || config.dataDir);
  const outputsDir = path.resolve(options.outputsDir || path.join(dataDir, "outputs"));
  const tmpDir = path.resolve(options.tmpDir || path.join(dataDir, "tmp"));
  return { dataDir, outputsDir, tmpDir };
}

function lstatSafe(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch {
    return null;
  }
}

// Taille récursive sans suivre les liens symboliques.
function measurePath(absPath) {
  const stat = lstatSafe(absPath);
  if (!stat) return { bytes: 0, files: 0, exists: false, isDir: false };
  if (stat.isSymbolicLink()) return { bytes: 0, files: 1, exists: true, isDir: false };
  if (!stat.isDirectory()) return { bytes: stat.size, files: 1, exists: true, isDir: false };
  let bytes = 0;
  let files = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(absPath, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const child = measurePath(path.join(absPath, entry.name));
    bytes += child.bytes;
    files += child.files;
  }
  return { bytes, files, exists: true, isDir: true };
}

function isActiveJob(job) {
  if (!job) return false;
  if (job.completing) return true;
  return ACTIVE_STATUSES.has(job.status);
}

function isReadyJob(job) {
  return Boolean(
    job &&
      job.status === "done" &&
      Array.isArray(job.segments) &&
      job.segments.length > 0
  );
}

function readJobMeta(jobDir, jobId) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    if (raw.id && String(raw.id).toLowerCase() !== jobId) return null;
    return raw;
  } catch {
    return null;
  }
}

function relativePath(...parts) {
  return parts
    .filter(Boolean)
    .join("/")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
}

function makeEntry({
  category,
  name,
  path: relPath,
  purpose,
  bytes,
  files = 1,
  removable = false,
  impact = null,
  kind = "file",
  jobId = null,
}) {
  return {
    id: `${category}:${relPath}`,
    category,
    name,
    path: relPath,
    purpose,
    bytes: Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0,
    files: Number.isFinite(files) && files > 0 ? Math.round(files) : 1,
    removable: Boolean(removable),
    impact: removable ? impact : null,
    kind,
    jobId,
  };
}

function jobShort(jobId) {
  return String(jobId || "").slice(0, 8);
}

// Classe un fichier du dossier d'un média selon l'état du job.
function classifyJobFile({ job, jobId, name, state, isDirectory, size, files }) {
  const category = state;
  const short = jobShort(jobId);
  const base = {
    category,
    name,
    path: relativePath("outputs", jobId, name),
    bytes: size,
    files,
    kind: isDirectory ? "dir" : "file",
    jobId,
  };
  const active = state === "active";
  const ready = state === "ready";
  const failed = state === "failed";

  if (name === "job.json") {
    return makeEntry({
      ...base,
      purpose: `Suivi du média ${short} (état, segments, propriétaire)`,
    });
  }
  if (name === "master.m3u8") {
    return makeEntry({ ...base, purpose: `Playlist HLS du média ${short}` });
  }
  if (name === "enc.key") {
    return makeEntry({
      ...base,
      purpose: `Clé AES du média ${short} (déchiffrement des segments, protégée)`,
    });
  }
  if (name === "public-token") {
    return makeEntry({
      ...base,
      purpose: `Jeton du lien public stable du média ${short}`,
    });
  }
  if (name === "cover.jpg") {
    return makeEntry({ ...base, purpose: `Couverture locale du média ${short}` });
  }
  if (name === "enc.keyinfo") {
    if (active) {
      return makeEntry({
        ...base,
        purpose: `Fichier de chiffrement en cours d'utilisation (média ${short})`,
      });
    }
    return makeEntry({
      ...base,
      purpose: `Fichier temporaire de chiffrement (chemin de la clé pour FFmpeg, média ${short})`,
      removable: true,
      impact: "Aucun : il est recréé si le contenu est repris.",
    });
  }
  if (name === "source") {
    if (active) {
      return makeEntry({
        ...base,
        purpose: `Vidéo source en cours de traitement (média ${short})`,
      });
    }
    if (ready) {
      return makeEntry({
        ...base,
        purpose: `Vidéo source restante après conversion terminée (média ${short})`,
        removable: true,
        impact: "Aucun : le média prêt est déjà hébergé sur TikTok.",
      });
    }
    if (failed) {
      return makeEntry({
        ...base,
        purpose: `Vidéo source conservée pour « Reprendre » (média ${short})`,
        removable: true,
        impact:
          "La reprise automatique de ce contenu en échec ne sera plus possible : il faudra renvoyer la vidéo.",
      });
    }
  }
  if (SOURCE_PART_RE.test(name)) {
    if (active) {
      return makeEntry({
        ...base,
        purpose: `Partie de la vidéo source en cours de téléchargement (média ${short})`,
      });
    }
    return makeEntry({
      ...base,
      purpose: `Partie de vidéo source d'un téléchargement interrompu (média ${short})`,
      removable: true,
      impact: "Aucun : un téléchargement partiel est inutilisable.",
    });
  }
  if (SEGMENT_RE.test(name)) {
    if (active) {
      return makeEntry({
        ...base,
        purpose: `Segment en cours de conversion ou d'envoi vers TikTok (média ${short})`,
      });
    }
    if (ready) {
      return makeEntry({
        ...base,
        purpose: `Segment local restant après envoi (déjà hébergé sur TikTok, média ${short})`,
        removable: true,
        impact: "Aucun : le média prêt utilise les liens TikTok.",
      });
    }
    if (failed) {
      return makeEntry({
        ...base,
        purpose: `Segment local d'un contenu en échec (média ${short})`,
        removable: true,
        impact:
          "La reprise de l'envoi des segments déjà présents ne sera plus possible ; « Reprendre » repartira de la vidéo source si elle existe.",
      });
    }
  }
  if (TMP_RE.test(name)) {
    if (active) {
      return makeEntry({
        ...base,
        purpose: `Fichier temporaire d'écriture en cours (média ${short})`,
      });
    }
    return makeEntry({
      ...base,
      purpose: `Fichier temporaire d'écriture abandonné (média ${short})`,
      removable: true,
      impact: "Aucun.",
    });
  }
  return makeEntry({
    ...base,
    purpose: `Fichier non reconnu dans le dossier du média ${short} (conservé par prudence)`,
  });
}

function scanJobDirectory({ outputsDir, entry, now }) {
  const jobId = String(entry.name || "").toLowerCase();
  const jobDir = path.join(outputsDir, entry.name);
  const job = readJobMeta(jobDir, jobId);
  if (!job) {
    const measured = measurePath(jobDir);
    const stat = lstatSafe(jobDir);
    const age = stat ? now - stat.mtimeMs : 0;
    const stale = age >= STALE_MIN_AGE_MS;
    return [
      makeEntry({
        category: "orphan",
        name: `Dossier orphelin ${jobShort(jobId)}`,
        path: relativePath("outputs", entry.name),
        purpose: stale
          ? "Dossier orphelin sans fichier job.json lisible : reste d'un ancien média ou d'un envoi interrompu"
          : "Dossier orphelin sans fichier job.json lisible, créé récemment (conservé par précaution)",
        bytes: measured.bytes,
        files: measured.files,
        removable: stale,
        impact: stale ? "Aucun média ne référence ce dossier." : null,
        kind: "dir",
        jobId: UUID_RE.test(jobId) ? jobId : null,
      }),
    ];
  }
  const state = isActiveJob(job) ? "active" : isReadyJob(job) ? "ready" : "failed";
  let names = [];
  try {
    names = fs.readdirSync(jobDir, { withFileTypes: true });
  } catch {
    names = [];
  }
  const entries = [];
  for (const child of names) {
    const abs = path.join(jobDir, child.name);
    const stat = lstatSafe(abs);
    if (!stat) continue;
    if (stat.isDirectory()) {
      const measured = measurePath(abs);
      entries.push(
        classifyJobFile({
          job,
          jobId,
          name: child.name,
          state,
          isDirectory: true,
          size: measured.bytes,
          files: measured.files,
        })
      );
      continue;
    }
    entries.push(
      classifyJobFile({
        job,
        jobId,
        name: child.name,
        state,
        isDirectory: false,
        size: stat.isSymbolicLink() ? 0 : stat.size,
        files: 1,
      })
    );
  }
  return entries;
}

function scanOutputs({ outputsDir, now }) {
  const entries = [];
  let listing = [];
  try {
    listing = fs.readdirSync(outputsDir, { withFileTypes: true });
  } catch {
    listing = [];
  }
  for (const entry of listing) {
    const abs = path.join(outputsDir, entry.name);
    const stat = lstatSafe(abs);
    if (!stat) continue;
    if (entry.isDirectory() && UUID_RE.test(entry.name)) {
      entries.push(...scanJobDirectory({ outputsDir, entry, now }));
      continue;
    }
    if (entry.isDirectory()) {
      const measured = measurePath(abs);
      const stale = now - stat.mtimeMs >= STALE_MIN_AGE_MS;
      entries.push(
        makeEntry({
          category: "orphan",
          name: `Dossier orphelin ${entry.name.slice(0, 16)}`,
          path: relativePath("outputs", entry.name),
          purpose: stale
            ? "Dossier hors média dans outputs/ (reste d'un ancien envoi)"
            : "Dossier hors média créé récemment (conservé par précaution)",
          bytes: measured.bytes,
          files: measured.files,
          removable: stale,
          impact: stale ? "Aucun média ne référence ce dossier." : null,
          kind: "dir",
        })
      );
      continue;
    }
    const stale = now - stat.mtimeMs >= STALE_MIN_AGE_MS;
    entries.push(
      makeEntry({
        category: "orphan",
        name: entry.name,
        path: relativePath("outputs", entry.name),
        purpose: stale
          ? "Fichier orphelin hors dossier de média dans outputs/"
          : "Fichier hors dossier de média créé récemment (conservé par précaution)",
        bytes: stat.isSymbolicLink() ? 0 : stat.size,
        files: 1,
        removable: stale,
        impact: stale ? "Aucun média ne référence ce fichier." : null,
        jobId: null,
      })
    );
  }
  return entries;
}

function scanTmp({ tmpDir, now }) {
  const entries = [];
  let listing = [];
  try {
    listing = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    listing = [];
  }
  for (const entry of listing) {
    const abs = path.join(tmpDir, entry.name);
    const stat = lstatSafe(abs);
    if (!stat) continue;
    const measured = measurePath(abs);
    const stale = now - stat.mtimeMs >= STALE_MIN_AGE_MS;
    entries.push(
      makeEntry({
        category: "tmp",
        name: entry.name,
        path: relativePath("tmp", entry.name),
        purpose: stale
          ? "Fichier temporaire abandonné dans tmp/ (plus d'une heure)"
          : "Fichier temporaire récent dans tmp/ (moins d'une heure, conservé par précaution)",
        bytes: measured.bytes,
        files: measured.files,
        removable: stale,
        impact: stale ? "Aucun : fichier temporaire abandonné." : null,
        kind: measured.isDir ? "dir" : "file",
      })
    );
  }
  return entries;
}

function scanData({ dataDir, now }) {
  const entries = [];
  const known = new Set();
  for (const item of DATA_FILES) {
    const abs = path.join(dataDir, item.rel);
    const stat = lstatSafe(abs);
    known.add(item.rel);
    if (!stat || stat.isDirectory()) continue;
    entries.push(
      makeEntry({
        category: "data",
        name: path.basename(item.rel),
        path: item.rel,
        purpose: item.purpose,
        bytes: stat.isSymbolicLink() ? 0 : stat.size,
        files: 1,
        removable: false,
      })
    );
  }
  const dataSubdir = path.join(dataDir, "data");
  let listing = [];
  try {
    listing = fs.readdirSync(dataSubdir, { withFileTypes: true });
  } catch {
    listing = [];
  }
  for (const entry of listing) {
    const rel = `data/${entry.name}`;
    if (known.has(rel)) continue;
    const abs = path.join(dataSubdir, entry.name);
    const stat = lstatSafe(abs);
    if (!stat || stat.isDirectory()) continue;
    if (TMP_RE.test(entry.name)) {
      const stale = now - stat.mtimeMs >= STALE_MIN_AGE_MS;
      entries.push(
        makeEntry({
          category: "data",
          name: entry.name,
          path: rel,
          purpose: stale
            ? "Écriture de données interrompue (fichier .tmp abandonné)"
            : "Écriture de données en cours (fichier .tmp récent, conservé par précaution)",
          bytes: stat.isSymbolicLink() ? 0 : stat.size,
          files: 1,
          removable: stale,
          impact: stale ? "Aucun : fichier temporaire abandonné." : null,
        })
      );
      continue;
    }
    entries.push(
      makeEntry({
        category: "data",
        name: entry.name,
        path: rel,
        purpose: "Fichier de données du serveur (conservé par prudence)",
        bytes: stat.isSymbolicLink() ? 0 : stat.size,
        files: 1,
        removable: false,
      })
    );
  }
  return entries;
}

// Construit le rapport complet d'occupation du stockage du Dashboard.
// Toutes les tailles sont en octets. Les chemins sont relatifs à DATA_DIR.
export async function buildStorageReport(options = {}) {
  const { dataDir, outputsDir, tmpDir } = resolveDirs(options);
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const entries = [
    ...scanOutputs({ outputsDir, now }),
    ...scanTmp({ tmpDir, now }),
    ...scanData({ dataDir, now }),
  ];
  const groups = GROUPS.map((group) => {
    const groupEntries = entries
      .filter((entry) => entry.category === group.id)
      .sort((a, b) => {
        if (a.removable !== b.removable) return a.removable ? -1 : 1;
        return a.path.localeCompare(b.path);
      });
    const bytes = groupEntries.reduce((sum, entry) => sum + entry.bytes, 0);
    const removableBytes = groupEntries
      .filter((entry) => entry.removable)
      .reduce((sum, entry) => sum + entry.bytes, 0);
    return {
      ...group,
      bytes,
      removableBytes,
      protectedBytes: bytes - removableBytes,
      entries: groupEntries,
    };
  });
  const usedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const removableBytes = entries
    .filter((entry) => entry.removable)
    .reduce((sum, entry) => sum + entry.bytes, 0);
  const disk = options.disk !== undefined ? options.disk : await getDiskInfo(dataDir);
  return {
    ok: true,
    generatedAt: now,
    limits: { ...WISPBYTE_LIMITS },
    disk: disk
      ? {
          totalBytes: Number(disk.totalBytes) || 0,
          freeBytes: Number(disk.freeBytes) || 0,
          usedBytes: Math.max(0, (Number(disk.totalBytes) || 0) - (Number(disk.freeBytes) || 0)),
        }
      : null,
    totals: {
      usedBytes,
      removableBytes,
      protectedBytes: usedBytes - removableBytes,
      files: entries.reduce((sum, entry) => sum + entry.files, 0),
    },
    groups,
  };
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// Retire uniquement les éléments marqués supprimables par un rapport recalculé
// au moment de l'action. Chaque cible est revérifiée : aucun fichier protégé,
// aucune conversion en cours, aucune clé ni donnée du serveur n'est touché.
export async function cleanupStorage(options = {}) {
  const { dataDir, outputsDir, tmpDir } = resolveDirs(options);
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const before = await buildStorageReport({ ...options, now });
  const removed = [];
  const skipped = [];
  let freedBytes = 0;
  let removedFiles = 0;

  const removeEntry = async (entry) => {
    if (!entry.removable) {
      skipped.push({ path: entry.path, reason: "protégé" });
      return;
    }
    if (entry.category === "tmp") {
      const abs = path.resolve(tmpDir, entry.path.slice("tmp/".length));
      if (!isInside(tmpDir, abs)) return;
      const stat = lstatSafe(abs);
      if (!stat) return;
      if (now - stat.mtimeMs < STALE_MIN_AGE_MS) {
        skipped.push({ path: entry.path, reason: "trop récent" });
        return;
      }
      const measured = measurePath(abs);
      await fsp.rm(abs, { recursive: true, force: true });
      removed.push({ path: entry.path, name: entry.name, bytes: measured.bytes, category: entry.category });
      freedBytes += measured.bytes;
      removedFiles += measured.files;
      return;
    }
    if (entry.category === "orphan") {
      const abs = path.resolve(outputsDir, entry.path.slice("outputs/".length));
      if (!isInside(outputsDir, abs)) return;
      const stat = lstatSafe(abs);
      if (!stat) return;
      if (now - stat.mtimeMs < STALE_MIN_AGE_MS) {
        skipped.push({ path: entry.path, reason: "trop récent" });
        return;
      }
      if (stat.isDirectory() && UUID_RE.test(path.basename(abs))) {
        // Un job.json valide a pu apparaître depuis le scan : on ne touche pas.
        if (readJobMeta(abs, path.basename(abs).toLowerCase())) {
          skipped.push({ path: entry.path, reason: "suivi apparu" });
          return;
        }
      }
      const measured = measurePath(abs);
      await fsp.rm(abs, { recursive: true, force: true });
      removed.push({ path: entry.path, name: entry.name, bytes: measured.bytes, category: entry.category });
      freedBytes += measured.bytes;
      removedFiles += measured.files;
      return;
    }
    if (entry.category === "data") {
      // Seuls les .tmp abandonnés dans data/ sont supprimables.
      if (!entry.path.startsWith("data/") || !TMP_RE.test(entry.path)) {
        skipped.push({ path: entry.path, reason: "donnée protégée" });
        return;
      }
      const abs = path.resolve(dataDir, entry.path);
      if (!isInside(dataDir, abs) || !isInside(path.join(dataDir, "data"), abs)) return;
      const stat = lstatSafe(abs);
      if (!stat) return;
      if (now - stat.mtimeMs < STALE_MIN_AGE_MS) {
        skipped.push({ path: entry.path, reason: "trop récent" });
        return;
      }
      const bytes = stat.isSymbolicLink() ? 0 : stat.size;
      await fsp.rm(abs, { force: true });
      removed.push({ path: entry.path, name: entry.name, bytes, category: entry.category });
      freedBytes += bytes;
      removedFiles += 1;
      return;
    }
    // Restes dans le dossier d'un média : seul un fichier non protégé d'un
    // job non actif est supprimé, et le job.json est relu juste avant.
    if (!["ready", "failed"].includes(entry.category)) return;
    const parts = entry.path.split("/");
    if (parts.length !== 3 || parts[0] !== "outputs") return;
    const jobId = parts[1];
    const fileName = parts[2];
    if (!UUID_RE.test(jobId)) return;
    if (PROTECTED_JOB_FILES.has(fileName)) {
      skipped.push({ path: entry.path, reason: "fichier protégé" });
      return;
    }
    const jobDir = path.join(outputsDir, jobId);
    const abs = path.resolve(jobDir, fileName);
    if (!isInside(outputsDir, abs) || !isInside(jobDir, abs)) return;
    const job = readJobMeta(jobDir, jobId.toLowerCase());
    if (!job || isActiveJob(job)) {
      skipped.push({ path: entry.path, reason: "conversion en cours ou suivi absent" });
      return;
    }
    const stat = lstatSafe(abs);
    if (!stat || stat.isDirectory() || stat.isSymbolicLink()) return;
    const bytes = stat.size;
    await fsp.rm(abs, { force: true });
    removed.push({ path: entry.path, name: entry.name, bytes, category: entry.category });
    freedBytes += bytes;
    removedFiles += 1;
  };

  for (const group of before.groups) {
    for (const entry of group.entries) {
      if (!entry.removable) continue;
      try {
        await removeEntry(entry);
      } catch (err) {
        skipped.push({ path: entry.path, reason: err?.code || "suppression impossible" });
      }
    }
  }

  const report = await buildStorageReport({ ...options, now: Date.now() });
  return {
    ok: true,
    freedBytes,
    removedFiles,
    removed,
    skipped,
    report,
  };
}
