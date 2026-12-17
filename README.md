# tk-cdn

Convertit une vidéo en HLS chiffré AES-128, cache chaque segment dans les pixels d'un PNG, et envoie ces PNG sur le CDN de TikTok. Le lecteur récupère les PNG, les décode dans un service worker et joue la vidéo.

> Projet de démonstration, à but éducatif uniquement.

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
- **Lien public de lecture (par média)** : chaque média prêt reçoit un jeton aléatoire stable, visible et copiable par son propriétaire dans la fiche du média et le menu d'actions (`/player.html?job=<id>&t=<jeton>`). Ce lien ouvre le lecteur sans compte et sert uniquement la playlist, les segments et la clé AES de CE média (`/api/public/player/<id>/...?t=<jeton>`). Sans jeton : 401 ; jeton faux ou d'un autre média : 403 ; média à la corbeille ou supprimé : 404. Le reste reste privé : `/all`, API, `/hls/<autre id>`, `/key/<autre id>`, `/hls-direct/...` (admin) et les autres médias ne deviennent pas publics. Le jeton est sauvegardé dans `media.json` (donc dans `tkcdn-state.zip`) pour que le lien reste identique après une restauration Dropbox.
- Variables obligatoires : `ADMIN_USER` et `ADMIN_PASSWORD`. Si l'une manque, le serveur refuse de démarrer (`Démarrage refusé : ADMIN_USER et ADMIN_PASSWORD manquent…`). `SESSION_SECRET` est facultatif mais recommandé (par exemple `openssl rand -hex 32`) : il signe le cookie de session ; s'il est vide, la clé est dérivée du mot de passe admin. Changer le mot de passe admin (ou `SESSION_SECRET`) ferme les sessions en cours.
- Mots de passe : hachage **scrypt** avec sel aléatoire, jamais en clair, comparaison en temps constant. Le compte admin est synchronisé au démarrage dans `<DATA_DIR>/users.json` (identifiant, hachage, rôle `admin`/`user`, date de création).
- Cookie de session `tkcdn_session` : signé (HMAC-SHA256), `HttpOnly`, `SameSite=Lax`, `Secure` automatiquement en production (`NODE_ENV=production` ou requête HTTPS derrière un proxy), durée **7 jours** (`Max-Age=604800`).
- Frein contre les essais en boucle : après 5 échecs pour un même identifiant depuis la même adresse, la connexion est bloquée 5 minutes (HTTP 429 avec `Retry-After`).
- Les comptes publics sont préparés (`users.json` avec rôles `admin`/`user`, contenus rattachés à un propriétaire et listes Contenus, Status, Bibliothèque et archives filtrées par propriétaire ; les contenus existants sont rattachés à l'admin) mais **l'inscription publique reste désactivée** : aucune page d'inscription, `POST /api/auth/register` répond 403. Pour l'activer plus tard, il suffira d'ouvrir l'inscription (`createUser` existe dans `lib/users.js`) et d'ajouter une page compte.
- **Lien m3u8 direct (admin seulement)** : dans **Contenus**, chaque vidéo prête affiche pour l'admin un bouton **Copier le lien m3u8**. Le lien (`/hls-direct/<id>/master.m3u8?t=...`) est signé (HMAC), limité à ce contenu et valable 24 h ; il fonctionne sans cookie de session dans VLC ou une application externe. La playlist, les segments et la clé passent par tk-cdn, qui décode les PNG TikTok à la volée. Les comptes `user` ne voient pas ce bouton et reçoivent 403 sur `GET /api/contents/:id/direct-link` et sur `/hls-direct/...` (jeton invalide ou expiré : 403 aussi). Un lien d'admin ne donne accès qu'aux contenus de l'admin, jamais à ceux d'un autre compte. Le lien et la clé ne sont jamais écrits dans les logs.

## Fonctionnement

1. **Conversion** (`lib/pipeline.js`, `lib/ffmpeg.js`) : le fichier envoyé n'est pas écrit sur disque : il part directement dans FFmpeg par son entrée standard (`pipe:0`), qui encode en H.264 + AAC, découpe en segments `.ts` et chiffre chaque segment en AES-128 (une clé aléatoire par vidéo). FFmpeg écrit ses segments au fur et à mesure dans le dossier de travail, avec `temp_file` pour qu'un segment n'apparaisse qu'une fois complet. Exception : un MP4 dont l'index (`moov`) est à la fin ne peut pas être lu en flux. Le serveur détecte ce cas dès les premiers octets, stocke alors temporairement le fichier dans `outputs/<id>/source` s'il reste assez d'espace (sinon message clair demandant un export « Fast Start »), puis le supprime après réussite ; en cas d'échec il reste pour « Reprendre ». L'espace disque (`lib/disk.js`) raisonne sur l'espace de travail (un ou deux segments + marge, environ 128 Mo), plus la taille du fichier seulement pour ce repli MP4, et non sur la taille totale de la vidéo. Il est vérifié avant de démarrer puis pendant l'encodage : si le disque approche du plein, FFmpeg est arrêté proprement, les segments partiels sont supprimés et le contenu affiche une erreur lisible.
2. **Camouflage** (`lib/png.js`) : chaque segment `.ts` est écrit dans les pixels d'un PNG RVBA 8 bits (largeur 1024). En-tête : magie `TKCDNP01` + longueur sur 4 octets, puis le segment, puis du bourrage aléatoire. TikTok réencode l'image mais conserve les pixels exacts et supprime les blocs texte : cacher dans les pixels résiste à ce traitement.
3. **Envoi** (`lib/tiktok.js`, `lib/pipeline.js`) : chaque segment est camouflé en PNG et envoyé à l'API TikTok Business dès que FFmpeg l'a produit, pendant que la conversion continue. Le dossier de travail ne garde que **un ou deux segments** : quand l'envoi prend du retard, FFmpeg est mis en pause (`SIGSTOP`) puis repris dès qu'un segment est libéré. Dès que TikTok confirme l'image, le segment local est supprimé du disque ; le serveur garde le `webUri` et la liste des segments déjà envoyés. Une petite pause sépare les images (150 ms, 350 ms dès 20 segments, 600 ms dès 60 segments). Les erreurs temporaires (code TikTok 10009, HTTP 5xx/429, timeout, erreur réseau) sont relancées automatiquement avec des pauses croissantes de 2 s, 5 s, 15 s puis 30 s (5 essais au total). Pendant l'attente, Status affiche « Nouvelle tentative (erreur TikTok 10009) ». Après un échec définitif d'un segment, FFmpeg est arrêté proprement et le contenu passe en échec : la liste des segments déjà envoyés, le segment en échec, `master.m3u8`, `enc.key` et `job.json` sont conservés. Le bouton « Reprendre » de l'onglet Contenus relance l'envoi des segments locaux restants s'ils suffisent, sinon il retire les anciens segments TikTok et repart de zéro avec la vidéo d'origine — possible seulement pour un MP4 du repli `source` ; pour une vidéo lue en flux sans source conservée, un message clair demande de renvoyer la vidéo.
4. **Lecture** (`server.js`, `public/player.html`, `public/sw.js`) : quand le lecteur connecté demande `master.m3u8`, le serveur récupère les URLs CDN signées et à jour depuis la bibliothèque TikTok (elles expirent au bout d'environ 24 h) et les insère dans la playlist. Un service worker intercepte ces URLs, extrait le `.ts` des pixels du PNG et le renvoie au lecteur hls.js. La clé AES est servie par le serveur local, protégée par un jeton. Le **player public** (`/player.html?job=<id>&t=<jeton>`) utilise la playlist publique `/api/public/player/<id>/master.m3u8?t=<jeton>` : les segments et la clé sont servis par tk-cdn (qui décode les PNG TikTok à la volée) uniquement pour ce média et avec son jeton, sans session et sans service worker.
5. **Contenus** (onglet « Contenus », `public/js/contents.js`, `server.js`) : liste les vidéos envoyées (nom, date, durée, taille, segments, lien de lecture), filtrées par propriétaire (chaque contenu porte `owner`), permet de les renommer, copier leur lien, voir leurs segments et les supprimer avec confirmation. Un contenu en échec propose aussi « Reprendre » (`POST /api/contents/:id/resume`). La liste vient des fichiers de suivi `outputs/*/job.json` (anciens contenus compris) et des archives TikTok dont les segments sont nommés `<uuid>-seg_xxxxx`. Supprimer un contenu efface ses images TikTok (`DELETE /api/contents/:id`), qu'il soit terminé ou en échec, son dossier `outputs/<id>` (segments locaux et vidéo d'origine compris) et son entrée de suivi ; les images isolées ne sont pas touchées.
6. **Sauvegarde et réimport** (`lib/archive.js`) : chaque contenu terminé propose un bouton « Archive » (`POST /api/contents/archive`) qui télécharge un ZIP contenant `master.m3u8`, `enc.key`, `job.json`, `segments.json` (liste des segments avec leurs liens TikTok), `LISEZMOI.txt` et `manifest.json`. La sélection multiple de l'onglet Contenus permet d'exporter plusieurs contenus dans une seule archive. C'est le seul moyen de récupérer une vidéo si le volume `/data` ou le serveur est perdu : sans `enc.key` et `master.m3u8`, les images TikTok sont indéchiffrables et illisibles. Le bouton « Importer une archive » (`POST /api/contents/import`) recrée `outputs/<id>/` sur un nouveau serveur et rattache le contenu à la bibliothèque TikTok actuelle en retrouvant chaque image par son nom (`<id>-seg_xxxxx`) et son `file_id` ; les liens signés `ibyteimg` de l'archive (valables environ 24 h) ne sont pas nécessaires, le serveur redemande des liens frais à la lecture. Les segments `.ts` ne sont pas dans l'archive. Garder une archive en sécurité : elle contient la clé AES.
7. **Sauvegarde Dropbox** (`lib/dropbox.js`, `lib/state.js`) : si Dropbox est configuré, chaque conversion réussie envoie automatiquement son archive ZIP sur Dropbox dans `/tk-cdn/<id>.zip` (dans le dossier de l'application pour un accès « App folder »). En plus des archives par contenu, l'application envoie une **sauvegarde d'état complète** `/tk-cdn/tkcdn-state.zip` contenant `manifest.json`, `users.json` (identifiants, hashs scrypt, rôles), `media.json` (dossiers, sous-dossiers, affectations, titres, descriptions, corbeille, références de couvertures, jetons publics des médias), `jobs/<id>.json` (données de job et état « déjà envoyé ») et `covers/<id>.bin` (octets des couvertures). Un planificateur côté serveur passe aussi toutes les 30 min (`DROPBOX_BACKUP_INTERVAL_MINUTES`, réglable) et peu après le démarrage : il parcourt les contenus prêts localement et envoie ceux dont l'archive manque sur Dropbox ou dont la version a changé (contenu renommé, repris ou réimporté), puis envoie l'état complet si son empreinte a changé. Une empreinte du contenu (`backupSignature`) est enregistrée dans `job.dropbox.signature` pour éviter les doublons et les renvois inutiles ; un contenu déjà à jour est ignoré. L'onglet Contenus affiche l'état de l'envoi (en cours, envoyée avec le chemin, à mettre à jour, échec avec message clair) et propose un bouton « Envoyer sur Dropbox » / « Renvoyer sur Dropbox » (`POST /api/contents/:id/dropbox`). Le bouton **Récupérer depuis Dropbox** (`POST /api/contents/dropbox/restore`, réservé à l'administrateur) liste les archives de `/tk-cdn`, restaure d'abord la sauvegarde d'état complète (comptes, dossiers, fiches, corbeille, couvertures, état « déjà envoyé »), puis télécharge et réimporte les archives de contenu absentes localement (recherche des images TikTok par nom et `file_id`). Les couvertures sont d'abord recherchées dans la bibliothèque TikTok actuelle ; si une image a disparu, elle est réenvoyée depuis `covers/<id>.bin` de la sauvegarde Dropbox avec un avertissement, sinon la fiche est marquée couverture indisponible sans bloquer le reste. Un utilisateur non-admin reçoit 403 et ne peut jamais importer l'archive d'un autre compte. Une archive dont les images TikTok ont disparu de la bibliothèque n'est pas créée : elle est signalée en erreur pour ce contenu. Le résultat affiche par exemple « 12 récupérées, 0 déjà présente, 0 erreur ». L'API Dropbox est appelée avec `fetch` et OAuth2 : le jeton d'accès court est renouvelé automatiquement avec le refresh token, et renouvelé une fois si Dropbox répond 401. Un échec Dropbox (jeton révoqué, réseau, permission) est enregistré dans `job.dropbox` mais ne met jamais le contenu en échec : il reste prêt et lisible. Sans les trois variables Dropbox, le planificateur ne fait rien et aucun message n'est affiché.
8. **Bibliothèque** (onglet « Bibliothèque », `public/js/library.js`, `lib/tiktok.js`) : liste les images de la bibliothèque TikTok (nom, date, aperçu) et permet de les supprimer avec confirmation. La suppression passe par `POST /api/v3/bm/material/delete/` avec la liste `ids` contenant les **`file_id`** des images (pas les `material_id`).
9. **Status** (onglet « Status », `public/js/status.js`, `GET /api/status`) : suivi en temps réel des conversions (en cours, récentes et archives TikTok).
10. **Médias et couvertures** (onglet « Médias », `public/js/media.js`, `lib/media.js`) : chaque utilisateur a ses propres dossiers et sous-dossiers (dossiers par défaut `Film` et `Série` créés à la première ouverture), avec renommage, déplacement, titres, descriptions et corbeille. Les couvertures ne sont plus stockées sur le disque local : elles sont envoyées dans la bibliothèque Images TikTok du compte annonceur sous le nom `<id>-cover-<aléa>` (PNG 640 px max, préparé en mémoire). `GET /api/media/:id/cover` redemande une URL CDN fraîche depuis la bibliothèque puis sert les octets ; si TikTok échoue, la réponse est une erreur claire (502) et la fiche reste disponible. Un upload ou changement de couverture échoué laisse l'ancienne couverture intacte. Le bouton « Depuis TikTok » extrait une image fixe du premier segment vidéo (déchiffrement AES puis décodage H.264) et l'enregistre comme couverture sur TikTok. L'ancien fichier `outputs/<id>/cover.jpg` est migré une seule fois vers TikTok puis supprimé. Le serveur calcule un pourcentage réel : durée traitée par FFmpeg (`-progress`) pour la conversion, puis segments envoyés à TikTok (les deux avancent en parallèle). L'onglet indique l'étape, la vitesse, les segments, le temps écoulé, le temps restant et les erreurs. La page interroge `/api/status` toutes les secondes (sondage court, sans connexion persistante, donc fiable derrière le proxy Railway) et chaque conversion a sa propre carte. Pendant une relance automatique, l'étape affichée est « Nouvelle tentative (erreur TikTok 10009) » avec le numéro d'essai et le délai. Les jobs terminés sont relus depuis `outputs/*/job.json` après un redémarrage ; un job interrompu par un redémarrage est marqué en échec et peut être repris s'il reste des segments locaux ou la vidéo source (repli MP4).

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
- Dans **Contenus**, chaque carte prête affiche l'état Dropbox (en cours, envoyée avec le chemin, à mettre à jour, ou échec avec le message) et un bouton **Envoyer sur Dropbox** / **Renvoyer sur Dropbox**. Un envoi écrase l'archive précédente du même contenu.
- Le bouton **Récupérer depuis Dropbox** (admin uniquement) restaure l'état complet (`users.json`, `media.json`, jobs, couvertures) puis les archives de `/tk-cdn` absentes localement, avec la même logique que **Importer une archive**. Le résultat s'affiche dans **Contenus** (contenus, comptes, dossiers, médias, couvertures et avertissements) ; une archive dont les images TikTok ont disparu n'est pas créée et son erreur est indiquée pour ce contenu. Un contenu récupéré est marqué comme déjà envoyé sur Dropbox pour éviter un renvoi immédiat. Un compte non-admin reçoit 403 sur la restauration complète et sur la sauvegarde manuelle `POST /api/dropbox/backup`.
- Sans les trois variables, la mention « Dropbox non configuré » apparaît dans **Contenus**, les boutons Dropbox sont désactivés, le planificateur ne fait rien et aucun message n'est affiché dans la console ; conversion, lecture et archives locales restent inchangées.
- En cas d'échec (jeton révoqué, réseau coupé, permission manquante), le message explique la cause et le contenu reste prêt à lire. Le planificateur réessaie à la passe suivante.

## Fichiers produits

Tous les fichiers écrits sont dans `DATA_DIR` (racine du projet par défaut, `/data` dans l'image Docker) :

- `<DATA_DIR>/outputs/<jobId>/master.m3u8` : playlist avec les noms de segments (réécrite à la volée)
- `<DATA_DIR>/outputs/<jobId>/job.json` : métadonnées du traitement, dont le nom d'origine, la durée, la taille, le propriétaire (`owner`) et la correspondance segment → `webUri` / `file_id` (survit au redémarrage)
- `<DATA_DIR>/users.json` : comptes utilisateurs (identifiant, mot de passe haché scrypt, rôle `admin`/`user`, date de création), créé au démarrage (droits 600, ignoré par Git)
- `<DATA_DIR>/data/media.json` : rangement des médias par utilisateur (dossiers, affectations, titres, descriptions, corbeille, références des couvertures TikTok, jeton public stable par média), écrit avec droits 600
- `<DATA_DIR>/data/dropbox-backup.json` : empreinte et résumé du dernier envoi de la sauvegarde d'état Dropbox (droits 600)
- Les couvertures ne sont pas stockées sur disque : elles vivent dans la bibliothèque Images TikTok (`<id>-cover-<aléa>`) et dans `covers/<id>.bin` du ZIP d'état Dropbox
- `<DATA_DIR>/outputs/<jobId>/enc.key` : clé AES de la vidéo
- `<DATA_DIR>/outputs/<jobId>/seg_*.ts` : segments chiffrés en transit (un ou deux au maximum pendant la conversion), supprimés dès que TikTok confirme l'envoi et conservés seulement en cas d'échec pour la reprise
- `<DATA_DIR>/outputs/<jobId>/source` : vidéo d'origine, uniquement dans le repli d'un MP4 à index final (stockée le temps de la conversion, supprimée après réussite, gardée en cas d'échec)
- `<DATA_DIR>/tmp/` : dossier temporaire (les vidéos sont lues en flux, il ne sert plus à stocker la source ; archives d'import et nettoyage des vieux fichiers)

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

Limite du plan gratuit : le disque est petit (1 Go de disque temporaire et 0,5 Go de volume). Le pipeline en flux permet de convertir de grosses vidéos sans stocker la source ni tous les segments : préférer un MP4 « Fast Start » (index au début) pour éviter le stockage temporaire du repli. Le service peut s'endormir ou s'arrêter selon le quota. Les cookies TikTok restent à renouveler à la main dans les variables si la session expire.

Sur Railway, vérifier avec les vraies clés TikTok et Dropbox : l'upload d'une couverture dans la bibliothèque Images et sa lecture via une URL fraîche, une restauration complète sur un service vierge (volume `/data` vide) avec `Récupérer depuis Dropbox`, et la présence de `/tk-cdn/tkcdn-state.zip` dans le dossier Dropbox configuré. Vérifier aussi le **lien public** : copier le lien d'un média prêt dans **Médias** (fiche ou menu d'actions), l'ouvrir dans une fenêtre de navigation privée sans compte (la vidéo doit se lire), puis vérifier qu'un autre média, `/api/contents` ou `/api/media` restent refusés sans session. Les tests automatisés couvrent ce cycle avec TikTok et Dropbox simulés localement, pas avec les vrais comptes.

## Limites

- Dépend de l'API interne TikTok Business et d'un cookie de session : une déconnexion ou une mise à jour de TikTok casse l'envoi et la lecture.
- Une archive restaurée ne redevient lisible que si les images des segments sont dans la bibliothèque TikTok du compte utilisé par le nouveau serveur. Si le compte TikTok change aussi, il faut renvoyer les segments : l'import refuse alors avec un message clair.
- Si le cookie expire, les playlists des nouvelles et anciennes vidéos ne peuvent plus s'afficher.
- Une couverture dont l'image TikTok a disparu et qui n'a jamais été incluse dans une sauvegarde Dropbox (ou dont les octets sont absents de `tkcdn-state.zip`) ne peut pas être recréée : elle est signalée indisponible, le reste du média reste lisible.
- Navigateur requis : service worker et `DecompressionStream` (Chrome, Edge, Firefox récent, Safari récent).
