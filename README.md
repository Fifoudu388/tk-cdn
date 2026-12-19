# tk-cdn

Convertit une vidéo en HLS chiffré AES-128, cache chaque segment dans les pixels d'un PNG, et envoie ces PNG sur le CDN de TikTok. Le lecteur récupère les PNG, les décode dans un service worker et joue la vidéo.

> Projet de démonstration, à but éducatif uniquement.

> **Workers FFmpeg** : pour la mise en place complète d'un worker (variables, création du jeton, Railway ou machine locale, FFmpeg, sécurité, vérifications et dépannage), suis le guide dédié **[WORKERS.md](WORKERS.md)**.
>
> Les changements récents sont listés dans **[CHANGELOG.md](CHANGELOG.md)**.

## Prérequis

- Node.js 20 ou plus récent
- Un compte TikTok Business : `org_id` et cookie de session

## Installation

```bash
npm install
cp .env.example .env
# éditer .env : ADMIN_USER, ADMIN_PASSWORD, TIKTOK_ORG_ID et TIKTOK_COOKIE
npm start
```

Ouvrir http://localhost:3000, se connecter, choisir une vidéo, lancer la conversion, puis regarder le lecteur.

Toute la configuration passe par des variables d'environnement (voir `.env.example`). Le fichier `.env` reste local et n'est jamais commité. `ADMIN_USER` et `ADMIN_PASSWORD` sont obligatoires : sans eux, le serveur refuse de démarrer avec un message clair. TikTok est obligatoire. Dropbox est facultatif : sans `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` et `DROPBOX_REFRESH_TOKEN`, l'application fonctionne normalement et l'envoi Dropbox est simplement indiqué comme non configuré.

Le cookie se copie depuis une session connectée sur business.tiktok.com (outils de développement → onglet Réseau → en-tête `Cookie`). Le jeton CSRF est extrait du cookie `csrftoken` s'il n'est pas renseigné. L'`org_id` est l'identifiant du Business Center (pas celui du compte annonceur).

## Connexion et comptes

- tk-cdn est privé : sans session, la page, les API, les flux `/hls/:jobId/...` et la clé `/key/:jobId` sont refusés (redirection vers `/login` ou HTTP 401). Le bouton **Déconnexion** est dans la barre du haut.
- **Partage public d'un dossier** : depuis l'onglet **Médias**, le menu « … » ou le bouton de partage d'un dossier permet d'activer un lien public en lecture seule (`/partage/<jeton>`), de le copier, de le réinitialiser ou de le désactiver. La page publique, accessible sans compte, liste uniquement les vidéos prêtes et non supprimées/corbeille du dossier et de ses sous-dossiers (nom du dossier, titres, durées, couvertures via une route protégée par le jeton du dossier) ; aucune description, aucun jeton stable de média et aucune autre donnée privée n'y figure. Chaque lecture depuis cette page ouvre le player public existant avec un nouveau jeton de lecture éphémère lié au média, à l'IP du visiteur et à la portée du dossier (4 h) : playlist et clé servies par le serveur, segments lus directement sur le CDN TikTok, jamais via tk-cdn/Railway. Renommer le dossier conserve le lien ; retirer un média du dossier, le mettre à la corbeille ou supprimer le dossier le retire du partage. Réinitialiser ou désactiver le partage refuse l'ancien lien et les lectures éphémères ouvertes depuis ce partage. Le jeton du dossier est sauvegardé dans `media.json` et restauré avec Dropbox. Voir la section **Partage public d'un dossier**.
- **Lien public de lecture (par média)** : chaque média prêt reçoit un jeton de partage aléatoire stable, visible et copiable par son propriétaire dans la fiche du média et le menu d'actions (`/player.html?job=<id>&t=<jeton>`). Ce lien ouvre le lecteur sans compte. Chaque ouverture du player crée côté serveur un **jeton de lecture éphémère** unique, aléatoire, lié à l'adresse IP du visiteur et valable **4 heures** (`PUBLIC_PLAY_TTL_SECONDS`, 14400 par défaut). Le player utilise ce jeton éphémère pour la playlist (`/api/public/player/<id>/master.m3u8?t=<jeton éphémère>`) et la clé AES (`/api/public/player/<id>/key?t=<jeton éphémère>`) ; le jeton stable du lien de partage n'est jamais accepté par ces routes ni présent dans les URLs servies. La playlist contient les URLs signées et fraîches du CDN TikTok pour les segments (résolues à chaque lecture) : le navigateur télécharge les PNG directement sur le CDN TikTok, les décode dans son service worker et déchiffre le segment avec la clé. **Aucun segment ni flux vidéo ne passe par tk-cdn/Railway** ; seule la playlist (et la clé de 16 octets) transite par le serveur. Deux visites créent deux jetons différents. Un jeton éphémère utilisé depuis une autre IP : 403 ; expiré après 4 h : 410 ; absent : 401 ; faux ou d'un autre média : 403 ; média à la corbeille ou supprimé : 404. Une nouvelle visite du player après expiration crée un jeton neuf pendant que l'ancien reste refusé. Les réponses publiques sont en `Cache-Control: no-store`. Les jetons éphémères sont gardés en mémoire (plafonnés, purgés toutes les 10 min et à chaque création/vérification) et ne sont pas sauvegardés dans Dropbox : les visiteurs en reçoivent un nouveau à leur prochaine visite. Le propriétaire peut réinitialiser le lien de partage dans la fiche du média ou le menu d'actions (`POST /api/media/:id/public-link/reset`) : nouveau jeton stable et révocation des jetons de lecture en cours. Le jeton stable est sauvegardé dans `media.json` (donc dans `tkcdn-state.zip`) pour que le lien reste identique après une restauration Dropbox. **IP derrière Railway** : le serveur fait confiance à un seul proxy (`trust proxy = 1`) et lit l'IP ajoutée à la fin de `X-Forwarded-For` par le proxy Railway, pas une valeur écrite par le client. Le reste reste privé : `/all`, API, `/hls/<autre id>`, `/key/<autre id>`, `/hls-direct/...` (admin) et les autres médias ne deviennent pas publics.
- Variables obligatoires : `ADMIN_USER` et `ADMIN_PASSWORD`. Si l'une manque, le serveur refuse de démarrer (`Démarrage refusé : ADMIN_USER et ADMIN_PASSWORD manquent…`). `SESSION_SECRET` est facultatif mais recommandé (par exemple `openssl rand -hex 32`) : il signe le cookie de session ; s'il est vide, la clé est dérivée du mot de passe admin. Changer le mot de passe admin (ou `SESSION_SECRET`) ferme les sessions en cours.
- Mots de passe : hachage **scrypt** avec sel aléatoire, jamais en clair, comparaison en temps constant. Le compte admin est synchronisé au démarrage dans `<DATA_DIR>/users.json` (identifiant, hachage, rôle `admin`/`user`, date de création).
- Cookie de session `tkcdn_session` : signé (HMAC-SHA256), `HttpOnly`, `SameSite=Lax`, `Secure` automatiquement en production (`NODE_ENV=production` ou requête HTTPS derrière un proxy), durée **7 jours** (`Max-Age=604800`). La **Déconnexion** révoque aussi le cookie côté serveur : un cookie copié avant la déconnexion est refusé (liste de révocation en mémoire, vidée au redémarrage ; changer `SESSION_SECRET` ou le mot de passe admin ferme toutes les sessions).
- Frein contre les essais en boucle : après 5 échecs pour un même identifiant depuis la même adresse, la connexion est bloquée 5 minutes, et après 30 échecs toutes identifiants confondus depuis la même IP, la connexion est bloquée 10 minutes (HTTP 429 avec `Retry-After`).
- En-têtes de sécurité : `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Content-Security-Policy` (`frame-ancestors 'self'; base-uri 'self'; object-src 'none'`), `Referrer-Policy: no-referrer`, HSTS en HTTPS, `X-Powered-By` supprimé ; pages et API privées sensibles en `Cache-Control: no-store`.
- **Playlists et archives** : les playlists envoyées par un worker et celles importées d'une archive sont validées strictement (balises HLS connues, une seule clé AES vers `/key/<id>?k=<jeton>`, segments exacts du contenu dans l'ordre). À la lecture (`/hls`, player public, lien direct), la clé et chaque segment sont réécrits par le serveur : aucune URL externe d'une playlist stockée n'est servie. À l'import, chaque segment n'est rattaché qu'à l'image TikTok nommée exactement `<id>-seg_xxxxx` ; la suppression d'un contenu ne supprime que les images portant ce préfixe. Les archives ZIP sont bornées avant et pendant leur décompression.
- Les comptes publics sont préparés (`users.json` avec rôles `admin`/`user`, contenus rattachés à un propriétaire et listes Contenus, Status, Bibliothèque et archives filtrées par propriétaire ; les contenus existants sont rattachés à l'admin) mais **l'inscription publique reste désactivée** : aucune page d'inscription, `POST /api/auth/register` répond 403. Pour l'activer plus tard, il suffira d'ouvrir l'inscription (`createUser` existe dans `lib/users.js`) et d'ajouter une page compte.
- **Lien m3u8 direct (admin seulement)** : dans **Contenus**, chaque vidéo prête affiche pour l'admin un bouton **Copier le lien m3u8**. Le lien (`/hls-direct/<id>/master.m3u8?t=...`) est signé (HMAC), limité à ce contenu et valable 24 h ; il fonctionne sans cookie de session dans VLC ou une application externe. La playlist, les segments et la clé passent par tk-cdn, qui décode les PNG TikTok à la volée. Les comptes `user` ne voient pas ce bouton et reçoivent 403 sur `GET /api/contents/:id/direct-link` et sur `/hls-direct/...` (jeton invalide ou expiré : 403 aussi). Un lien d'admin ne donne accès qu'aux contenus de l'admin, jamais à ceux d'un autre compte. Le lien et la clé ne sont jamais écrits dans les logs.

## Fonctionnement

1. **Conversion** (`lib/pipeline.js`, `lib/ffmpeg.js`) : le fichier envoyé n'est pas écrit sur disque : il part directement dans FFmpeg par son entrée standard (`pipe:0`), qui encode en H.264 + AAC, découpe en segments `.ts` et chiffre chaque segment en AES-128 (une clé aléatoire par vidéo). FFmpeg écrit ses segments au fur et à mesure dans le dossier de travail, avec `temp_file` pour qu'un segment n'apparaisse qu'une fois complet. Exception : un MP4 dont l'index (`moov`) est à la fin ne peut pas être lu en flux. Le serveur détecte ce cas dès les premiers octets, stocke alors temporairement le fichier dans `outputs/<id>/source` s'il reste assez d'espace (sinon message clair demandant un export « Fast Start »), puis le supprime après réussite ; en cas d'échec il reste pour « Reprendre ». L'espace disque (`lib/disk.js`) raisonne sur l'espace de travail (un ou deux segments + marge, environ 128 Mo), plus la taille du fichier seulement pour ce repli MP4, et non sur la taille totale de la vidéo. Il est vérifié avant de démarrer puis pendant l'encodage : si le disque approche du plein, FFmpeg est arrêté proprement, les segments partiels sont supprimés et le contenu affiche une erreur lisible.
2. **Camouflage** (`lib/png.js`) : chaque segment `.ts` est écrit dans les pixels d'un PNG RVBA 8 bits (largeur 1024). En-tête : magie `TKCDNP01` + longueur sur 4 octets, puis le segment, puis du bourrage aléatoire. TikTok réencode l'image mais conserve les pixels exacts et supprime les blocs texte : cacher dans les pixels résiste à ce traitement.
3. **Envoi** (`lib/tiktok.js`, `lib/pipeline.js`) : chaque segment est camouflé en PNG et envoyé à l'API TikTok Business dès que FFmpeg l'a produit, pendant que la conversion continue. Le dossier de travail ne garde que **un ou deux segments** : quand l'envoi prend du retard, FFmpeg est mis en pause (`SIGSTOP`) puis repris dès qu'un segment est libéré. Dès que TikTok confirme l'image, le segment local est supprimé du disque ; le serveur garde le `webUri` et la liste des segments déjà envoyés. Une petite pause sépare les images (150 ms, 350 ms dès 20 segments, 600 ms dès 60 segments). Les erreurs temporaires (code TikTok 10009, HTTP 5xx/429, timeout, erreur réseau) sont relancées automatiquement avec des pauses croissantes de 2 s, 5 s, 15 s puis 30 s (5 essais au total). Pendant l'attente, Status affiche « Nouvelle tentative (erreur TikTok 10009) ». Après un échec définitif d'un segment, FFmpeg est arrêté proprement et le contenu passe en échec : la liste des segments déjà envoyés, le segment en échec, `master.m3u8`, `enc.key` et `job.json` sont conservés. Le bouton « Reprendre » de l'onglet Contenus relance l'envoi des segments locaux restants s'ils suffisent, sinon il retire les anciens segments TikTok et repart de zéro avec la vidéo d'origine — possible seulement pour un MP4 du repli `source` ; pour une vidéo lue en flux sans source conservée, un message clair demande de renvoyer la vidéo.
4. **Lecture** (`server.js`, `public/player.html`, `public/sw.js`) : quand le lecteur connecté demande `master.m3u8`, le serveur récupère les URLs CDN signées et à jour depuis la bibliothèque TikTok (elles expirent au bout d'environ 24 h) et les insère dans la playlist. Un service worker intercepte ces URLs, extrait le `.ts` des pixels du PNG et le renvoie au lecteur hls.js. La clé AES est servie par le serveur local, protégée par un jeton. Le **player public** (`/player.html?job=<id>&t=<jeton stable>`) reçoit à chaque visite un jeton de lecture éphémère lié à l'IP du visiteur (4 h) injecté dans la page ; il utilise la playlist publique `/api/public/player/<id>/master.m3u8?t=<jeton éphémère>` et la clé publique `/api/public/player/<id>/key?t=<jeton éphémère>`, sans session. La playlist publique est régénérée à la volée avec les URLs signées fraîches du CDN TikTok (elles expirent en ~24 h) ; le service worker du navigateur extrait le `.ts` du PNG et hls.js le déchiffre avec la clé. Aucune route publique ne sert de segment : le flux vidéo va du CDN TikTok au navigateur, jamais par tk-cdn/Railway.
5. **Contenus** (onglet « Contenus », `public/js/contents.js`, `server.js`) : liste les vidéos envoyées (nom, date, durée, taille, segments, lien de lecture), filtrées par propriétaire (chaque contenu porte `owner`), permet de les renommer, copier leur lien, voir leurs segments et les supprimer avec confirmation. Un contenu en échec propose aussi « Reprendre » (`POST /api/contents/:id/resume`). La liste vient des fichiers de suivi `outputs/*/job.json` (anciens contenus compris) et des archives TikTok dont les segments sont nommés `<uuid>-seg_xxxxx`. Supprimer un contenu efface ses images TikTok (`DELETE /api/contents/:id`), qu'il soit terminé ou en échec, son dossier `outputs/<id>` (segments locaux et vidéo d'origine compris) et son entrée de suivi ; les images isolées ne sont pas touchées.
6. **Sauvegarde et réimport** (`lib/archive.js`) : chaque contenu terminé propose un bouton « Archive » (`POST /api/contents/archive`) qui télécharge un ZIP contenant `master.m3u8`, `enc.key`, `job.json`, `segments.json` (liste des segments avec leurs liens TikTok), `LISEZMOI.txt` et `manifest.json`. La sélection multiple de l'onglet Contenus permet d'exporter plusieurs contenus dans une seule archive. C'est le seul moyen de récupérer une vidéo si le volume `/data` ou le serveur est perdu : sans `enc.key` et `master.m3u8`, les images TikTok sont indéchiffrables et illisibles. Le bouton « Importer une archive » (`POST /api/contents/import`) recrée `outputs/<id>/` sur un nouveau serveur et rattache le contenu à la bibliothèque TikTok actuelle en retrouvant chaque image par son nom (`<id>-seg_xxxxx`) et son `file_id` ; les liens signés `ibyteimg` de l'archive (valables environ 24 h) ne sont pas nécessaires, le serveur redemande des liens frais à la lecture. Les segments `.ts` ne sont pas dans l'archive. Garder une archive en sécurité : elle contient la clé AES.
7. **Sauvegarde Dropbox** (`lib/dropbox.js`, `lib/state.js`) : si Dropbox est configuré, chaque conversion réussie envoie automatiquement son archive ZIP sur Dropbox dans `/tk-cdn/<id>.zip` (dans le dossier de l'application pour un accès « App folder »). En plus des archives par contenu, l'application envoie une **sauvegarde d'état complète** `/tk-cdn/tkcdn-state.zip` contenant `manifest.json`, `users.json` (identifiants, hashs scrypt, rôles), `media.json` (dossiers, sous-dossiers, affectations, titres, descriptions, corbeille, références de couvertures, jetons publics des médias et des dossiers partagés), `jobs/<id>.json` (données de job et état « déjà envoyé »), `covers/<id>.bin` (octets des couvertures) et `workers.json` (configuration des workers : nom, capacité, empreintes SHA-256 des jetons dédiés, version et mise à jour demandée, jamais les jetons en clair). Un planificateur côté serveur passe aussi toutes les 30 min (`DROPBOX_BACKUP_INTERVAL_MINUTES`, réglable) et peu après le démarrage : il parcourt les contenus prêts localement et envoie ceux dont l'archive manque sur Dropbox ou dont la version a changé (contenu renommé, repris ou réimporté), puis envoie l'état complet si son empreinte a changé (l'empreinte inclut `workers.json`). En plus de cette passe, toute modification de la configuration des workers (création, révocation, mise à jour demandée ou terminée, changement de version) déclenche une sauvegarde d'état immédiate, regroupée si plusieurs changements arrivent ensemble : le nouveau `workers.json` part donc sur Dropbox en quelques secondes, sans attendre les 30 min. Au démarrage, si le serveur n'a aucune configuration locale des workers (`<DATA_DIR>/data/workers.json` absent, par exemple après un redéploiement sans volume), il restaure automatiquement `workers.json` depuis `/tk-cdn/tkcdn-state.zip` avant d'accepter les requêtes : les workers existants continuent avec leur jeton habituel, sans être recréés. Un `workers.json` local existant, même vide après révocation de tous les workers, reste prioritaire sur Dropbox au démarrage. Une empreinte du contenu (`backupSignature`) est enregistrée dans `job.dropbox.signature` pour éviter les doublons et les renvois inutiles ; un contenu déjà à jour est ignoré. L'onglet Contenus affiche l'état de l'envoi (en cours, envoyée avec le chemin, à mettre à jour, échec avec message clair) et propose un bouton « Envoyer sur Dropbox » / « Renvoyer sur Dropbox » (`POST /api/contents/:id/dropbox`). Le bouton **Récupérer depuis Dropbox** (`POST /api/contents/dropbox/restore`, réservé à l'administrateur) liste les archives de `/tk-cdn`, restaure d'abord la sauvegarde d'état complète (comptes, dossiers, fiches, corbeille, couvertures, configuration des workers, état « déjà envoyé »), puis télécharge et réimporte les archives de contenu absentes localement (recherche des images TikTok par nom et `file_id`). Les couvertures sont d'abord recherchées dans la bibliothèque TikTok actuelle ; si une image a disparu, elle est réenvoyée depuis `covers/<id>.bin` de la sauvegarde Dropbox avec un avertissement, sinon la fiche est marquée couverture indisponible sans bloquer le reste. Un utilisateur non-admin reçoit 403 et ne peut jamais importer l'archive d'un autre compte. Une archive dont les images TikTok ont disparu de la bibliothèque n'est pas créée : elle est signalée en erreur pour ce contenu. Le résultat affiche par exemple « 12 récupérées, 0 déjà présente, 0 erreur ». L'API Dropbox est appelée avec `fetch` et OAuth2 : le jeton d'accès court est renouvelé automatiquement avec le refresh token, et renouvelé une fois si Dropbox répond 401. Un échec Dropbox (jeton révoqué, réseau, permission) est enregistré dans `job.dropbox` mais ne met jamais le contenu en échec : il reste prêt et lisible. Sans les trois variables Dropbox, le planificateur ne fait rien et aucun message n'est affiché.
8. **Bibliothèque** (onglet « Bibliothèque », `public/js/library.js`, `lib/tiktok.js`) : liste les images de la bibliothèque TikTok (nom, date, aperçu) et permet de les supprimer avec confirmation. La suppression passe par `POST /api/v3/bm/material/delete/` avec la liste `ids` contenant les **`file_id`** des images (pas les `material_id`).
9. **Status** (onglet « Status », `public/js/status.js`, `GET /api/status`) : suivi en temps réel des conversions (en cours, récentes et archives TikTok). Un média ajouté par lien affiche d'abord « Téléchargement du lien » avec le pourcentage, les octets reçus sur la taille totale, la vitesse et le temps restant ; « En attente d'un worker » n'apparaît qu'après le téléchargement complet. En mode distribué, chaque carte indique le worker qui traite le job (`Worker : …`).
10. **Médias et couvertures** (onglet « Médias », `public/js/media.js`, `lib/media.js`) : chaque utilisateur a ses propres dossiers et sous-dossiers (dossiers par défaut `Film` et `Série` créés à la première ouverture), avec renommage, déplacement, titres, descriptions et corbeille. Un dossier partagé publiquement porte un badge **Partagé** dans la liste et un bandeau dans son contenu ; sa page publique dédiée est décrite dans **Partage public d'un dossier**. Les couvertures ne sont plus stockées sur le disque local : elles sont envoyées dans la bibliothèque Images TikTok du compte annonceur sous le nom `<id>-cover-<aléa>` (PNG 640 px max, préparé en mémoire). `GET /api/media/:id/cover` redemande une URL CDN fraîche depuis la bibliothèque puis sert les octets ; si TikTok échoue, la réponse est une erreur claire (502) et la fiche reste disponible. Un upload ou changement de couverture échoué laisse l'ancienne couverture intacte. Le bouton « Depuis TikTok » extrait une image fixe du premier segment vidéo (déchiffrement AES puis décodage H.264) et l'enregistre comme couverture sur TikTok. L'ancien fichier `outputs/<id>/cover.jpg` est migré une seule fois vers TikTok puis supprimé. Le serveur calcule un pourcentage réel : durée traitée par FFmpeg (`-progress`) pour la conversion, puis segments envoyés à TikTok (les deux avancent en parallèle). L'onglet indique l'étape, la vitesse, les segments, le temps écoulé, le temps restant et les erreurs. La page interroge `/api/status` toutes les secondes (sondage court, sans connexion persistante, donc fiable derrière le proxy Railway) et chaque conversion a sa propre carte. Pendant une relance automatique, l'étape affichée est « Nouvelle tentative (erreur TikTok 10009) » avec le numéro d'essai et le délai. Les jobs terminés sont relus depuis `outputs/*/job.json` après un redémarrage ; un job interrompu par un redémarrage est marqué en échec et peut être repris s'il reste des segments locaux ou la vidéo source (repli MP4).

### Ajouter une vidéo par lien

Dans l'onglet **Convertir**, le champ **Ou un lien vers une vidéo (MP4, M3U8, …)** accepte un lien HTTP(S) vers un fichier vidéo (MP4, MOV, WebM…) ou une playlist HLS `.m3u8` non chiffrée. Le serveur télécharge le lien (en suivant les redirections), puis le média suit le même chemin que pour un fichier envoyé : même conversion, même stockage dans `outputs/<id>/` et mêmes envois TikTok et Dropbox. La route utilisée est `POST /upload-url` (JSON `{ "url", "referer", "origin", "seg", "id" }`, session requise, réponse `202` avec `{ "jobId" }`).

Deux champs optionnels, **Referer** et **Origin**, sont ajoutés aux requêtes de téléchargement (y compris pour les segments d'une playlist M3U8) pour les sites qui répondent `403` sans ces en-têtes. Le serveur refuse les liens non HTTP(S), limite le média à 8 Go et affiche une erreur claire si le site source échoue (`403`, `404`, délai dépassé, page HTML, playlist chiffrée).

Le téléchargement est fait par le serveur, **sans worker** : le job n'est mis en file pour un worker qu'une fois le fichier entièrement écrit dans `outputs/<id>/source`.

- **Progression dans Status et dans Convertir** : pendant le téléchargement, le job porte l'étape **Téléchargement du lien** avec le pourcentage, les octets reçus sur la taille totale, la vitesse et le temps restant estimé (`downloadReceived`, `downloadTotal`, `downloadPercent`, `downloadSpeed`, `downloadEtaSeconds` dans `GET /api/jobs/:id` et `GET /api/status`). L'étape **En attente d'un worker** n'apparaît qu'après la fin complète du téléchargement.
- **Réponse immédiate** : `POST /upload-url` répond `202` avec `{ "jobId" }` dès que le job existe ; le téléchargement et la conversion continuent en arrière-plan et se suivent par `/api/jobs/:id` et Status.
- **Délais** : le téléchargement est abandonné après 60 s sans aucune donnée reçue (`REMOTE_IDLE_TIMEOUT_MS`) ou après 2 h au total (`REMOTE_TOTAL_TIMEOUT_MS`), réglables en millisecondes dans les variables d'environnement.
- **Flux vide ou tronqué** : un lien sans contenu est refusé ; si la source envoie moins d'octets que le `Content-Length` annoncé ou coupe la connexion, le job passe en **échec** avec un message clair et la source partielle est supprimée.
- **Journaux serveur** : `[lien] ouverture du lien : https://hôte/chemin` (URL sans paramètres de requête ni identifiants), `[job <id>] téléchargement du lien démarré`, progression (`[job <id>] téléchargement du lien : 42 % — 407,2 Mo / 969,6 Mo (3,2 Mo/s, reste ~2 min 55 s)`) puis `terminé` ou `échoué`. Un téléchargement bloqué sans données laisse donc une trace et passe en erreur.

## Partage public d'un dossier

La page publique d'un dossier permet de partager des vidéos avec des personnes sans compte tk-cdn (une classe, un projet, etc.) sans ouvrir le reste de l'application.

### Activer et partager un dossier

1. Se connecter et ouvrir l'onglet **Médias**.
2. Sur la carte du dossier, cliquer sur l'icône de partage ou ouvrir le menu « … » puis **Partager ce dossier…**. Le dialogue **Partager « … »** s'ouvre.
3. Cliquer sur **Activer le partage** : le lien public `/partage/<jeton>` s'affiche avec le bouton **Copier**. Le dossier porte alors un badge **Partagé** dans la liste et un bandeau **Dossier partagé publiquement** quand on l'ouvre.
4. **Réinitialiser le lien** génère un nouveau jeton : l'ancien lien et les lectures ouvertes depuis ce partage ne fonctionnent plus. **Désactiver le partage** révoque le lien ; l'ancien lien reste refusé même si le partage est réactivé plus tard (nouveau jeton).
5. Le lien mène à une page publique dédiée (sans compte) qui liste les vidéos prêtes du dossier et de ses sous-dossiers, groupées par sous-dossier. Un clic sur une carte ouvre le player public avec un bouton **Retour au dossier**.

### Ce qui est visible et protégé

- Seuls les médias **prêts** (`status: "done"`), non supprimés et non mis à la corbeille, encore rangés dans le dossier partagé ou l'un de ses sous-dossiers, apparaissent. Les sous-dossiers vides sont masqués.
- La page publique n'affiche que le nom du dossier, les noms des sous-dossiers, les titres, les durées et les couvertures des vidéos. Elle n'expose ni description, ni propriétaire, ni segment, ni `webUri`, ni jeton stable de média, ni aucune API privée (`/api/media`, `/api/contents`, `/api/status`, `/api/library`, `/hls/...`, `/key/...` restent refusés sans session).
- Chaque visite d'une vidéo depuis le dossier crée un **jeton de lecture éphémère** unique lié au média, à l'IP du visiteur et au partage du dossier (TTL 4 h). La playlist (`/api/public/player/<id>/master.m3u8?t=...`) et la clé (`/api/public/player/<id>/key?t=...`) n'acceptent que ce jeton éphémère, jamais le jeton du dossier ni un jeton stable de média ; les segments pointent directement sur le CDN TikTok. Aucun flux vidéo ne transite par Railway.
- Un jeton éphémère émis depuis un dossier partagé est refusé (403) si le média quitte le dossier, part à la corbeille, si le partage est réinitialisé/désactivé ou si le dossier est supprimé. Un jeton éphémère reste aussi lié à l'IP (403 depuis une autre IP) et au média (403 sur un autre média).
- La couverture publique est servie par `/api/public/folder/<jeton>/cover/<id>` uniquement si le jeton du dossier est valide et si le média est toujours prêt dans le sous-arbre partagé ; les réponses publiques sont en `Cache-Control: no-store`, avec `Referrer-Policy: no-referrer` et `X-Robots-Tag: noindex, nofollow`.
- **Renommer** un dossier conserve son identifiant et son jeton : le lien continue de fonctionner et le nouveau nom s'affiche. **Déplacer** un média hors du dossier (ou d'un sous-dossier vers « Sans dossier ») le retire du partage ; le remettre dedans le réaffiche. **Supprimer** un dossier supprime son jeton et révoque ses lectures éphémères : l'ancien lien répond 404.
- Le jeton du dossier est stocké uniquement dans `<DATA_DIR>/data/media.json` (avec les jetons stables des médias) et est sauvegardé/restauré dans `tkcdn-state.zip` (Dropbox). Les jetons de lecture éphémères restent en mémoire et ne sont jamais sauvegardés. Aucun jeton n'est écrit dans les journaux.

### Vérifier sur Railway

- Se connecter en admin, ouvrir **Médias**, activer le partage d'un dossier contenant une vidéo prête : un badge **Partagé** et le lien `/partage/<jeton>` doivent apparaître.
- Ouvrir ce lien dans une fenêtre de navigation privée (sans session) : le dossier et ses vidéos prêtes doivent s'afficher ; ouvrir une vidéo doit lire la playlist et les segments directement depuis le CDN TikTok, sans flux vidéo vers Railway.
- Vérifier qu'un média d'un autre dossier, une vidéo en corbeille et les API privées restent inaccessibles depuis la navigation privée, et que le HTML public ne contient aucun jeton stable de média.
- Réinitialiser puis désactiver le partage : l'ancien lien doit répondre 404 et une lecture déjà ouverte depuis ce partage doit être refusée (403).
- Après une sauvegarde/restauration Dropbox (`Récupérer depuis Dropbox`), vérifier que le même lien de dossier fonctionne et que le badge **Partagé** est toujours présent.

## Lire un média depuis Visionary (CORS et Cloudflare)

Visionary (`https://alpha-visionary.xo.je`) lit un média tk-cdn dans son propre lecteur : il ouvre le lien public `https://tk.visionary.qzz.io/player.html?job=<id>&t=<jeton>` dans le navigateur du visiteur, lit le jeton de lecture éphémère injecté dans la page (lié à l'IP du visiteur, 4 h), puis charge la playlist publique `/api/public/player/<id>/master.m3u8?t=<jeton>` et la clé `/api/public/player/<id>/key?t=<jeton>`. Les segments restent lus directement sur le CDN TikTok.

### CORS (côté tk-cdn)

- **Origines autorisées** : variable `CORS_ORIGINS` (liste séparée par des virgules). Par défaut : `https://alpha-visionary.xo.je`, `http://localhost:3000`, `http://127.0.0.1:3000`, `http://localhost:5173` et `http://127.0.0.1:5173`. Pour n'autoriser que Visionary en production : `CORS_ORIGINS=https://alpha-visionary.xo.je`. Une entrée `*` (ou contenant `*`) est ignorée ; le serveur ne renvoie jamais `Access-Control-Allow-Origin: *`.
- **Routes concernées** (GET et préflight OPTIONS uniquement) : `/player.html`, `/api/public/player/<id>/master.m3u8`, `/api/public/player/<id>/key`, ainsi que les fichiers statiques publics du lecteur (`/style.css`, `/sw.js`, `/js/player.js`, `/js/png-payload.js`, `/vendor/hls.min.js`). La clé privée `/key/<id>` n'est pas concernée.
- **Réponse** : si l'en-tête `Origin` est exactement dans la liste, `Access-Control-Allow-Origin` renvoie cette origine, avec `Vary: Origin` et `Access-Control-Expose-Headers` (type, longueur, cache, plage). Sinon, aucun en-tête CORS n'est ajouté : le navigateur bloque la lecture de la réponse.
- **Préflight `OPTIONS`** : traité avant le contrôle de session, sans authentification. Origine autorisée : `204` avec `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers` (`Accept`, `Cache-Control`, `Content-Type`, `If-Modified-Since`, `If-None-Match`, `Pragma`, `Range`) et `Access-Control-Max-Age: 600`. Origine inconnue : `403` sans en-tête CORS.
- **Protection inchangée** : le jeton éphémère reste lié au média et à l'IP du visiteur (`403` depuis une autre IP), TTL 4 h (`410` expiré), jeton stable du lien de partage refusé (`403`). `/api/media`, `/api/contents`, `/api/jobs`, `/api/status`, `/hls/<id>` et `/key/<id>` restent `401` sans session, sans en-tête CORS et avec un préflight `OPTIONS` refusé (`401`). Aucun cookie n'est utilisé par ces routes CORS publiques.

### Cloudflare (défi sur `tk.visionary.qzz.io`)

Quand le domaine est proxifié par Cloudflare (nuage orange), un challenge (règle WAF, Super Bot Fight Mode, Security Level…) peut répondre `403` ou une page HTML à la place de tk-cdn pour les requêtes `fetch`/`XHR` du navigateur. Le dépôt ne peut pas l'empêcher, car Cloudflare répond avant Railway. Réglage à faire dans le tableau de bord Cloudflare (zone contenant `tk.visionary.qzz.io`), sans changer le domaine ni le proxy :

1. Ouvrir **Security rules** (ancien tableau de bord : **Security → WAF → Custom rules**) → **Create rule** → **Custom rules**.
2. Nom : `Visionary - player public sans challenge`.
3. **When incoming requests match** → **Edit expression** :
   ```
   (http.host eq "tk.visionary.qzz.io" and (http.request.uri.path eq "/player.html" or starts_with(http.request.uri.path, "/api/public/player/") or http.request.uri.path eq "/style.css" or http.request.uri.path eq "/sw.js" or http.request.uri.path eq "/js/player.js" or http.request.uri.path eq "/js/png-payload.js" or http.request.uri.path eq "/vendor/hls.min.js"))
   ```
4. **Then take action** → **Skip**. Cocher ce qui bloque aujourd'hui : au minimum **All managed rules**, **All Super Bot Fight Mode rules** et **Security Level** (ajouter **Browser Integrity Check** si le challenge persiste). Placer la règle **avant** toute règle personnalisée *Managed Challenge* (les règles personnalisées s'exécutent dans l'ordre).
5. Déployer. Si un challenge venait d'une règle *Custom rules* `Managed Challenge` qui couvre tout le domaine, alternative : modifier son expression avec `and not (http.request.uri.path eq "/player.html" or starts_with(http.request.uri.path, "/api/public/player/"))`.
6. **Bot Fight Mode** (offre Free, **Security → Bots**) ne peut pas être ignoré par une règle Skip (limite documentée par Cloudflare) : s'il est activé et qu'il challenge ces requêtes, le désactiver ou passer à Super Bot Fight Mode (qui, lui, peut être ignoré par la règle Skip).
7. Ne pas créer de règle Cache « Cache Everything » ni de règle Transform qui ajoute `Access-Control-Allow-Origin` sur ces chemins : tk-cdn envoie déjà les en-têtes CORS et `Cache-Control: no-store` ; un en-tête CORS en double ferait échouer le navigateur.
8. Vérifier dans **Security Events** que les requêtes vers `/api/public/player/...` ont l'action *Skip* (pas *Managed Challenge*), puis dans la console du navigateur sur `https://alpha-visionary.xo.je` :
   ```js
   const r = await fetch("https://tk.visionary.qzz.io/player.html?job=<id>&t=<jeton>", { mode: "cors" });
   r.ok && r.headers.get("access-control-allow-origin");
   ```
   La playlist et la clé doivent se charger dans l'onglet Réseau, sans requête de segment vers `tk.visionary.qzz.io`.

### Vérifier sur Railway

- Redéployer le service Dashboard (les fichiers statiques et `server.js` ont changé). Si `CORS_ORIGINS` n'est pas défini, la liste par défaut inclut Visionary ; pour restreindre en production, ajouter `CORS_ORIGINS=https://alpha-visionary.xo.je`.
- Depuis un terminal (le préflight doit répondre `204` et contenir `Access-Control-Allow-Origin: https://alpha-visionary.xo.je`, ou renvoyer le challenge Cloudflare tant que la règle Cloudflare n'est pas en place) :
  ```bash
  curl -i -X OPTIONS "https://tk.visionary.qzz.io/api/public/player/<id>/master.m3u8" \
    -H "Origin: https://alpha-visionary.xo.je" -H "Access-Control-Request-Method: GET"
  ```
- Ouvrir le lien public d'un média prêt depuis Visionary : la lecture doit démarrer ; le jeton éphémère reste lié à l'IP du visiteur et les segments viennent du CDN TikTok.

## Workers FFmpeg (file distribuée)

> **Guide complet de mise en place d'un worker : [WORKERS.md](WORKERS.md)** (schéma, toutes les variables, création du jeton, déploiement Railway et local Windows/Linux/macOS, FFmpeg, sécurité, vérifications, pannes et dépannage détaillé).

La conversion peut être déléguée à plusieurs workers FFmpeg pour traiter plusieurs vidéos en parallèle et éviter une grosse file d'attente. Le serveur principal reste la source de vérité : comptes, médias, `job.json`, clé AES (`enc.key`), playlist finale, jeton public et envoi Dropbox restent chez lui. **Le mode à un seul serveur ne change pas** : sans worker externe et avec `WORKER_DISTRIBUTED=auto` (défaut), l'upload part toujours directement dans FFmpeg en flux.

### Fonctionnement

- **Modes** (`WORKER_DISTRIBUTED`) : `auto` (défaut) = conversion directe tant qu'aucun worker externe n'est connecté, puis file distribuée dès qu'un worker externe se connecte ; `on` = toutes les nouvelles vidéos sont mises en file et attendent un worker (même si le worker local est seul) ; `off` = file désactivée, les workers externes peuvent se connecter mais ne reçoivent aucun job.
- **Le serveur peut être worker lui-même** : le worker local intégré (`WORKER_LOCAL=1` par défaut) réclame les jobs de la file et exécute le pipeline dans le processus du serveur (`WORKER_CONCURRENCY=1` par défaut, nom affiché `WORKER_NAME`, « Serveur principal » par défaut). Mettre `WORKER_LOCAL=0` pour n'utiliser que des workers externes.
- **Ajouter un worker externe** : lancer un second processus (autre service Railway, autre machine, conteneur) avec `node worker.js` (`npm run worker`). Il se connecte au serveur avec `WORKER_SERVER_URL` et `WORKER_TOKEN`. Il déclare son nombre de jobs simultanés (`WORKER_CONCURRENCY`, plafonné à 8 et à la capacité du worker enregistré dans l'interface). `WORKER_SERVER_URL` doit être en **HTTPS** (HTTP est accepté uniquement vers `localhost`/`127.0.0.1`) ; le worker refuse de démarrer sinon. Le serveur limite les échecs d'authentification worker par IP et accepte la playlist uniquement après validation stricte.
- **Upload en mode distribué** : la vidéo est d'abord stockée temporairement dans `outputs/<id>/source` sur le serveur (la clé `enc.key` est créée tout de suite), puis le job passe en attente (`queued`). Le serveur vérifie l'espace disque disponible pour la source et les segments avant d'accepter l'upload. La source est supprimée après réussite (elle reste en cas d'échec pour « Reprendre »).
- **File et bail (lease)** : un worker disponible réclame un job (`POST /api/workers/claim`). Le serveur pose un bail unique de `WORKER_LEASE_SECONDS` (180 s par défaut) : un autre worker ne peut pas réclamer le même job. Par défaut, le worker contacte le Dashboard environ une fois par minute (`WORKER_POLL_MS=60000`, heartbeat `60000` ms imposé par le serveur = bail / 3) : le bail de 180 s et la fenêtre « en ligne » (2 heartbeats + 5 s, plafonnée au bail) absorbent un contact manqué. Le worker renouvelle son bail par heartbeat et par progression ; il télécharge la source avec son bail, exécute FFmpeg, chiffre en AES-128, envoie les PNG à TikTok, puis renvoie la playlist `master.m3u8`. Le serveur réécrit la playlist, associe les `file_id` TikTok, marque le contenu prêt, crée le jeton public et envoie l'archive sur Dropbox comme pour une conversion locale.
- **Progression en temps réel** : le worker envoie son avancement (étape, pourcentage, vitesse, segments générés/envoyés, nouvelle tentative TikTok) au serveur ; l'onglet **Status** l'affiche comme une conversion locale, avec le nom du worker.
- **Échec, reprise et absence de double exécution** : si un worker ne donne plus signe de vie (bail expiré), s'arrête ou redémarre, le serveur libère le bail et remet le job en file, jusqu'à `WORKER_MAX_ATTEMPTS` essais (3 par défaut). Les anciens segments TikTok du job sont nettoyés avant le nouvel essai. Un échec définitif (vidéo illisible, TikTok en erreur, disque plein) laisse le job en erreur avec un message clair : le bouton **Reprendre** de **Contenus** supprime les anciens segments TikTok et remet le job en file. Un worker dont le bail a été perdu voit ses requêtes refusées (HTTP 409) et arrête le job ; il ne peut pas écraser le travail d'un autre worker. Au redémarrage du serveur, les jobs distribués en cours sont remis en file (ou en échec si la source manque ou si le nombre d'essais est atteint).
- **TikTok et Dropbox côté worker** : un worker n'a besoin ni de Dropbox ni des identifiants TikTok. Le serveur transmet la configuration TikTok (`TIKTOK_ORG_ID`, `TIKTOK_COOKIE`, jeton CSRF) dans la réponse d'authentification et de claim, sur la connexion HTTPS authentifiée par le jeton. Un worker peut aussi définir ses propres `TIKTOK_ORG_ID` / `TIKTOK_COOKIE` : ils sont alors prioritaires. Dropbox reste toujours exécuté par le serveur principal.
- **Disque** : le worker télécharge la source et garde un ou deux segments comme le pipeline normal ; il vérifie l'espace libre avant et pendant FFmpeg (source + segments + réserve). Sur le serveur, chaque vidéo en attente occupe la taille de sa source dans `outputs/<id>/source` jusqu'à sa réussite : prévoir de la place si beaucoup d'uploads attendent.

### Ajouter et gérer un worker dans l'interface admin

1. Se connecter avec le compte administrateur : un onglet **Workers** apparaît dans la barre du haut (les comptes `user` ne le voient pas et reçoivent 403 sur `/api/workers`).
2. L'onglet montre le mode (conversion directe ou file distribuée), le nombre de jobs en attente/en cours, le worker local et les workers connectés (nom, statut Disponible / En cours / Hors ligne, **version**, jobs simultanés, dernier contact, job en cours avec son avancement). Chaque worker a un bouton **Mettre à jour** et la section un bouton **Tout mettre à jour** : ils marquent les workers pour qu'ils appliquent le paquet du Dashboard à leur prochain contact. L'état se met à jour **automatiquement toutes les 60 s** (statut, dernier battement, jobs en cours) sans clic ni rechargement ; l'onglet se rafraîchit aussi immédiatement à son ouverture et quand la page redevient visible.
3. Dans **Ajouter un worker**, saisir un nom et le nombre de jobs simultanés (1 à 8), puis **Générer le jeton**. Le jeton et les quatre variables `WORKER_SERVER_URL`, `WORKER_TOKEN`, `WORKER_NAME`, `WORKER_CONCURRENCY` s'affichent **une seule fois** avec un bouton pour copier la configuration. Le serveur ne garde que le hash du jeton dans `<DATA_DIR>/data/workers.json` (droits 600, ignoré par Git).
4. **Révoquer** un worker supprime son jeton, le retire de la liste et remet immédiatement ses jobs en cours en file pour un autre worker. Un jeton révoqué reçoit 401 et le worker s'arrête avec un message clair.
5. Alternative : définir `WORKER_TOKEN` sur le serveur (jeton partagé). Les workers qui l'utilisent apparaissent avec la mention « Jeton partagé » et ne peuvent être révoqués que par changement de la variable puis redémarrage du serveur. Avec ce jeton partagé, donner un `WORKER_NAME` différent à chaque worker : le nom identifie l'instance (capacité et jobs distincts). Pour une révocation individuelle, préférer un jeton dédié créé dans l'interface.
6. **Sauvegarde et restauration Dropbox** : la configuration des workers (`<DATA_DIR>/data/workers.json`, empreintes SHA-256 uniquement) est incluse dans `tkcdn-state.zip` sur Dropbox et sauvegardée immédiatement à chaque changement (création, révocation, mise à jour). Après un redéploiement sans données locales, le Dashboard la restaure automatiquement au démarrage : les workers existants restent acceptés avec leur jeton habituel, sans être recréés. En cas de `401` après une restauration, voir **Sauvegarde des jetons** dans [WORKERS.md](WORKERS.md). La carte **Sauvegarde Dropbox** de l'onglet **Workers** propose aussi **Tout envoyer** (sauvegarde immédiate de tout l'état, y compris la configuration des workers) et **Tout récupérer** (restauration complète après confirmation), avec le résultat daté ou l'erreur affichée.

### Déployer un worker sur une autre instance Railway

1. Créer un second service Railway à partir du même dépôt GitHub (même image Docker, FFmpeg inclus). Aucun volume n'est obligatoire : le worker utilise un dossier temporaire pour la source et les segments (on peut monter un volume et garder `DATA_DIR=/data` si le disque temporaire est petit).
2. Dans **Settings → Deploy** de ce service, remplacer la commande de démarrage par `node worker.js` (ou ajouter une variable et utiliser une commande personnalisée équivalente). Le service worker n'a pas besoin de domaine public ni de healthcheck HTTP.
3. Ajouter les variables du worker :
   - `WORKER_SERVER_URL` = l'URL HTTPS publique du serveur principal (par exemple `https://tk.visionary.qzz.io` ou l'URL Railway du serveur) ;
   - `WORKER_TOKEN` = le jeton créé dans **Workers** (ou le `WORKER_TOKEN` partagé du serveur) ;
   - `WORKER_NAME` = un nom lisible (`Worker Railway 2`) ;
   - `WORKER_CONCURRENCY` = nombre de conversions simultanées (`1` par défaut ; 2 ou plus si assez de CPU et de disque).
   Optionnel : `WORKER_POLL_MS` (60 000 ms par défaut), `WORKER_HEARTBEAT_MS` (sinon imposé par le Dashboard : bail / 3, plafonné à 60 000 ms), `DATA_DIR`, `FFMPEG_PATH`. Ne pas mettre `ADMIN_USER`, `ADMIN_PASSWORD`, Dropbox, ni `PORT` : le worker n'écoute aucun port. Si le worker n'a pas de `TIKTOK_ORG_ID` / `TIKTOK_COOKIE`, il reçoit ceux du serveur. Utiliser impérativement HTTPS (Railway fournit un domaine HTTPS ; sur un serveur privé, placer le worker et le serveur sur le même réseau privé ou derrière HTTPS) car le jeton protège l'accès à la file.
4. Déployer : les journaux du service worker affichent `Worker FFmpeg « … » prêt …` puis les jobs pris en charge. Dans l'onglet **Workers** du serveur, le worker passe en ligne. Sans volume, un redéploiement du worker interrompt son job en cours : le serveur attend l'expiration du bail (`WORKER_LEASE_SECONDS`, 180 s par défaut) puis remet le job en file pour un autre worker ou pour le worker local.
5. Régler le serveur principal : avec `WORKER_DISTRIBUTED=auto` (défaut), les nouveaux uploads partent en file dès qu'un worker externe est en ligne. Pour forcer la file même sans worker externe, mettre `WORKER_DISTRIBUTED=on` ; pour que seul le serveur convertisse, ne pas ajouter de worker externe (ou `WORKER_LOCAL=0` pour n'utiliser que les workers externes).

### Déployer un worker sur une machine locale ou un autre serveur

Prérequis : Node.js 20 ou plus récent, FFmpeg (`npm install` installe `ffmpeg-static`, sinon définir `FFMPEG_PATH=/usr/bin/ffmpeg`).

```bash
npm install
WORKER_SERVER_URL=https://tk.visionary.qzz.io \
WORKER_TOKEN=le_jeton_cree_dans_Workers \
WORKER_NAME="Mon PC" \
WORKER_CONCURRENCY=2 \
npm run worker
```

Le worker crée son dossier de travail dans `DATA_DIR` (par défaut `os.tmpdir()/tkcdn-worker`). Il n'écrit rien dans les comptes, les médias ni Dropbox du serveur. Pour le lancer en service (systemd, PM2, Docker), utiliser la même image Docker avec la commande `node worker.js` et les variables ci-dessus. Le worker se reconnecte automatiquement si le réseau ou le serveur est temporairement indisponible ; après une coupure, le serveur remet le job en file à l'expiration du bail.

#### Mettre à jour un worker depuis le Dashboard (`tk update`)

Le Dashboard sert le paquet du worker (source + version + empreinte SHA-256) sur `GET /api/workers/package` et `GET /api/workers/package/download`, protégés par le jeton worker. Le paquet ne contient que le code du worker : aucun `.env`, aucune donnée, aucun jeton. Dans l'onglet **Workers**, chaque worker affiche sa version ; **Mettre à jour** (ou **Tout mettre à jour**) le marque : à son prochain contact (heartbeat ou claim, environ une fois par minute par défaut), il ne prend pas de nouveau job, télécharge le paquet, vérifie l'empreinte et sa version, remplace ses fichiers, redémarre puis renvoie sa nouvelle version. Un worker occupé finit d'abord son job en cours. Le worker local (« Serveur principal ») suit le déploiement du Dashboard et n'est pas mis à jour par ce bouton.

Sur la box, installer une fois la commande `tk` (un lien vers `bin/tk.mjs` ; ni git ni GitHub ne sont nécessaires ensuite) :

```bash
cd ~/tk-cdn
bash scripts/install-tk.sh     # ou : npm link
# le script crée le lien tk dans /usr/local/bin (sinon ~/.local/bin)
tk version
```

Mise à jour manuelle sur la box (vérifie la version, télécharge le paquet, contrôle l'empreinte, remplace le code et relance le worker si `<DATA_DIR>/worker.pid` pointe sur un worker en cours) :

```bash
tk update           # --force pour réinstaller la même version
```

Variables utiles sur la box : `WORKER_SERVER_URL`, `WORKER_TOKEN`, `WORKER_NAME`, `WORKER_CONCURRENCY`, et au besoin `WORKER_POLL_MS` (60 000 ms par défaut), `WORKER_HEARTBEAT_MS` (sinon imposé par le Dashboard), `DATA_DIR`, `FFMPEG_PATH`. Côté Dashboard : `WORKER_LEASE_SECONDS` (180 s par défaut). Le fichier `.env` à la racine du dossier du worker est lu automatiquement par `node worker.js` et par `tk update`. `tk update` remplace les fichiers source, pas `node_modules` : relancer `npm ci` seulement si `package-lock.json` a changé. **Ancien worker** (code d'avant cette version, sans numéro de version) : il continue de fonctionner normalement et reçoit toujours ses jobs ; pour le mettre à niveau une première fois, lancer `tk update` sur la box (ou récupérer le code une fois) puis redémarrer le worker ; ensuite le bouton du Dashboard fonctionne.

### Vérifier sur Railway

- Ouvrir l'onglet **Workers** avec le compte admin : le serveur principal (worker local) et chaque worker externe apparaissent avec leur statut ; le mode affiché correspond à `WORKER_DISTRIBUTED`.
- Envoyer une vidéo en mode distribué : **Status** doit afficher « En attente d'un worker » puis la conversion avec `Worker : <nom>`, et la jauge avancer. La vidéo terminée se lit comme avant (player privé, lien public, jeton éphémère, segments directs TikTok).
- Dans l'onglet **Workers**, vérifier que le job en cours et le pourcentage apparaissent sur le bon worker, puis que le worker redevient « Disponible ».
- Dans les journaux du serveur et du worker, vérifier qu'aucun jeton (`WORKER_TOKEN`) ni cookie TikTok n'apparaît en clair, et que le service worker affiche bien `prêt`.
- Tester une coupure : arrêter le worker pendant un job ; après le délai `WORKER_LEASE_SECONDS`, le job doit être remis en file et terminé par un autre worker (ou par le worker local si `WORKER_LOCAL=1`).
- Vérifier l'espace disque du volume `/data` du serveur : chaque vidéo en attente y stocke temporairement sa source dans `outputs/<id>/source` ; la source est supprimée après réussite. Sur un worker Railway sans volume, vérifier que le disque temporaire suffit (source + un ou deux segments + réserve).

## Récupérer une vidéo après la perte du serveur

1. Avant de quitter un serveur (ou régulièrement), ouvrir **Contenus** et cliquer sur **Archive** pour chaque vidéo, ou sélectionner plusieurs vidéos puis **Exporter la sélection**. Si Dropbox est configuré, chaque vidéo prête y est aussi envoyée automatiquement (et le bouton **Envoyer sur Dropbox** permet de renvoyer une archive). Garder les fichiers `.zip` hors du serveur (ordinateur, disque externe, Dropbox).
2. Sur le nouveau serveur, se connecter au même compte TikTok Business (mêmes `TIKTOK_ORG_ID` et `TIKTOK_COOKIE`) : les images des segments doivent être présentes dans la bibliothèque.
3. Ouvrir **Contenus**, cliquer sur **Importer une archive** et choisir le `.zip`. Le contenu réapparaît prêt à lire, sans reconvertir ni renvoyer les segments.
4. Si les liens signés de l'archive ont expiré (environ 24 h), ce n'est pas un problème : l'import retrouve les images par leur `file_id` et leur nom dans la bibliothèque, et la lecture génère de nouveaux liens signés.
5. Avec Dropbox : se connecter avec le compte administrateur, ouvrir **Contenus** et cliquer sur **Récupérer depuis Dropbox**. Le serveur restaure l'état complet (`tkcdn-state.zip` : comptes, dossiers et sous-dossiers, titres/descriptions, corbeille, couvertures, contenus et état « déjà envoyé »), puis télécharge les archives de `/tk-cdn` qui ne sont pas déjà locales et les réimporte par la même logique que **Importer une archive**. Le résumé indique les comptes, dossiers, médias et contenus récupérés, ainsi que les avertissements éventuels ; une archive dont les images TikTok ont disparu est signalée sans être créée, et une couverture introuvable est réenvoyée depuis la sauvegarde ou signalée indisponible sans casser le reste. Tu peux aussi télécharger une archive depuis Dropbox (dossier de l'application ou `/tk-cdn/<id>.zip`) et l'importer avec **Importer une archive**. L'archive Dropbox contient exactement le même ZIP que le bouton **Archive**. **Sécurité** : `tkcdn-state.zip` contient les hashs des comptes et les octets des couvertures, et les archives `<id>.zip` contiennent la clé AES (`enc.key`) : protéger l'accès au compte Dropbox et ne jamais partager ces fichiers.

## Configurer la sauvegarde Dropbox

L'envoi Dropbox utilise une application Dropbox API avec un jeton de rafraîchissement (refresh token). Il faut trois variables : `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` et `DROPBOX_REFRESH_TOKEN`.

### 1. Créer l'application dans l'App Console Dropbox

1. Ouvrir https://www.dropbox.com/developers/apps et se connecter avec le compte Dropbox dédié aux sauvegardes.
2. Cliquer sur **Create app**.
3. Choisir **Scoped access** (accès limité aux permissions choisies).
4. Choisir **App folder** (recommandé : l'application ne voit qu'un dossier dédié `Applications/<nom de l'app>`) ou **Full Dropbox** (accès à tout le compte). Valider avec **Create app**.
5. Onglet **Permissions** : cocher `files.content.write` (obligatoire pour l'envoi), `files.content.read` (téléchargement des archives) et `files.metadata.read` (liste du dossier `/tk-cdn` pour **Récupérer depuis Dropbox**), puis cliquer sur **Submit**. Si tu ajoutes une permission après avoir déjà obtenu un jeton, relance `npm run dropbox:auth` et remplace `DROPBOX_REFRESH_TOKEN`.
6. Onglet **Settings** : noter **App key** et **App secret** (bouton **Show**). Dans la section **OAuth 2**, ajouter l'adresse de redirection `http://localhost:53682/callback` dans **Redirect URIs**, puis **Add**.

### 2. Obtenir le refresh token (méthode automatique)

Dans le dossier du projet, mettre l'App key et l'App secret dans `.env` :

```bash
DROPBOX_APP_KEY=ta_cle
DROPBOX_APP_SECRET=ton_secret
```

Lancer :

```bash
npm run dropbox:auth
```

La commande affiche une adresse `https://www.dropbox.com/oauth2/authorize?...` : l'ouvrir dans un navigateur, se connecter au bon compte Dropbox et cliquer sur **Allow**. Dropbox redirige vers `http://localhost:53682/callback`, la commande échange le code automatiquement et affiche les trois lignes à copier dans `.env` :

```bash
DROPBOX_APP_KEY=...
DROPBOX_APP_SECRET=...
DROPBOX_REFRESH_TOKEN=...
```

Redémarrer ensuite le serveur (`npm start`). Si le port 53682 est occupé : `DROPBOX_AUTH_PORT=53683 npm run dropbox:auth` et ajouter `http://localhost:53683/callback` dans les Redirect URIs Dropbox.

Le refresh token est réutilisable et ne se périme pas seul. S'il est révoqué (Dropbox → Settings → Connected apps → retirer l'app, ou régénération), relancer `npm run dropbox:auth` et mettre à jour `DROPBOX_REFRESH_TOKEN`.

### 3. Utilisation

- Chaque conversion réussie envoie automatiquement l'archive vers `/tk-cdn/<id>.zip` (chemin relatif au dossier de l'app en mode App folder).
- Un planificateur serveur repasse toutes les 30 min (`DROPBOX_BACKUP_INTERVAL_MINUTES`, en minutes) et une fois peu après le démarrage : il envoie les archives manquantes ou dont la version a changé (contenu renommé, repris ou réimporté), ignore celles déjà à jour, puis envoie la sauvegarde d'état `/tk-cdn/tkcdn-state.zip` si l'état a changé. Une empreinte de chaque envoi est gardée (`job.dropbox.signature`, et `<DATA_DIR>/data/dropbox-backup.json` pour l'état). Si une couverture n'est plus disponible sur TikTok, les octets déjà présents dans la sauvegarde Dropbox sont conservés au lieu d'être effacés.
- La sauvegarde d'état inclut `workers.json` (configuration des workers, empreintes SHA-256 uniquement, aucun jeton en clair). Un changement de configuration des workers (création, révocation, mise à jour demandée ou terminée) déclenche une sauvegarde immédiate, sans attendre la passe de 30 min. Au démarrage d'un Dashboard sans `workers.json` local, la configuration est restaurée automatiquement depuis `tkcdn-state.zip` avant l'ouverture du service : les workers existants continuent avec leur jeton habituel.
- Dans **Contenus**, chaque carte prête affiche l'état Dropbox (en cours, envoyée avec le chemin, à mettre à jour, ou échec avec le message) et un bouton **Envoyer sur Dropbox** / **Renvoyer sur Dropbox**. Un envoi écrase l'archive précédente du même contenu.
- Dans l'onglet **Workers**, la carte **Sauvegarde Dropbox** propose deux actions réservées à l'administrateur : **Tout envoyer** (`POST /api/dropbox/backup`) sauvegarde immédiatement tout l'état du Dashboard sur Dropbox (`tkcdn-state.zip` : comptes, dossiers et médias, couvertures, fiches des contenus, configuration des workers avec empreintes des jetons uniquement), affiche la date/heure et les compteurs, ou l'erreur claire si Dropbox n'est pas configuré ou échoue. **Tout récupérer** (`POST /api/contents/dropbox/restore`) demande une confirmation avant de remplacer les comptes, médias et workers locaux, puis restaure ce même état complet et les archives vidéo absentes localement, avec le résultat daté. Les archives vidéo individuelles restent envoyées depuis **Contenus** ou par le planificateur.
- Le bouton **Récupérer depuis Dropbox** (admin uniquement) restaure l'état complet (`users.json`, `media.json`, jobs, couvertures, `workers.json`) puis les archives de `/tk-cdn` absentes localement, avec la même logique que **Importer une archive**. La même action est disponible dans l'onglet **Workers** via **Tout récupérer** (avec confirmation). Le résultat s'affiche dans **Contenus** (contenus, comptes, dossiers, médias, couvertures et avertissements) ; une archive dont les images TikTok ont disparu n'est pas créée et son erreur est indiquée pour ce contenu. Un contenu récupéré est marqué comme déjà envoyé sur Dropbox pour éviter un renvoi immédiat. Un compte non-admin reçoit 403 sur la restauration complète et sur la sauvegarde manuelle `POST /api/dropbox/backup`.
- Sans les trois variables, la mention « Dropbox non configuré » apparaît dans **Contenus**, les boutons Dropbox sont désactivés, le planificateur ne fait rien et aucun message n'est affiché dans la console ; conversion, lecture et archives locales restent inchangées.
- En cas d'échec (jeton révoqué, réseau coupé, permission manquante), le message explique la cause et le contenu reste prêt à lire. Le planificateur réessaie à la passe suivante.

## Fichiers produits

Tous les fichiers écrits sont dans `DATA_DIR` (racine du projet par défaut, `/data` dans l'image Docker) :

- `<DATA_DIR>/outputs/<jobId>/master.m3u8` : playlist avec les noms de segments (réécrite à la volée)
- `<DATA_DIR>/outputs/<jobId>/job.json` : métadonnées du traitement, dont le nom d'origine, la durée, la taille, le propriétaire (`owner`) et la correspondance segment → `webUri` / `file_id` (survit au redémarrage)
- `<DATA_DIR>/users.json` : comptes utilisateurs (identifiant, mot de passe haché scrypt, rôle `admin`/`user`, date de création), créé au démarrage (droits 600, ignoré par Git)
- `<DATA_DIR>/data/media.json` : rangement des médias par utilisateur (dossiers, affectations, titres, descriptions, corbeille, références des couvertures TikTok, jeton public stable par média et jeton public des dossiers partagés), écrit avec droits 600
- `<DATA_DIR>/data/dropbox-backup.json` : empreinte et résumé du dernier envoi de la sauvegarde d'état Dropbox (droits 600)
- Les couvertures ne sont pas stockées sur disque : elles vivent dans la bibliothèque Images TikTok (`<id>-cover-<aléa>`) et dans `covers/<id>.bin` du ZIP d'état Dropbox
- `<DATA_DIR>/outputs/<jobId>/enc.key` : clé AES de la vidéo
- `<DATA_DIR>/outputs/<jobId>/seg_*.ts` : segments chiffrés en transit (un ou deux au maximum pendant la conversion), supprimés dès que TikTok confirme l'envoi et conservés seulement en cas d'échec pour la reprise
- `<DATA_DIR>/outputs/<jobId>/source` : vidéo d'origine, uniquement dans le repli d'un MP4 à index final en mode direct, ou pour tout job de la file distribuée en attente/échec (stockée le temps de la conversion, supprimée après réussite, gardée en cas d'échec pour « Reprendre »)
- `<DATA_DIR>/data/workers.json` : jetons des workers créés dans l'interface admin, stockés sous forme de hash SHA-256 avec leur nom et capacité (droits 600, ignoré par Git), sauvegardé dans `tkcdn-state.zip` sur Dropbox à chaque changement et restauré automatiquement au démarrage si absent
- `<DATA_DIR>/tmp/` : dossier temporaire (les vidéos sont lues en flux en mode direct ; archives d'import et nettoyage des vieux fichiers)

## Déploiement sur Railway

Le dépôt contient un `Dockerfile` (Node 24 + FFmpeg), un `railway.json` et un `.env.example`.

1. Sur GitHub, se connecter avec le compte qui possède `tk-cdn`, puis ouvrir le dépôt.
2. Dans Railway : **New Project** → **Deploy from GitHub repo** → choisir ce dépôt. Railway lit `railway.json` et construit l'image Docker.
3. Ajouter un volume : ouvrir le service → **Variables** / **Settings** → **Volumes** → **New Volume**, point de montage `/data`. (Plan gratuit : un seul volume, taille limitée ; c'est suffisant pour des tests.)
4. Ajouter les variables du service (onglet **Variables**) : `ADMIN_USER` et `ADMIN_PASSWORD` (obligatoires pour la connexion), `TIKTOK_ORG_ID`, `TIKTOK_COOKIE`, et si besoin `TIKTOK_CSRF_TOKEN` et `SESSION_SECRET` (recommandé : `openssl rand -hex 32`). Pour la sauvegarde Dropbox, ajouter aussi `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` et `DROPBOX_REFRESH_TOKEN` (obtenues avec `npm run dropbox:auth`), et si besoin `DROPBOX_BACKUP_INTERVAL_MINUTES` (30 par défaut). Ne pas remplir `PORT`, Railway le fournit. `DATA_DIR=/data` est déjà défini par le `Dockerfile`, on peut aussi le mettre explicitement. Le volume `/data` garde aussi `users.json`.
5. Redéployer, puis ouvrir **Settings** → **Networking** → **Generate Domain** pour obtenir l'URL HTTPS publique. Le healthcheck Railway utilise `/login` (accessible sans session).
6. Ouvrir cette URL : la page de connexion s'affiche. Se connecter avec `ADMIN_USER` et `ADMIN_PASSWORD` ; l'application fonctionne ensuite comme en local (conversion, Contenus, lecture, suppression). En HTTPS, le cookie de session est automatiquement `Secure`.

**Le volume est obligatoire** : sans lui, chaque redémarrage ou redéploiement efface `outputs/<id>` (clé `enc.key`, `master.m3u8`, `job.json`). Les vidéos existantes ne seront plus listées ni lisibles, même si les segments sont toujours sur TikTok. Avec le volume monté sur `/data`, `DATA_DIR=/data` garde ces fichiers entre les redémarrages.

Si le compte Railway change et que le volume `/data` est perdu, les archives `.zip` téléchargées depuis **Contenus** ou envoyées sur Dropbox permettent de restaurer chaque vidéo sur le nouveau serveur. Sans archive, les images TikTok restent visibles comme « Archive TikTok » mais sont indéchiffrables (clé `enc.key` perdue).

Vérifier aussi le flux réseau du player public (onglet Réseau du navigateur) : la playlist et la clé viennent du domaine Railway, mais les segments (PNG) viennent des domaines TikTok/CDN (`*.ibyteimg.com`, `*.tiktokcdn*.com`), et aucune requête de segment ne part vers Railway. Si le navigateur bloque ces requêtes directes pour une raison de CORS ou de réseau, la lecture échoue avec un message d'erreur ; voir la section Limites.

Pour les workers FFmpeg sur Railway, voir la section **Workers FFmpeg (file distribuée)** : créer un second service avec la commande `node worker.js`, les variables `WORKER_SERVER_URL`, `WORKER_TOKEN`, `WORKER_NAME`, `WORKER_CONCURRENCY`, puis vérifier l'onglet **Workers**, **Status** et la reprise après coupure.

Limite du plan gratuit : le disque est petit (1 Go de disque temporaire et 0,5 Go de volume). Le pipeline en flux permet de convertir de grosses vidéos sans stocker la source ni tous les segments : préférer un MP4 « Fast Start » (index au début) pour éviter le stockage temporaire du repli. Le service peut s'endormir ou s'arrêter selon le quota. Les cookies TikTok restent à renouveler à la main dans les variables si la session expire.

Sur Railway, vérifier avec les vraies clés TikTok et Dropbox : l'upload d'une couverture dans la bibliothèque Images et sa lecture via une URL fraîche, une restauration complète sur un service vierge (volume `/data` vide) avec `Récupérer depuis Dropbox`, et la présence de `/tk-cdn/tkcdn-state.zip` dans le dossier Dropbox configuré. Vérifier aussi le **lien public** : copier le lien d'un média prêt dans **Médias** (fiche ou menu d'actions), l'ouvrir dans une fenêtre de navigation privée sans compte (la vidéo doit se lire), puis vérifier qu'un autre média, `/api/contents` ou `/api/media` restent refusés sans session. Vérifier de même le **partage d'un dossier** : activer le partage depuis **Médias**, ouvrir le lien `/partage/<jeton>` en navigation privée (vidéos prêtes et sous-dossiers visibles, lecture OK), puis réinitialiser/désactiver le partage et vérifier que l'ancien lien est refusé. Les tests automatisés couvrent ce cycle avec TikTok et Dropbox simulés localement, pas avec les vrais comptes.

## Limites

- Dépend de l'API interne TikTok Business et d'un cookie de session : une déconnexion ou une mise à jour de TikTok casse l'envoi et la lecture.
- Une archive restaurée ne redevient lisible que si les images des segments sont dans la bibliothèque TikTok du compte utilisé par le nouveau serveur. Si le compte TikTok change aussi, il faut renvoyer les segments : l'import refuse alors avec un message clair.
- Si le cookie expire, les playlists des nouvelles et anciennes vidéos ne peuvent plus s'afficher.
- Une couverture dont l'image TikTok a disparu et qui n'a jamais été incluse dans une sauvegarde Dropbox (ou dont les octets sont absents de `tkcdn-state.zip`) ne peut pas être recréée : elle est signalée indisponible, le reste du média reste lisible.
- Navigateur requis : service worker, `DecompressionStream` et Media Source Extensions via hls.js (Chrome, Edge, Firefox récent, Safari récent). Le `.ts` est caché dans des PNG TikTok : la lecture directe depuis le CDN exige que TikTok renvoie `Access-Control-Allow-Origin` pour que le navigateur lise la réponse en JavaScript. Le player privé utilisait déjà ce mécanisme via son service worker ; si TikTok ne renvoie pas cet en-tête sur un domaine CDN, le navigateur bloque les segments (le player affiche alors une erreur réseau avec le code HTTP s'il est connu). Options réalistes dans ce cas, sans faire passer le flux par Railway : (1) servir les PNG/segments sur un stockage ou CDN tiers avec CORS (par exemple Cloudflare R2, Bunny ou Backblaze) ; (2) placer un petit proxy CDN tiers (par exemple un Cloudflare Worker) devant TikTok pour ajouter l'en-tête CORS, le flux passant alors par ce tiers et non par Railway ; (3) abandonner le camouflage PNG et héberger un HLS standard sur un CDN tiers. Le HLS natif de Safari/iOS ne sait pas décoder des PNG : le player dépend de hls.js, donc de Safari/iOS 17.1 ou plus récent (`ManagedMediaSource`) sur iPhone ; les anciens iPhone ne pourront pas lire les segments directs.
