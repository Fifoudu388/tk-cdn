# Journal des modifications

## Non publié — 19 décembre 2026

### Limite des vidéos portée à 8 Go

- La limite passe de 4 Go à 8 Go pour l'envoi local (`MAX_UPLOAD_BYTES` dans `lib/pipeline.js` et `multer` dans `server.js`), l'import par lien (`MAX_REMOTE_BYTES` dans `lib/remote-media.js`) et le téléchargement par le worker (`MAX_SOURCE_BYTES` dans `lib/worker-runner.js`).
- Messages d'erreur, textes de l'interface (`public/index.html`, `public/js/app.js`), `README.md` et `WORKERS.md` mis à jour.
- Espace disque : la taille réelle de la source est transmise au worker avant son téléchargement (lue sur le fichier du Dashboard et contrôlée aussi avec `Content-Length`), puis l'espace libre est vérifié après le téléchargement et avant la conversion. Le worker ne compte plus deux fois la source pendant FFmpeg (elle occupe déjà le disque) : un fichier de 5 à 8 Go n'est plus refusé à tort sur un disque juste dimensionné.
- Délais : le délai maximal de réception d'une requête HTTP du serveur est désactivé (`requestTimeout = 0`) pour que l'envoi de 5 à 8 Go ne soit pas coupé après 5 minutes ; le téléchargement de la source par le worker passe de 10 à 60 minutes par tentative.
- Tests ajoutés : limites à 8 Go, absence des anciens textes « 4 Go », taille réelle de la source envoyée au worker et contrôle disque sans double comptage, délais configurés.

### Ajouter un média par lien (Referer et Origin optionnels)

- L'onglet **Convertir** accepte maintenant un lien HTTP(S) à la place d'un fichier : champ **Ou un lien vers une vidéo (MP4, M3U8, …)** et deux champs optionnels **Referer** et **Origin** pour les sites qui répondent `403` sans ces en-têtes. Les champs Referer et Origin sont affichés chacun sur leur propre ligne, en pleine largeur, comme le champ du lien.
- Nouvelle route `POST /upload-url` (session requise, `202` avec `{ "jobId" }`) : le serveur télécharge le lien (redirections suivies, en-têtes `Referer` et `Origin` transmis), puis le média passe dans le pipeline habituel (`startJobFromStream` en conversion directe, `enqueueJobFromStream` en file distribuée), avec le même stockage `outputs/<id>/`, les mêmes envois TikTok et Dropbox et la même progression dans Status et Contenus.
- Formats acceptés : fichier vidéo direct (MP4, MOV, WebM…) et playlist HLS `.m3u8` non chiffrée (variante de meilleure qualité choisie, segments et éventuel segment d'initialisation téléchargés à la suite avec les mêmes en-têtes ; playlist maître et relative URLs gérées). Limite de 8 Go.
- Erreurs claires : lien absent ou invalide (`400`), lien source en `403` (message qui invite à ajouter un Referer ou un Origin), `404`/`410`, `401`, délai dépassé, page HTML au lieu d'une vidéo, playlist M3U8 chiffrée ou invalide (`502`/`413`).
- Nouveau module `lib/remote-media.js` ; interface `public/index.html`, `public/js/app.js` et `public/style.css` mises à jour.
- Tests d'intégration ajoutés : `401` sans session, lien non HTTP et lien invalide (`400`), `404` et `403` sans en-têtes avec message clair, refus d'une page HTML, téléchargement MP4 avec Referer et Origin puis conversion complète, redirection suivie, playlist M3U8 avec en-têtes transmis aux segments, présence dans Médias et Contenus, champs et envoi côté interface.
- `README.md` mis à jour (section « Ajouter une vidéo par lien »).

### Ordre de priorité des workers (worker préféré)

- Nouvel ordre de priorité persisté dans `<DATA_DIR>/data/workers.json` (champ `priority`, inclus dans la sauvegarde Dropbox et restauré au démarrage). Par défaut, les workers dédiés sont classés dans leur ordre de création, puis les workers à jeton partagé. Un worker révoqué est retiré de l'ordre ; le serveur principal n'entre jamais dans l'ordre.
- Attribution des jobs : le serveur confie un job en attente au worker externe le mieux classé qui est en ligne, sous sa capacité (`X / Y jobs simultanés`) et sans mise à jour en attente. Si le worker préféré est hors ligne ou saturé, le job passe au suivant dans la liste. Le worker local reste hors priorité.
- Nouvelles routes API réservées à l'administrateur : `POST /api/workers/priority` (`{ "order": ["<id>", ...] }`, `401` sans session, `403` pour un compte non-admin, `400` pour une liste invalide ou contenant `local`) et `GET /api/workers` expose `priority`, `preferredWorkerId`, `priorityRank` et `preferred` par worker.
- Onglet **Workers** : chaque carte de worker externe affiche un badge **Préféré** ou **Priorité N** et trois boutons : ↑ (monter), ↓ (descendre) et **Préféré** (placer en tête). L'ordre est enregistré immédiatement (`POST /api/workers/priority`) et déclenche la sauvegarde Dropbox. Les workers sont listés dans l'ordre de priorité.
- Tests d'intégration ajoutés : ordre par défaut, désignation du préféré, contrôle `401`/`403`/`400`, worker non prioritaire qui ne prend rien tant que le préféré est disponible, passage au suivant quand le préféré est saturé puis hors ligne, persistance dans `workers.json`, restauration après redémarrage et nettoyage après révocation.
- `WORKERS.md` mis à jour (section « Ordre de priorité des workers » et dépannage).

### Le worker et `tk` chargent vraiment leur fichier `.env`

- `worker.js` charge désormais le `.env` de son dossier (chemin résolu par rapport au script, pas au dossier courant) au tout début du démarrage, avant de lire les variables et d'importer la configuration. Il utilise `process.loadEnvFile` si disponible, sinon un analyseur `.env` intégré (guillemets, commentaires, lignes vides, préfixe `export`). Les variables déjà définies dans l'environnement (shell, service, Railway) restent prioritaires. Aucune valeur n'est journalisée.
- Nouveau module partagé `lib/env.js` (ajouté au paquet worker) utilisé par `worker.js`, `bin/tk.mjs` et `lib/config.js` : `tk update` et `tk version` lisent le même `.env`, et le worker relancé après mise à jour hérite des variables puis relit le `.env`.
- Journal au démarrage du worker : `[worker] fichier .env chargé depuis /chemin/.env (N variable(s)).` (chemin et nombre seulement).
- Tests d'intégration ajoutés : worker lancé hors de son dossier avec `.env` (URL, jeton et nom lus dans le fichier), priorité des variables du shell (`WORKER_NAME`, `WORKER_TOKEN`, `WORKER_SERVER_URL`), `tk update` avec `.env` seul et avec jeton du shell prioritaire, analyseur `.env` local.
- `WORKERS.md` mis à jour (chargement du `.env`, dépannage, section 14.4).

### Boutons « Tout envoyer » et « Tout récupérer » dans l'onglet Workers

- L'onglet **Workers** contient une carte **Sauvegarde Dropbox** avec deux boutons réservés à l'administrateur : **Tout envoyer** lance immédiatement la sauvegarde de tout l'état (`tkcdn-state.zip` : comptes, dossiers et médias, couvertures, fiches des contenus, configuration des workers) et affiche la date/heure, les compteurs et le fichier ; **Tout récupérer** demande confirmation avant de remplacer les données locales, puis restaure tout l'état et les archives vidéo absentes localement.
- Les erreurs sont affichées clairement dans la carte (Dropbox non configuré, échec Dropbox, droits insuffisants).
- `GET /api/workers` expose `dropboxConfigured` et `tiktokConfigured` pour guider les boutons.
- Tests ajoutés : succès et erreur des deux actions, contrôle admin (`403`), Dropbox non configuré (`503`), confirmation avant récupération (dialogue non court-circuité).
- `README.md` et `WORKERS.md` mis à jour.

### Sauvegarde Dropbox de la configuration des workers

- `tkcdn-state.zip` sur Dropbox contient maintenant `workers.json` (nom, capacité, empreinte SHA-256 du jeton, version du worker, demande de mise à jour). Aucun jeton en clair n'est sauvegardé.
- Toute modification de la configuration des workers (création, révocation, mise à jour demandée ou terminée, changement de version) déclenche une sauvegarde d'état immédiate, sans attendre la passe de 30 min.
- Au démarrage, un Dashboard sans `<DATA_DIR>/data/workers.json` local (redéploiement sans volume, nouveau serveur) restaure automatiquement la configuration des workers depuis `tkcdn-state.zip` avant d'accepter les requêtes. Les workers existants restent acceptés avec leur jeton habituel.
- **Récupérer depuis Dropbox** restaure aussi les workers (`stateRestored.workers`). Une ancienne sauvegarde sans `workers.json` affiche un avertissement clair.
- Un `workers.json` local existant, même vide, reste prioritaire sur Dropbox au démarrage.
- Tests d'intégration ajoutés : sauvegarde immédiate, contenu et confidentialité de `workers.json`, restauration automatique au démarrage, jeton accepté après restauration, révocation sauvegardée et restaurée.
- Documentation mise à jour dans `README.md` et `WORKERS.md` (sauvegarde, restauration, dépannage `401`).

## 19 décembre 2026 — version précédente

- Mise à jour des workers depuis le Dashboard : cadence lente (heartbeat toutes les 60 s, bail de 180 s), paquet worker avec version et empreinte SHA-256, bouton **Mettre à jour** / **Tout mettre à jour**, commande `tk update` sur la box sans git ni GitHub.
