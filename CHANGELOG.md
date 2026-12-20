# Journal des modifications

## Non publié — 20 décembre 2026

### Mémoire du Dashboard : consommation au repos réduite

- **Cause principale** : la file distribuée et la surveillance des baux relisaient tous les `outputs/*/job.json` en boucle, même sans aucune activité. Le worker local (activé par défaut) appelait `listJobs()` toutes les 500 ms et la surveillance des baux toutes les secondes : chaque passage reparsait tous les contenus et leurs segments, créant des centaines de milliards d'octets temporaires par jour. V8 gardait ensuite cette mémoire (RSS autour de 900 Mo) même quand le tas utile était presque vide.
- **File allégée** (`lib/jobs.js`, `lib/workers.js`) : nouvelle fonction `listJobSummaries()` qui ne garde que les champs utiles à la file (identifiant, statut, file, bail, worker, priorité) et ne relit un `job.json` que si sa date ou sa taille a changé. `claimNextJob()` s'en sert et ne charge le job complet qu'au moment de le réserver. La surveillance des baux utilise `listActiveJobs()` (jobs actifs en mémoire) au lieu de relire le disque chaque seconde. `updateJob()` charge le job du disque s'il n'est pas encore en mémoire.
- **Cache des jobs borné** : `getJob()` garde au plus 64 jobs terminés en mémoire (les plus anciens sont relus du disque à la demande) ; les jobs actifs ne sont jamais retirés. Le cache de lecture des `job.json` est plafonné (256 entrées) et indexé par date/taille du fichier.
- **Fichiers plus légers** : `job.json` est écrit en JSON compact (sans indentation) ; la signature d'état (`computeStateSignature`) est calculée par morceaux, sans copie complète des jobs ni grosse chaîne intermédiaire.
- **Sauvegarde d'état Dropbox** (`lib/state.js`, `lib/archive.js`, `lib/dropbox.js`) : nouveau `createZipWriter()` qui compresse chaque entrée dès qu'elle est prête ; les couvertures ne s'accumulent plus en mémoire et l'envoi s'arrête dès que la limite de 60 Mo est dépassée. La restauration des workers au démarrage ne décompresse plus que `manifest.json` et `workers.json` (`parseStateWorkersOnly`), et la reprise des couvertures manquantes n'extrait que les couvertures demandées (`extractStateCovers`) au lieu de décompresser toute la sauvegarde.
- **Caches et listes** : le cache des URLs signées TikTok est purgé de ses entrées expirées et plafonné à 5 000 entrées ; les listes d'images supprimées du Dashboard sont purgées et plafonnées.
- **Mesure locale** : nouveau script `scripts/memory-load.mjs` (ex. `node --expose-gc scripts/memory-load.mjs 60`) qui simule 60 contenus de 400 segments et compare les sondages avant/après. Sur ce profil : 300 sondages `listJobs()` passent de 6,7 s à 0,13 s, le pic RSS de 202 Mo à 84 Mo, et la rétention mémoire de `getJob()` de 5,7 Mo à 0 Mo.
- **Tests ajoutés** : résumés légers sans segments, `listActiveJobs`, éviction des jobs terminés au-delà du plafond, conservation des jobs actifs, `updateJob` sur un job du disque, écriture ZIP progressive identique à la lecture, restauration des workers seuls et reprise ciblée des couvertures.

### Téléchargement des liens fiable et progression en direct dans Status

- **Cause du blocage** : après `POST /upload-url`, le serveur téléchargeait le flux en silence dans `enqueueJobFromStream` (job créé avec `sourceReady: false`, aucun journal, aucune mise à jour de progression, aucun délai de lecture). Un site qui cessait d'envoyer des données, coupait la connexion ou envoyait un flux incomplet laissait le job sur « En attente d'un worker, 0 % » sans fin ni erreur visible. La route attendait aussi la fin complète du téléchargement avant de répondre `202`.
- **Délais** (`lib/remote-media.js`, `lib/config.js`) : délai maximal sans données reçues (60 s, `REMOTE_IDLE_TIMEOUT_MS`) et délai total (2 h, `REMOTE_TOTAL_TIMEOUT_MS`) appliqués à toutes les lectures du flux (en-têtes, corps, redirections, playlist et segments HLS). Un flux qui ne répond plus est abandonné avec un message clair.
- **Flux vide ou tronqué** : un fichier vide est refusé ; si les octets reçus ne correspondent pas au `Content-Length` annoncé (flux coupé ou incomplet), le job passe en échec et la source partielle est supprimée. L'en-tête `Accept-Encoding: identity` garantit que la taille annoncée correspond aux octets comptés.
- **Progression dans Status** : nouveau statut/étape `downloading` (« Téléchargement du lien ») avant `queued`. Le job enregistre `downloadStartedAt`, `downloadReceived`, `downloadTotal` et `downloadedAt` ; `GET /api/jobs/:id` et `GET /api/status` exposent `downloadReceived`, `downloadTotal`, `downloadPercent`, `downloadSpeed` et `downloadEtaSeconds`. `computeProgress` calcule le pourcentage, la vitesse et le temps restant ; Status et la page Convertir affichent pourcentage, octets reçus / taille totale, vitesse et temps restant. « En attente d'un worker » n'apparaît qu'une fois le fichier entièrement téléchargé (`sourceReady: true`, `status: "queued"`).
- **Aucun worker nécessaire** : le Dashboard télécharge lui-même la source dans `outputs/<id>/source` ; le worker Altare ou local n'intervient qu'après, pour convertir le fichier complet.
- **Réponse immédiate** : `POST /upload-url` répond `202` avec `{ "jobId" }` dès la création du job ; le téléchargement continue en arrière-plan (`lib/pipeline.js`) et les échecs passent le job en erreur visible dans Status et Contenus.
- **Journaux serveur** (`server.js`, `lib/pipeline.js`) : `[lien] ouverture du lien : <URL sans paramètres ni identifiants>`, `[job <id>] téléchargement du lien démarré`, progression toutes les 15 s et aux paliers 25/50/75 % (`[job <id>] téléchargement du lien : 42 % — 407,2 Mo / 969,6 Mo (3,2 Mo/s, reste ~2 min 55 s)`), puis `terminé` (taille, durée, débit) ou `échoué` (message).
- **Reprise/redémarrage** : un job encore en `downloading` au redémarrage est marqué en échec avec un message clair (`lib/workers.js`) ; `resumeJob` refuse un téléchargement encore en cours.
- **Tests** : délais sans données et total, flux vide, flux tronqué, lien bloqué avec job en erreur et source partielle supprimée, réponse `202` immédiate, étape `downloading` avec champs dans `/api/jobs/:id` et `/api/status`, passage en `En attente d'un worker` seulement après téléchargement complet sans worker externe, journaux sans paramètres secrets, affichage Status/Convertir.
- `README.md` et `WORKERS.md` mis à jour (section « Ajouter une vidéo par lien », dépannage).

### Audit du téléchargement des liens

- **Délai sans données et backpressure** (`lib/remote-media.js`) : le délai de 60 s restait armé en permanence, y compris quand le consommateur (FFmpeg ou écriture disque) ralentissait alors que le réseau était sain ; il pouvait couper un téléchargement valide. Il ne compte plus que pendant une attente réelle de données (en-têtes ou lecture du corps) et est désarmé entre deux lectures. Le délai total reste inchangé.
- **Sécurité (SSRF)** (`lib/remote-media.js`, `lib/config.js`, `server.js`) : les liens vers `localhost`, les IP privées, link-local (`169.254.169.254`), multicast et les domaines internes (`.internal`, `.local`) sont refusés (`400`), à chaque requête et à chaque redirection, avec contrôle DNS des adresses résolues. `REMOTE_ALLOW_PRIVATE_HOSTS=1` lève ce contrôle pour un usage local maîtrisé (activé uniquement dans les tests).
- **HTML déguisé** : une page HTML est refusée même sans en-tête `text/html`, grâce à la détection sur les premiers octets.
- **Playlist HLS** : la réponse déjà ouverte sert à lire la playlist ; plus de seconde requête GET sur le lien (utile pour les liens signés à usage unique).
- **Fuites de connexion et de mémoire** : quand le flux source est détruit avant la fin (échec disque, FFmpeg arrêté), le lecteur HTTP est annulé tout de suite et la connexion au site source est fermée ; les tampons de préfixe sont libérés après lecture.
- **Affichage** : durée lisible arrondie sans « 1 h 60 min » (`formatRemoteDuration`) ; pour un lien sans `Content-Length`, Status affiche « — » au lieu d'un faux « 0 % » ; message d'espace disque spécifique au lien (au lieu du texte « MP4 index à la fin / Fast Start »).
- **Documentation** : README précisé (étape « Téléchargement du lien » en file distribuée ; en mode direct, le lien alimente FFmpeg en flux), `.env.example` complété (`REMOTE_IDLE_TIMEOUT_MS`, `REMOTE_TOTAL_TIMEOUT_MS`, `REMOTE_ALLOW_PRIVATE_HOSTS`).
- **Tests ajoutés** : flux chunked sans `Content-Length` (téléchargement complet, pourcentage inconnu puis total renseigné), HTML sans en-tête `text/html`, lien au-delà de 8 Go (`413`), redirections en boucle ou vers un protocole non HTTP(S), lecture lente/backpressure sans faux délai, destruction du flux qui ferme la connexion source, refus SSRF (127.0.0.1, localhost, 169.254.169.254), bornes de vitesse et de temps restant (jamais négatifs), arrondi des durées, téléchargement interrompu par un redémarrage du serveur (job en erreur, source partielle supprimée).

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
