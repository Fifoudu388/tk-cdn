// Chargement du fichier .env local d'un dossier (worker, commande tk, Dashboard).
// - Le chemin est résolu par rapport au dossier du script, jamais au dossier courant.
// - process.loadEnvFile de Node est utilisé s'il existe ; sinon un petit analyseur
//   local prend le relais (guillemets, commentaires, lignes vides, « export »).
// - Les variables déjà définies dans l'environnement (shell, service, Railway)
//   restent prioritaires sur le fichier.
// - Aucune valeur n'est jamais affichée dans les journaux.
import fs from "node:fs";
import path from "node:path";

function unescapeDoubleQuoted(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = text[++i];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else out += next; // \" \\ \' \$ ... : caractère littéral
  }
  return out;
}

// Analyse un contenu .env et retourne les paires clé/valeur trouvées.
export function parseEnvContent(text) {
  const values = {};
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, "").trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      // Valeur entre guillemets, éventuellement sur plusieurs lignes.
      let body = value.slice(1);
      let closed = false;
      for (;;) {
        let end = -1;
        for (let j = 0; j < body.length; j++) {
          if (body[j] !== quote) continue;
          if (quote === '"' && body[j - 1] === "\\") continue;
          end = j;
          break;
        }
        if (end >= 0) {
          body = body.slice(0, end);
          closed = true;
          break;
        }
        if (i + 1 >= lines.length) break;
        i += 1;
        body += "\n" + lines[i];
      }
      if (!closed) continue; // ligne incomplète ignorée
      value = quote === "'" ? body : unescapeDoubleQuoted(body);
    } else {
      // Commentaire de fin de ligne : « # » précédé d'un espace.
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    values[key] = value;
  }
  return values;
}

// Charge <root>/.env s'il existe sans écraser les variables déjà définies.
// Retourne { file, loaded, keys } (keys = noms des variables du fichier, jamais leurs valeurs).
export function loadEnvFile(root) {
  const file = path.join(path.resolve(root), ".env");
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { file, loaded: false, keys: [] };
  }
  if (!stat.isFile()) return { file, loaded: false, keys: [] };

  const predefined = new Map();
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) predefined.set(key, value);
  }

  let content = null;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    // Lecture impossible : on tente quand même process.loadEnvFile ci-dessous.
  }
  const parsed = content === null ? null : parseEnvContent(content);

  if (typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(file);
      // Garantit la priorité des variables déjà définies (shell, service, Railway).
      for (const [key, value] of predefined) {
        if (process.env[key] !== value) process.env[key] = value;
      }
      return { file, loaded: true, keys: parsed ? Object.keys(parsed) : [] };
    } catch {
      // Fichier ou fonction indisponible : analyseur local ci-dessous.
    }
  }

  if (!parsed) return { file, loaded: false, keys: [] };
  const keys = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (predefined.has(key)) continue; // le shell reste prioritaire
    process.env[key] = value;
    keys.push(key);
  }
  return { file, loaded: true, keys };
}
