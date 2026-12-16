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
# éditer .env : TIKTOK_ORG_ID et TIKTOK_COOKIE
npm start
```

Ouvrir http://localhost:3000, choisir une vidéo, lancer la conversion, puis regarder le lecteur.

Toute la configuration passe par des variables d'environnement (voir `.env.example`). Le fichier `.env` reste local et n'est jamais commité.

Le cookie se copie depuis une session connectée sur business.tiktok.com (outils de développement → onglet Réseau → en-tête `Cookie`). Le jeton CSRF est extrait du cookie `csrftoken` s'il n'est pas renseigné. L'`org_id` est l'identifiant du Business Center (pas celui du compte annonceur).

## Fonctionnement

1. **Conversion** (`lib/pipeline.js`, `lib/ffmpeg.js`) : FFmpeg encode la vidéo en H.264 + AAC, la découpe en segments `.ts` et chiffre chaque segment en AES-128. Une clé aléatoire est créée par vidéo.
2. **Camouflage** (`lib/png.js`) : chaque segment `.ts` est écrit dans les pixels d'un PNG RVBA 8 bits (largeur 1024). En-tête : magie `TKCDNP01` + longueur sur 4 octets, puis le segment, puis du bourrage aléatoire. TikTok réencode l'image mais conserve les pixels exacts et supprime les blocs texte : cacher dans les pixels résiste à ce traitement.
3. **Envoi** (`lib/tiktok.js`, `lib/pipeline.js`) : chaque PNG est envoyé à l'API TikTok Business, puis ajouté à la bibliothèque de matériaux. Le serveur garde le `webUri` de chaque segment et enregistre la liste des segments déjà envoyés. Une petite pause sépare les images (150 ms, 350 ms dès 20 segments, 600 ms dès 60 segments). Les erreurs temporaires (code TikTok 10009, HTTP 5xx/429, timeout, erreur réseau) sont relancées automatiquement avec des pauses croissantes de 2 s, 5 s, 15 s puis 30 s (5 essais au total). Pendant l'attente, Status affiche « Nouvelle tentative (erreur TikTok 10009) ». Après un dernier échec, le contenu passe en échec sans supprimer les images déjà envoyées : les segments chiffrés et la vidéo d'origine restent dans `outputs/<id>/`. Le bouton « Reprendre » de l'onglet Contenus relance l'envoi au premier segment absent de TikTok, sans refaire la conversion ni renvoyer les segments déjà en place ; si les segments locaux ont disparu, il retire les anciens segments TikTok et repart de zéro avec la vidéo d'origine.
4. **Lecture** (`server.js`, `public/player.html`, `public/sw.js`) : quand le lecteur demande `master.m3u8`, le serveur récupère les URLs CDN signées et à jour depuis la bibliothèque TikTok (elles expirent au bout d'environ 24 h) et les insère dans la playlist. Un service worker intercepte ces URLs, extrait le `.ts` des pixels du PNG et le renvoie au lecteur hls.js. La clé AES est servie par le serveur local, protégée par un jeton.
5. **Contenus** (onglet « Contenus », `public/js/contents.js`, `server.js`) : liste les vidéos envoyées (nom, date, durée, taille, segments, lien de lecture), permet de les renommer, copier leur lien, voir leurs segments et les supprimer avec confirmation. Un contenu en échec propose aussi « Reprendre » (`POST /api/contents/:id/resume`). La liste vient des fichiers de suivi `outputs/*/job.json` (anciens contenus compris) et des archives TikTok dont les segments sont nommés `<uuid>-seg_xxxxx`. Supprimer un contenu efface ses images TikTok (`DELETE /api/contents/:id`), qu'il soit terminé ou en échec, son dossier `outputs/<id>` (segments locaux et vidéo d'origine compris) et son entrée de suivi ; les images isolées ne sont pas touchées.
6. **Bibliothèque** (onglet « Bibliothèque », `public/js/library.js`, `lib/tiktok.js`) : liste les images de la bibliothèque TikTok (nom, date, aperçu) et permet de les supprimer avec confirmation. La suppression passe par `POST /api/v3/bm/material/delete/` avec la liste `ids` contenant les **`file_id`** des images (pas les `material_id`).
7. **Status** (onglet « Status », `public/js/status.js`, `GET /api/status`) : suivi en temps réel des conversions (en cours, récentes et archives TikTok). Le serveur calcule un pourcentage réel : durée traitée par FFmpeg (`-progress`) pour la conversion, puis segments envoyés à TikTok. L'onglet indique l'étape, la vitesse, les segments, le temps écoulé, le temps restant et les erreurs. La page interroge `/api/status` toutes les secondes (sondage court, sans connexion persistante, donc fiable derrière le proxy Railway) et chaque conversion a sa propre carte. Pendant une relance automatique, l'étape affichée est « Nouvelle tentative (erreur TikTok 10009) » avec le numéro d'essai et le délai. Les jobs terminés sont relus depuis `outputs/*/job.json` après un redémarrage ; un job interrompu par un redémarrage est marqué en échec et peut être repris s'il reste des segments locaux.

## Fichiers produits

Tous les fichiers écrits sont dans `DATA_DIR` (racine du projet par défaut, `/data` dans l'image Docker) :

- `<DATA_DIR>/outputs/<jobId>/master.m3u8` : playlist avec les noms de segments (réécrite à la volée)
- `<DATA_DIR>/outputs/<jobId>/job.json` : métadonnées du traitement, dont le nom d'origine, la durée, la taille et la correspondance segment → `webUri` / `file_id` (survit au redémarrage)
- `<DATA_DIR>/outputs/<jobId>/enc.key` : clé AES de la vidéo
- `<DATA_DIR>/outputs/<jobId>/seg_*.ts` : segments chiffrés, gardés en cas d'échec pour permettre la reprise (supprimés une fois la vidéo terminée)
- `<DATA_DIR>/outputs/<jobId>/source` : vidéo d'origine, gardée en cas d'échec pour pouvoir repartir de zéro (supprimée une fois la vidéo terminée)
- `<DATA_DIR>/tmp/` : fichiers reçus par le serveur avant d'être déplacés dans `outputs/<jobId>/source`

## Déploiement sur Railway

Le dépôt contient un `Dockerfile` (Node 24 + FFmpeg), un `railway.json` et un `.env.example`.

1. Sur GitHub, se connecter avec le compte qui possède `tk-cdn`, puis ouvrir le dépôt.
2. Dans Railway : **New Project** → **Deploy from GitHub repo** → choisir ce dépôt. Railway lit `railway.json` et construit l'image Docker.
3. Ajouter un volume : ouvrir le service → **Variables** / **Settings** → **Volumes** → **New Volume**, point de montage `/data`. (Plan gratuit : un seul volume, taille limitée ; c'est suffisant pour des tests.)
4. Ajouter les variables du service (onglet **Variables**) : `TIKTOK_ORG_ID`, `TIKTOK_COOKIE`, et si besoin `TIKTOK_CSRF_TOKEN`. Ne pas remplir `PORT`, Railway le fournit. `DATA_DIR=/data` est déjà défini par le `Dockerfile`, on peut aussi le mettre explicitement.
5. Redéployer, puis ouvrir **Settings** → **Networking** → **Generate Domain** pour obtenir l'URL HTTPS publique.
6. Ouvrir cette URL : l'application fonctionne comme en local (conversion, Contenus, lecture, suppression).

**Le volume est obligatoire** : sans lui, chaque redémarrage ou redéploiement efface `outputs/<id>` (clé `enc.key`, `master.m3u8`, `job.json`). Les vidéos existantes ne seront plus listées ni lisibles, même si les segments sont toujours sur TikTok. Avec le volume monté sur `/data`, `DATA_DIR=/data` garde ces fichiers entre les redémarrages.

Limite du plan gratuit : le disque est petit (pour des tests avec de petites vidéos) et le service peut s'endormir ou s'arrêter selon le quota. Les cookies TikTok restent à renouveler à la main dans les variables si la session expire.

## Limites

- Dépend de l'API interne TikTok Business et d'un cookie de session : une déconnexion ou une mise à jour de TikTok casse l'envoi et la lecture.
- Si le cookie expire, les playlists des nouvelles et anciennes vidéos ne peuvent plus s'afficher.
- Navigateur requis : service worker et `DecompressionStream` (Chrome, Edge, Firefox récent, Safari récent).
