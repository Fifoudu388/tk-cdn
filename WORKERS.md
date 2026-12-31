# Guide complet : mettre en place un worker FFmpeg pour tk-cdn

Ce guide décrit exactement comment ajouter, configurer, sécuriser et dépanner un worker FFmpeg avec tk-cdn. Il suit le code du dépôt (branche `main`, dernier commit d'audit `37279ed`). Toutes les variables, messages et comportements cités viennent du code.

> **À retenir** : le Dashboard tk-cdn reste le chef d'orchestre. Un worker est un processus séparé qui demande des jobs en HTTPS, télécharge la vidéo source, exécute FFmpeg, envoie les segments sur leur stockage (Hugging Face en priorité si `HF_TOKEN` est configuré sur le Dashboard, sinon bundles BMP ad-site ou images Creative) et renvoie sa progression et sa playlist. Il n'a besoin ni de tes identifiants TikTok, ni de Dropbox, ni d'un domaine public, ni d'un volume.
>
> **Stockage Hugging Face** : le worker doit être à jour (nouvelle version du paquet worker, `tk update` ou mise à jour depuis le Dashboard) pour envoyer un fichier `.bin` chiffré par segment sur le dépôt privé. La configuration `HF_TOKEN`/`HF_REPO` lui est transmise par le Dashboard avec chaque job : inutile d'ajouter `HF_TOKEN` dans le `.env` du worker (c'est possible en secours). Le jeton n'est jamais journalisé. Le worker peut stocker temporairement la source sur son propre disque (ou la lire en flux), mais tk-cdn/Wispbyte ne stocke jamais la vidéo source entière en mode HF.

## Sommaire

1. [Le fonctionnement en un schéma](#1-le-fonctionnement-en-un-schéma)
2. [Les deux modes de fonctionnement](#2-les-deux-modes-de-fonctionnement)
3. [Toutes les variables d'environnement](#3-toutes-les-variables-denvironnement)
4. [Créer un worker dans l'interface](#4-créer-un-worker-dans-linterface)
5. [Déployer un worker sur Railway](#5-déployer-un-worker-sur-railway)
6. [Déployer un worker sur une machine locale](#6-déployer-un-worker-sur-une-machine-locale)
7. [FFmpeg : comment le worker le trouve](#7-ffmpeg--comment-le-worker-le-trouve)
8. [Sécurité](#8-sécurité)
9. [Vérifier que tout fonctionne](#9-vérifier-que-tout-fonctionne)
10. [Que se passe-t-il si un élément s'arrête ?](#10-que-se-passe-t-il-si-un-élément-sarrête-)
11. [Espace disque et fichiers](#11-espace-disque-et-fichiers)
12. [Dépannage complet](#12-dépannage-complet)
13. [Checklist finale](#13-checklist-finale)
14. [Exemples complets prêts à copier](#14-exemples-complets-prêts-à-copier)

---

## 1. Le fonctionnement en un schéma

```text
   Navigateur (admin ou utilisateur)
              │  upload vidéo
              ▼
   ┌────────────────────────────────────────────────────────────┐
   │ Dashboard tk-cdn  (node server.js)                         │
   │  • comptes, sessions, médias et dossiers                   │
   │  • file de jobs et baux (workers)                          │
   │  • clé AES enc.key, master.m3u8, job.json                  │
   │  • aucune vidéo source stockée en mode distribué           │
   │  • sauvegarde Dropbox et restauration                      │
   └───────────────▲───────────────────────────┬────────────────┘
                   │ HTTPS                     │ HTTPS
                   │ Bearer jeton worker        │ sortie des jobs,
                   │ progression, segments,     │ téléchargement source
                   │ playlist                   │
   ┌───────────────┴───────────────────────────▼────────────────┐
   │ Worker FFmpeg  (node worker.js)                             │
   │  • télécharge le lien d'origine ou un flux relayé           │
   │  • lance FFmpeg : H.264 + AAC, HLS, chiffrement AES-128     │
   │  • envoie chaque bundle BMP sur TikTok ad-site                     │
   │  • supprime son dossier de travail à la fin                 │
   └───────────────────────────┬─────────────────────────────────┘
                               │ envoi des bundles BMP
                               ▼
                     Bibliothèque TikTok Business
```

### Qui fait quoi

| Tâche | Dashboard (`server.js`) | Worker externe (`worker.js`) |
|---|---|---|
| Connecter l'utilisateur, gérer les comptes | Oui | Non |
| Gérer les médias, dossiers et partages | Oui | Non |
| Conserver la clé AES (`enc.key`) | Oui (elle reste sur le Dashboard) | Non (il la reçoit pour le job en cours, dans son dossier temporaire) |
| Recevoir l'upload en mode distribué (sans stocker la source) | Oui : relais en flux navigateur → worker, aucun fichier source complet | Non (le worker reçoit le flux) |
| Décider du mode direct ou de la file d'attente | Oui (`WORKER_DISTRIBUTED`, `WORKER_LOCAL`) | Non |
| Réclamer un job et poser un bail | Oui (serveur) | Demande le job |
| Télécharger la source | Ne stocke rien : pour un lien, transmet l'URL d'origine ; pour un fichier, relaie le flux en direct | Oui : lien d'origine directement, ou flux `/api/workers/jobs/<id>/source` (relais) |
| Exécuter FFmpeg et chiffrer en AES-128 | Seulement pour le worker local intégré ou le mode direct | Oui |
| Envoyer les bundles BMP et les segments sur TikTok ad-site | Seulement en mode direct ou worker local | Oui |
| Recevoir la progression et la playlist | Oui, avec validation stricte | Envoie |
| Afficher le player en attente et la page de suivi publique | Oui : `/player.html` et `/status.html` interrogent `/api/public/status/<id>` | Non |
| Créer le lien public stable dès la création du job (média en attente ou prêt) | Oui (le jeton est créé côté Dashboard) | Non (le worker ne reçoit jamais le jeton public) |
| Envoyer l'archive sur Dropbox | Oui, toujours | Non |
| Supprimer les fichiers temporaires du job | Oui après réussite | Oui à la fin du job |

### Lien public et suivi pendant le traitement

Le lien public stable d'un média (`/player.html?job=<id>&t=<jeton>`) et le lien de suivi (`/status.html?job=<id>&t=<jeton>`) sont créés par le Dashboard dès la création du job, puis renvoyés par `POST /upload`, `POST /upload-url` et `GET /api/jobs/:id`. Ils fonctionnent aussi quand le job est en file ou en cours sur un worker : le player affiche l'attente (étape, pourcentage, temps estimé) en interrogeant `GET /api/public/status/<id>?t=<jeton>` toutes les 1,5 s, puis bascule sur le lecteur dès que le média est prêt. La page `/status.html` sans paramètre liste tous les médias (état, étape, pourcentage, temps estimé, liens player et suivi) via `GET /api/public/status`, sans session ; `/status.html?job=<id>&t=<jeton>` garde le suivi d'un seul média. Le worker n'a rien à faire pour cela et ne reçoit jamais le jeton public ; aucune mise à jour du paquet worker n'est nécessaire pour cette fonctionnalité.

### File d'envoi multi-fichiers du Dashboard

Le Dashboard permet de sélectionner plusieurs vidéos dans **Convertir** et de les envoyer l'une après l'autre automatiquement. Chaque fichier est d'abord un job en attente (`sourceMode: "pending-upload"`, `sourceReady: false`) qui n'occupe qu'un petit `job.json`, `enc.key` et le jeton public : aucune vidéo n'est stockée sur Wispbyte (1 Go de disque). Le navigateur envoie ensuite chaque fichier en flux relayé au worker, comme un envoi normal ; `POST /upload?id=<jobId>` reprend le même job et le même lien public. Un job en attente d'envoi n'est jamais réclamé par un worker tant que la vidéo n'est pas arrivée. Sa position (`queuePosition`, `queueTotal`) est visible dans Status et Contenus ; le worker n'a rien à changer et aucune mise à jour du paquet worker n'est nécessaire. Il faut garder l'onglet du Dashboard ouvert pendant l'envoi ; sans heartbeat pendant 5 minutes, le serveur passe le job en attente en échec pour libérer la file.

### Ce que le worker reçoit du Dashboard

Quand un worker réclame un job (`POST /api/workers/claim`), le serveur lui transmet, sur la connexion HTTPS authentifiée par le jeton :

- l'identifiant du job (`id`) et son nom ;
- un `leaseId` unique (le bail qui réserve le job) ;
- `sourceUrl` : `/api/workers/jobs/<id>/source` (relais en flux pour un fichier envoyé ; en mode lien, le worker utilise `sourceRemote`) ;
- `sourceRemote` (lien distribué uniquement) : `{ url, referer, origin, kind, size }`. Le worker télécharge directement cette URL d'origine avec les mêmes en-têtes Referer/Origin sur toutes ses requêtes HTTP : flux, plages `Range` parallèles et reprises après coupure, redirections, playlists M3U8 (maître, variante, init) et chaque segment. Les valeurs sont normalisées avant envoi (Origin réduit à `schéma://hôte[:port]`, schéma `https://` ajouté si absent, préfixe copié et guillemets retirés). Il vérifie la taille (`Content-Length`) ; le serveur ne relaie pas le contenu ;
- `sourceMode` (envoi de fichier distribué) : `"relay"` (le worker récupère le flux du navigateur via `sourceUrl`) ;
- `keyHex` : la clé AES du contenu, en hexadécimal (32 caractères) ;
- `keyUri` : `/key/<id>?k=<jeton>` (référence de clé écrite dans la playlist) ;
- la durée de segment (`segDuration`) et la taille connue (`size`) ;
- le propriétaire du contenu (`owner`) ;
- la configuration TikTok du serveur (`tiktok.orgId`, `tiktok.cookie`, `tiktok.csrfToken`) si le serveur est configuré et si le worker n'a pas sa propre configuration TikTok.

Réponses d'authentification et de claim contiennent aussi `leaseSeconds`, `heartbeatMs`, `concurrency` et la configuration TikTok. Le worker ne reçoit jamais les comptes, les mots de passe, les autres médias, les jetons de partage, ni les identifiants Dropbox.

### Ce dont le worker n'a pas besoin

- **Aucun identifiant TikTok** : le Dashboard envoie sa configuration TikTok dans la réponse d'authentification et de claim. Un worker peut quand même définir ses propres `TIKTOK_ORG_ID` et `TIKTOK_COOKIE` ; dans ce cas, ils sont prioritaires sur ceux du serveur.
- **Aucun identifiant Dropbox** : Dropbox est toujours géré par le Dashboard, après la finalisation du job.
- **Aucun port ouvert, aucun domaine public** : le worker ne lance aucun serveur HTTP. Il ne fait que des requêtes sortantes vers le Dashboard.
- **Aucun volume obligatoire** : son dossier de travail est temporaire et il le nettoie à la fin de chaque job. Un volume n'est utile que si l'espace disque temporaire du worker est trop petit.
- **Aucun accès aux fichiers du Dashboard** : tout passe par l'API HTTPS du Dashboard.

### Ce que le worker doit pouvoir joindre

Le worker fait uniquement des requêtes **sortantes** en HTTPS vers :

- l'adresse publique du Dashboard (`WORKER_SERVER_URL`) : `POST /api/workers/heartbeat`, `POST /api/workers/claim`, `GET /api/workers/jobs/:id/source`, `POST /api/workers/jobs/:id/progress`, `POST /api/workers/jobs/:id/segment`, `POST /api/workers/jobs/:id/fail`, `POST /api/workers/jobs/:id/complete`, et pour la mise à jour `GET /api/workers/package` et `GET /api/workers/package/download` ;
- les **domaines des liens sources distants** en HTTPS/HTTP quand un job vient d'un lien : le worker télécharge directement depuis l'URL d'origine, pas via le Dashboard ;
- les domaines TikTok Business nécessaires à l'envoi des images (`uploadPng`).

Le Dashboard doit être joignable publiquement en HTTPS pour les workers (claim, progression, relais en flux d'un fichier envoyé). Pour un lien, le worker a aussi besoin d'accéder au site d'origine.

---

## 2. Les deux modes de fonctionnement

Le Dashboard choisit pour chaque **nouvel upload** entre deux chemins, avec `isDistributedMode()` dans `lib/workers.js` :

- **mode direct** : `startJobFromStream` lit la vidéo en flux et lance FFmpeg directement dans le processus du serveur. La source n'est pas stockée, sauf pour un MP4 dont l'index (`moov`) est à la fin ;
- **mode file distribuée** : la vidéo source n'est **jamais stockée en entier sur le disque du serveur** (ni gardée en mémoire). Pour un **lien**, le serveur vérifie seulement l'URL (en-têtes, type, taille annoncée, playlist HLS) puis crée le job `queued` dans `outputs/<id>/job.json` avec `sourceMode: "remote"` et l'URL source ; le worker télécharge directement depuis l'origine et vérifie la taille (`Content-Length`). Pour un **fichier envoyé**, le serveur crée le job `queued` (`sourceMode: "relay"`) puis relaie le flux du navigateur au worker en parallèle (`GET /api/workers/jobs/<id>/source`) avec backpressure, sans fichier `source` sur le disque. Si aucun worker n'est joignable, l'envoi de fichier est refusé tout de suite (HTTP 503, message clair) ; si un worker est en ligne mais ne récupère pas le flux dans `UPLOAD_RELAY_WAIT_MS` (90 s par défaut), l'envoi échoue proprement avec un message clair. En mode distribué, l'étape Status est « En attente d'un worker » dès la mise en file pour un lien ; l'étape « Téléchargement du lien » avec progression ne concerne plus que le mode direct.

### Mode 1 — Serveur tout-en-un (par défaut)

Configuration par défaut, sans rien ajouter :

```env
WORKER_DISTRIBUTED=auto
WORKER_LOCAL=1
```

- Tant qu'aucun worker externe ne se connecte, le Dashboard convertit en direct, comme avant. Aucun changement pour un serveur seul.
- Dès qu'un worker externe envoie un heartbeat et reste vu comme récent, les **nouveaux** uploads passent en file distribuée. Le worker local intégré (« Serveur principal ») peut aussi réclamer ces jobs s'il est activé.
- Un job déjà lancé en direct continue en direct.

C'est le mode recommandé si tu veux garder une solution de secours locale sur le serveur.

### Mode 2 — Dashboard seul avec workers externes

Pour que **tous les nouveaux jobs** soient réservés aux workers externes, mets sur le **Dashboard** :

```env
WORKER_DISTRIBUTED=on
WORKER_LOCAL=0
```

Puis redéploie/redémarre le Dashboard pour que les variables soient prises en compte.

- `WORKER_DISTRIBUTED=on` force la file distribuée pour tous les nouveaux uploads, même si aucun worker externe n'est connecté à cet instant.
- `WORKER_LOCAL=0` désactive le worker local intégré : le serveur principal ne convertit plus lui-même les jobs de la file. Les jobs attendent donc un worker externe.
- Conséquence importante : si tous les workers externes sont arrêtés, les **liens** restent en file avec « En attente d'un worker » (l'URL source est conservée dans le job) ; les **envois de fichier** sont refusés proprement avec un message clair (aucun worker pour recevoir le flux, aucun fichier n'est stocké sur le Dashboard). Un envoi de fichier interrompu ou livré à un worker qui échoue ne peut pas être repris : il faut renvoyer la vidéo.
- Si tu veux que le serveur principal serve de secours en attendant, laisse `WORKER_LOCAL=1` (et par exemple `WORKER_CONCURRENCY=1`). Dans ce cas, le worker local peut prendre un job si aucun worker externe n'est disponible.

> **Piège à connaître** : avec `WORKER_DISTRIBUTED=auto` et `WORKER_LOCAL=0`, le code considère aussi qu'on est en mode distribué en permanence (`if (!localEnabled) return true`). Les nouveaux uploads vont donc en file même sans worker externe. Pour ce cas, écrire explicitement `WORKER_DISTRIBUTED=on` et `WORKER_LOCAL=0` est plus clair.

### Tableau exact des modes

| `WORKER_DISTRIBUTED` | `WORKER_LOCAL` | Comportement des nouveaux uploads | Worker local |
|---|---|---|---|
| `auto` (défaut) | `1` (défaut) | Direct tant qu'aucun worker externe n'est vu récemment ; file distribuée dès qu'un worker externe est connecté | Activé, réclame les jobs de la file |
| `on` | `1` | Toujours en file, même sans worker externe | Activé, réclame les jobs |
| `on` | `0` | Toujours en file ; seuls les workers externes réclament | Désactivé (affiché « Désactivé ») |
| `off` | `1` ou `0` | Toujours en direct, la file n'est pas utilisée | Sans effet sur les nouveaux uploads |
| `auto` | `0` | Toujours en file (car le worker local est désactivé) ; workers externes uniquement | Désactivé |
| Valeur inconnue | — | Retombe sur `auto` | — |

- `WORKER_DISTRIBUTED=off` : les workers externes peuvent toujours s'authentifier et envoyer des heartbeats (ils apparaissent dans l'interface), mais aucun nouveau job n'est mis en file ; ils n'ont donc rien à convertir.
- Un worker externe n'est « vu récemment » que pendant une fenêtre de `min(bail, max(3 s, 2 × heartbeat + 5 s))`, où `heartbeat = min(60 s, max(200 ms, bail / 3))`. Avec le bail par défaut de 180 s et un heartbeat de 60 s, cela fait **125 s** : un worker qui contacte le Dashboard toutes les 60 s reste vu « En ligne » même s'il rate un contact ; un worker arrêté passe « Hors ligne » au plus tard à l'expiration de son bail (180 s).

---

## 3. Toutes les variables d'environnement

### 3.1 Variables du Dashboard (serveur)

| Variable | Rôle | Défaut | Obligatoire | Exemple / remarques |
|---|---|---|---|---|
| `ADMIN_USER` | Identifiant du compte administrateur | — | **Oui** | `admin` — sans `ADMIN_USER` et `ADMIN_PASSWORD`, le serveur refuse de démarrer |
| `ADMIN_PASSWORD` | Mot de passe administrateur | — | **Oui** | Mot de passe solide ; jamais sur un worker |
| `SESSION_SECRET` | Signe le cookie de session | Vide → dérivé du mot de passe admin | Recommandé | `openssl rand -hex 32` |
| `TIKTOK_ORG_ID` | Identifiant de l'organisation TikTok Business | — | **Oui** pour convertir | Le Dashboard envoie cette valeur aux workers. Le Dashboard doit aussi être configuré pour accepter les uploads (`requireTiktok`) ; une configuration TikTok propre au worker ne contourne pas ce contrôle |
| `TIKTOK_COOKIE` | Cookie de session TikTok Business | — | **Oui** pour convertir | Secret ; envoyé aux workers via HTTPS |
| `TIKTOK_CSRF_TOKEN` | Jeton CSRF TikTok | Vide → extrait du cookie `csrftoken` | Non | Utile si TikTok le demande séparément |
| `TIKTOK_ADSITE_UPLOAD_URL` | Endpoint d'envoi ad-site réel (Ads Manager) | Vide (mode legacy, un PNG par segment ; avec la variable : bundles BMP Vodix) | Non | Ex. `https://ads.tiktok.com/mi/api/v2/i18n/material/image/upload/?aadvid=7721009989862866996&is_compressed=0`. Le bundle est un BMP 24 bits valide envoyé en multipart `Filedata` (`<nom>.bmp`, `image/bmp`), sans `/create`. Le contenu TS est concaténé à partir de l'offset 54 dans la zone pixels, le reste est bourré à zéro. Après l'envoi, le worker (comme le pipeline local) relit immédiatement l'URL signée en entier pour l'inscrire dans le cache CDN TikTok (`bmp2bmp`) et vérifie les octets ; si TikTok a déjà reconverti le BMP en JPEG (`bmp2jpeg`), il refait un envoi neuf puis échoue clairement si nécessaire. Les anciens bundles déjà convertis ne sont pas réparables. Transmis aux workers via le claim : rien à mettre sur le worker. Voir aussi `TIKTOK_ADSITE_COOKIE` (cookies ads.tiktok.com, le `csrftoken` y est lu si besoin), `TIKTOK_ADSITE_CSRF_TOKEN` (facultatif), `TIKTOK_ADSITE_ORIGIN` (défaut `https://ads.tiktok.com`), `TIKTOK_ADSITE_REFERER`, `TIKTOK_ADSITE_ADVERTISER_ID`, `TIKTOK_ADSITE_ACCESS_TOKEN` (facultatif), `TIKTOK_ADSITE_CDN_HOSTS` (défaut `p16/p19-ad-site-sign-sg.tiktokcdn.com` + `tiktokcdn.com`), `TIKTOK_ADSITE_BUNDLE_MB` (30), `TIKTOK_ADSITE_BUNDLE_SEGMENTS` (8). Nettoyage Creative Library (Dashboard seulement) : `TIKTOK_ADSITE_LIST_URL`/`TIKTOK_ADSITE_DELETE_URL` (surcharges facultatives), `TIKTOK_ADSITE_LIST_PAGE_SIZE` (20), `TIKTOK_ADSITE_LIST_DELAY_MS` (800), `TIKTOK_ADSITE_DELETE_DELAY_MS` (800), `TIKTOK_ADSITE_DELETE_BATCH_SIZE` (10), `TIKTOK_ADSITE_LIST_MAX_PAGES` (500), `TIKTOK_ADSITE_RETRY_DELAYS_MS` (`5000,15000,30000`) |
| `PORT` | Port d'écoute HTTP du Dashboard | `3000` | Non | Railway le fournit ; ne pas le mettre sur un worker |
| `HOST` | Adresse d'écoute du Dashboard | `0.0.0.0` | Non | Laisser par défaut en conteneur |
| `DATA_DIR` | Dossier de toutes les données du Dashboard | Racine du projet (`/data` dans l'image Docker) | Non (fortement conseillé sur Railway) | `/data` avec volume monté |
| `FFMPEG_PATH` | Chemin du binaire FFmpeg | Vide → binaire `ffmpeg-static` | Non | Dans l'image Docker : `/usr/bin/ffmpeg` (déjà défini dans le `Dockerfile`) |
| `DROPBOX_APP_KEY` | Clé d'application Dropbox | — | Non | Laisser sur le Dashboard uniquement |
| `DROPBOX_APP_SECRET` | Secret d'application Dropbox | — | Non | Ne jamais mettre sur un worker |
| `DROPBOX_REFRESH_TOKEN` | Jeton Dropbox | — | Non | Ne jamais mettre sur un worker |
| `DROPBOX_BACKUP_INTERVAL_MINUTES` | Intervalle du planificateur Dropbox | `30` | Non | En minutes ; valeur invalide → 30 |
| `PUBLIC_PLAY_TTL_SECONDS` | Durée des jetons de lecture éphémères | `14400` (4 h) | Non | Borné entre 1 et 86400 |
| `WORKER_DISTRIBUTED` | Mode de la file : `auto`, `on`, `off` | `auto` | Non | Voir le tableau des modes |
| `WORKER_LOCAL` | Active le worker local intégré | `1` (activé) | Non | `0`, `false`, `off`, `no`, `non` désactivent |
| `WORKER_NAME` | Nom affiché du worker local (côté serveur) | `Serveur principal` | Non | Sur le worker externe, cette variable a un autre rôle : son nom d'instance |
| `WORKER_CONCURRENCY` | Jobs simultanés du worker local | `1` | Non | Borné entre 1 et 8 |
| `WORKER_TOKEN` | Jeton **partagé** accepté pour des workers externes | Vide (aucun jeton partagé) | Non | Alternative aux jetons dédiés ; voir Sécurité |
| `WORKER_LEASE_SECONDS` | Durée du bail avant remise en file | `180` | Non | Borné entre 2 et 600 secondes. Le heartbeat imposé au worker est `bail / 3`, plafonné à 60 s (60 s par défaut) |
| `WORKER_MAX_ATTEMPTS` | Nombre maximal d'essais d'un job | `3` | Non | Borné entre 1 et 10 |
| `WORKER_RANGE_CONNECTIONS` | Connexions `Range` parallèles transmises au worker pour un lien qui accepte `Accept-Ranges: bytes` | `4` (si `0` ou absent) | Non | `0` = automatique (4), sinon borné entre 1 et 8. La variable propre au worker (`WORKER_RANGE_CONNECTIONS` sur le worker) reste prioritaire |

### 3.2 Variables du worker externe (`node worker.js`)

| Variable | Rôle | Défaut | Obligatoire | Exemple / remarques |
|---|---|---|---|---|
| `WORKER_SERVER_URL` | URL HTTPS publique du Dashboard | — | **Oui** | `https://tk-cdn-production.up.railway.app` — doit commencer par `https://` (sauf `http://localhost`, `http://127.0.0.1`, `http://[::1]`) |
| `WORKER_TOKEN` | Jeton du worker (dédié créé dans Workers, ou jeton partagé du serveur) | — | **Oui** | À stocker dans les variables Railway ou un gestionnaire de secrets |
| `WORKER_NAME` | Nom de l'instance, envoyé dans l'en-tête `X-Worker-Name` et utilisé dans les journaux | Nom d'hôte de la machine (`os.hostname()`), sinon `Worker FFmpeg` | Non | Avec un jeton dédié, le nom affiché dans l'interface reste celui du worker créé. Avec un jeton partagé, ce nom **identifie** le worker : doit être unique |
| `WORKER_CONCURRENCY` | Nombre de jobs simultanés demandés | `1` | Non | Borné entre 1 et 8, puis plafonné par la capacité du worker enregistré (jeton dédié) |
| `WORKER_POLL_MS` | Intervalle entre deux demandes de job (`claim`) | `60000` ms (une fois par minute) | Non | Borné entre 100 et 300000 ms |
| `WORKER_HEARTBEAT_MS` | Intervalle entre deux heartbeats | `60000` ms | Non | Borné entre 200 et 300000 ms. Si non défini, le serveur impose `min(60000, max(200, bail/3))` (60 s avec le bail par défaut de 180 s) |
| `WORKER_RANGE_CONNECTIONS` | Connexions parallèles par requêtes `Range` pour un lien qui accepte `Accept-Ranges: bytes` | `4` | Non | Borné entre 1 et 8 ; prioritaire sur la valeur envoyée par le Dashboard. En dessous de 32 Ko, une seule connexion est utilisée. Chaque plage est reprise à l'octet déjà reçu (3 essais) après une coupure. Sans `Accept-Ranges` ou si `Range` est ignoré (HTTP 200), repli automatique sur une seule connexion |
| `FFMPEG_THREADS` | Force le nombre de threads FFmpeg/x264 | Automatique | Non | Par défaut : au plus 4, au plus les cœurs utiles du conteneur (quota cgroup), environ 1,5 Go de RAM par thread. Valeur forcée entre 1 et 16. Le journal du worker affiche `[worker] ressources : ...` au démarrage |
| `WORKER_FULL_SPOOL_MB` | Taille au-delà de laquelle un envoi relayé est entièrement écrit sur le disque du worker avant de lancer FFmpeg | `512` | Non | En Mo (0 à 8192). `0` force la réception complète pour tous les envois relayés. En dessous du seuil, FFmpeg démarre pendant l'envoi (lecture du fichier en croissance) |
| `WORKER_LOCAL_SEGMENTS` | Nombre de segments en attente d'envoi TikTok avant de mettre FFmpeg en pause (`SIGSTOP`) | `4` | Non | Borné entre 1 et 32. Plus la valeur est haute, plus le worker absorbe les ralentissements TikTok sans mettre FFmpeg en pause, au prix de segments en attente sur son disque |
| `WORKER_SOURCE_TIMEOUT_MS` | Délai maximal de téléchargement d'un lien distant par tentative | `7200000` (2 h) | Non | En millisecondes. Le délai d'inactivité de 10 minutes sans aucune donnée reste appliqué en plus |
| `DATA_DIR` | Dossier de travail du worker | `os.tmpdir()/tkcdn-worker` en local ; `/data` dans l'image Docker | Non | Exemple local : `D:\tkcdn-worker` ou `/var/tmp/tkcdn-worker` ; doit avoir de la place pour source + segments |
| `FFMPEG_PATH` | Chemin du binaire FFmpeg | Vide → `ffmpeg-static` | Non | Dans l'image Docker : `/usr/bin/ffmpeg` (déjà défini) |
| `TIKTOK_ORG_ID` | Identifiant TikTok propre au worker | Vide → reçu du serveur | Non | S'il est défini avec `TIKTOK_COOKIE`, il est prioritaire sur celui du serveur |
| `TIKTOK_COOKIE` | Cookie TikTok propre au worker | Vide → reçu du serveur | Non | Ne le mets sur le worker que si tu veux un compte TikTok distinct |
| `TIKTOK_CSRF_TOKEN` | Jeton CSRF propre au worker | Vide → extrait du cookie ou reçu du serveur | Non | Facultatif |

### 3.3 Variables à ne pas mettre sur un worker

Inutiles ou à éviter sur le service worker : `ADMIN_USER`, `ADMIN_PASSWORD`, `SESSION_SECRET`, `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`, `DROPBOX_BACKUP_INTERVAL_MINUTES`, `PUBLIC_PLAY_TTL_SECONDS`, `PORT`, `HOST`, `WORKER_DISTRIBUTED`, `WORKER_LOCAL`, `WORKER_LEASE_SECONDS`, `WORKER_MAX_ATTEMPTS`.

- `WORKER_DISTRIBUTED`, `WORKER_LOCAL`, `WORKER_LEASE_SECONDS` et `WORKER_MAX_ATTEMPTS` sont lus côté **Dashboard**. Le worker reçoit le bail, l'intervalle de heartbeat et sa concurrence effective depuis le serveur.
- `PORT` et `HOST` ne servent à rien au worker : il n'écoute aucun port. L'image Docker définit `PORT=3000` pour le Dashboard, mais `worker.js` ne l'utilise pas.
- Ne recopie pas les secrets Dropbox ou admin sur le worker : il n'en a pas besoin.

### 3.4 Notes exactes sur les variables

- Le code charge automatiquement un fichier `.env` à la racine du projet s'il existe (fonction native de Node). Les variables déjà définies dans l'environnement (Railway, shell) restent prioritaires. `.env` est ignoré par Git.
- Les valeurs sont nettoyées des espaces en début et fin (`trim`) côté serveur et pour `WORKER_SERVER_URL` / `WORKER_TOKEN` côté worker.
- Un `WORKER_SERVER_URL` avec un slash final est accepté : le slash est retiré automatiquement.
- Si tu utilises un jeton **partagé** `WORKER_TOKEN` de moins de 24 caractères, le Dashboard affiche cet avertissement au démarrage :
  `Attention : WORKER_TOKEN est court (moins de 24 caractères). Utilise un jeton long et aléatoire, ou les jetons dédiés créés dans l'onglet Workers.`
- Un jeton dédié créé dans l'interface fait 43 caractères aléatoires (32 octets encodés en base64url).
- Attention aux guillemets : la configuration copiée depuis l'interface est au format `.env` (`WORKER_NAME="Mon worker"`). Sur Railway, saisis la **valeur seule** dans le champ (par exemple `Mon worker`, sans guillemets). En PowerShell, les guillemets font partie de la syntaxe (`$env:WORKER_NAME = "Mon worker"`).

---

## 4. Créer un worker dans l'interface

1. Connecte-toi avec le compte **administrateur**. L'onglet **Workers** n'apparaît que pour le rôle `admin` ; un compte `user` ne le voit pas et reçoit `403` sur `/api/workers`.
2. Ouvre l'onglet **Workers**. Le bandeau indique le mode :
   - **Conversion directe** : « Mode direct : le serveur convertit en flux tant qu'aucun worker externe n'est connecté. » (ou « File distribuée désactivée (WORKER_DISTRIBUTED=off)… ») ;
   - **File distribuée** : « File distribuée active : les nouvelles vidéos sont mises en attente et prises par un worker disponible. »
   Les compteurs affichent **En attente**, **En cours**, **Délai worker** et **Essais max**.
3. Dans **Ajouter un worker** :
   - **Nom du worker** : entre 1 et 60 caractères (les caractères de contrôle sont retirés). Le nom doit être unique, sans tenir compte de la casse.
   - **Jobs simultanés** : entre 1 et 8.
   - Clique sur **Générer le jeton**.
4. Une fenêtre **Worker ajouté** s'ouvre. Elle affiche :
   `Worker « <nom> » créé (<N> job(s) simultané(s)). Commande de démarrage : node worker.js. Variables à copier sur le worker :`
   puis les quatre lignes :

   ```env
   WORKER_SERVER_URL=https://<ton-domaine>
   WORKER_TOKEN=<jeton>
   WORKER_NAME="<nom>"
   WORKER_CONCURRENCY=<N>
   ```

   avec un bouton **Copier la configuration**.
5. **Le jeton n'est affiché qu'une seule fois.** Le serveur ne garde que son empreinte SHA-256 dans `<DATA_DIR>/data/workers.json` (droits `600`, ignoré par Git). Si tu fermes la fenêtre sans copier le jeton, il n'est pas récupérable : révoque le worker et recrée-le.
6. Le worker apparaît immédiatement dans **Workers connectés** avec le statut **Hors ligne** (avant sa première connexion), la mention **Jeton dédié** et `0 / N job simultané`. Il passera **Disponible** dès son premier heartbeat.

Statuts affichés dans l'interface :

- **Disponible** : en ligne, aucun job en cours ;
- **En cours** : en ligne, au moins un job en cours (le nom du job et le pourcentage s'affichent sur sa carte) ;
- **Hors ligne** : aucun contact récent avec le serveur ;
- **Désactivé** : uniquement pour le worker local quand `WORKER_LOCAL=0`.

Mentions de source :

- **Ce serveur** : worker local intégré ;
- **Jeton dédié** : jeton créé dans l'interface ;
- **Jeton partagé** : jeton `WORKER_TOKEN` défini dans les variables du Dashboard.

Le bouton **Révoquer** n'existe que pour les jetons dédiés. Pour un jeton partagé, change `WORKER_TOKEN` sur le Dashboard et redéploie le serveur.

### Ordre de priorité des workers

Tu peux choisir quel worker reçoit les jobs en premier. L'ordre porte sur les **workers externes** (jeton dédié et jeton partagé) ; le serveur principal (« Ce serveur ») n'y participe jamais, même avec `WORKER_LOCAL=1`.

- **Worker préféré** : le premier de la liste. Le serveur lui confie les nouveaux jobs en priorité.
- **Repli automatique** : si le worker préféré est **hors ligne**, **saturé** (`X / Y jobs simultanés`, tous ses jobs en cours) ou en attente de mise à jour, le job va au worker suivant dans l'ordre, et ainsi de suite. Un worker moins prioritaire qui demande un job pendant que le préféré est disponible ne reçoit rien : le job reste en file pour le préféré.
- **Interface** : dans **Workers**, chaque carte de worker externe affiche un badge **Préféré** (premier de l'ordre) ou **Priorité N**. Les boutons **↑** (monter), **↓** (descendre) et **Préféré** (placer ce worker en tête) enregistrent le nouvel ordre immédiatement. Les workers sont listés dans l'ordre de priorité.
- **Stockage** : l'ordre est enregistré dans `<DATA_DIR>/data/workers.json` (champ `priority`, identifiants des workers uniquement, aucun jeton). Il est inclus dans la sauvegarde Dropbox `tkcdn-state.zip` et restauré au démarrage comme le reste de la configuration des workers. Un worker révoqué est retiré automatiquement de l'ordre.
- **Ordre par défaut** : sans ordre enregistré (ou pour un worker créé après), les workers dédiés sont classés dans leur ordre de création, puis les workers à jeton partagé dans leur ordre de connexion. Un worker créé après les autres passe donc en dernier.
- **API** : `POST /api/workers/priority` avec `{ "order": ["<id worker 1>", "<id worker 2>", ...] }` (réservé à l'administrateur : `401` sans session, `403` pour un compte `user`, `400` si la liste est invalide ou contient `local`). `GET /api/workers` renvoie `priority`, `preferredWorkerId`, et pour chaque worker `priorityRank` et `preferred`.

**Mise à jour automatique** : l'onglet **Workers** interroge `GET /api/workers` toutes les 60 s (sans clic ni rechargement) et affiche l'heure de dernière mise à jour (`… · actualisé à HH:MM:SS`), le statut, le dernier contact (avec son ancienneté, par exemple `il y a 3 s`) et les jobs en cours. Il se rafraîchit aussi immédiatement à l'ouverture de l'onglet et quand la page redevient visible. Côté worker, le heartbeat part toutes les 60 s environ (`WORKER_LEASE_SECONDS / 3`, plafonné à 60 s) et les demandes de job toutes les 60 s (`WORKER_POLL_MS`) : le serveur met à jour `lastSeen` et l'interface n'a rien à demander au worker.

---

## 5. Déployer un worker sur Railway

Le worker peut tourner sur un **second service Railway issu du même dépôt GitHub**. Il peut être dans le même projet Railway que le Dashboard, ou dans un autre projet / un autre compte Railway : tout passe par l'adresse HTTPS publique du Dashboard.

### Pourquoi un autre compte Railway est possible

Le worker n'utilise aucune ressource interne Railway, aucun volume partagé et aucun réseau privé. Il fait uniquement des requêtes HTTPS vers `WORKER_SERVER_URL` avec `WORKER_TOKEN`. L'adresse publique du Dashboard est donc suffisante, quel que soit le compte Railway qui héberge le worker.

> **Important** : n'utilise pas l'adresse privée Railway (`http://....railway.internal`). Le worker refuse HTTP en dehors de `localhost` / `127.0.0.1` / `[::1]`, car le jeton, la source et la clé AES ne doivent pas circuler en clair. Utilise l'URL publique `https://...`.

### Étape par étape

1. **Préparer le Dashboard** :
   - il doit être déployé et accessible en HTTPS (Settings → Networking → **Generate Domain**) ;
   - vérifie que la page `/login` répond ;
   - applique les variables du mode choisi (voir la section 2) et redéploie ;
   - crée le worker dans l'onglet **Workers** et copie les quatre variables.
2. **Créer le service worker** : dans Railway, ajoute un service depuis le **même dépôt GitHub** (`tk-cdn`). Railway lit `railway.json` et construit la même image Docker (`Dockerfile` : Node 24 + FFmpeg).
3. **Changer la commande de démarrage** : dans **Settings → Deploy** du service worker, remplace la commande par :
   ```bash
   node worker.js
   ```
   (`npm run worker` fait la même chose). Ne laisse pas la commande par défaut `node server.js` : le service lancerait un second Dashboard, pas un worker.
4. **Désactiver le healthcheck HTTP sur le service worker** : le `railway.json` du dépôt définit `healthcheckPath: "/login"`, prévu pour le Dashboard. Un worker n'écoute aucun port HTTP et ne peut pas répondre à `/login`. Dans **Settings → Deploy** du service worker, retire/vide le champ **Healthcheck Path** (ou désactive le healthcheck) pour éviter que Railway considère le worker comme malade et le redémarre en boucle.
5. **Ne pas créer de domaine et ne pas ajouter de volume** :
   - aucun domaine public n'est nécessaire pour le worker ;
   - aucun volume n'est obligatoire : l'image Docker définit `DATA_DIR=/data`, donc le worker écrit dans `/data` du conteneur, qui est éphémère sans volume. Avec un volume monté sur `/data`, les fichiers survivent à un redémarrage, mais ce n'est pas nécessaire au fonctionnement ;
   - si le disque temporaire du worker est trop petit pour tes vidéos, tu peux ajouter un volume et vérifier que `DATA_DIR` pointe dessus.
6. **Ajouter les variables du service worker** (onglet **Variables**) :

   | Variable | Valeur |
   |---|---|
   | `WORKER_SERVER_URL` | URL HTTPS publique du Dashboard, par exemple `https://tk-cdn-production.up.railway.app` |
   | `WORKER_TOKEN` | le jeton copié depuis l'interface Workers (ou le `WORKER_TOKEN` partagé du serveur) |
   | `WORKER_NAME` | un nom lisible, par exemple `Worker Railway 1` (sans guillemets dans Railway) |
   | `WORKER_CONCURRENCY` | nombre de jobs simultanés, par exemple `1` ou `2` |

   Optionnel : `WORKER_POLL_MS`, `WORKER_HEARTBEAT_MS`, `DATA_DIR`, `FFMPEG_PATH`, ou tes propres `TIKTOK_ORG_ID` / `TIKTOK_COOKIE` / `TIKTOK_CSRF_TOKEN`.
   **Ne mets pas** `ADMIN_USER`, `ADMIN_PASSWORD`, les variables Dropbox, `PORT`, ni les variables de file du Dashboard (`WORKER_DISTRIBUTED`, `WORKER_LOCAL`, `WORKER_LEASE_SECONDS`, `WORKER_MAX_ATTEMPTS`).
7. **Déployer** et ouvre les **Logs** du service worker. Tu dois voir :
   ```text
   Worker FFmpeg « Worker Railway 1 » prêt : serveur https://..., 1 job(s) simultané(s).
   ```
   Puis, quand un job est pris :
   ```text
   [worker] job <uuid> pris en charge (« Mon contenu »)
   [worker] job <uuid> terminé.
   ```
8. **Vérifier côté Dashboard** : dans **Workers**, le worker passe **Disponible** (ou **En cours** s'il travaille), avec **Dernier contact : HH:MM:SS**. S'il n'apparaît pas, voir la section Dépannage.

### Plusieurs workers

Tu peux créer autant de workers que tu veux dans **Workers**, puis lancer un service ou une machine par worker :

- **Recommandé** : un worker créé dans l'interface par service, avec son propre jeton dédié, son propre `WORKER_NAME` et sa propre capacité (`WORKER_CONCURRENCY`). Tu peux révoquer l'un sans toucher aux autres.
- Avec un **jeton partagé** `WORKER_TOKEN`, donne impérativement un `WORKER_NAME` **différent** à chaque worker. Le nom fait partie de l'identité du worker côté serveur.
- Les workers peuvent avoir des capacités différentes : par exemple `1` job simultané sur un petit service et `2` sur un service plus puissant. La capacité effective d'un jeton dédié est le minimum entre ce que le worker demande (`WORKER_CONCURRENCY`) et la capacité enregistrée à la création.
- Ne compte pas sur plusieurs **réplicas** Railway du même service avec un jeton dédié et le même `WORKER_NAME` : ils auraient la même identité côté serveur et se partageraient les mêmes créneaux. Crée un worker distinct (jeton et nom distincts) pour chaque instance.

### Mise en garde sur les redéploiements

Si le service worker est connecté au dépôt GitHub avec le déploiement automatique, chaque nouveau commit sur `main` redéploie aussi le worker. Un redéploiement en plein job l'interrompt : le Dashboard attend l'expiration du bail, puis remet le job en file. C'est prévu et automatique, mais évite de redéployer en pleine conversion si tu peux l'éviter.

---

## 6. Déployer un worker sur une machine locale

Le worker fonctionne sur Windows, Linux et macOS avec Node.js 20 ou plus récent (l'image Docker utilise Node 24).

### Prérequis

- Node.js 20+ : `node --version` doit afficher `v20...` ou plus ;
- le dépôt tk-cdn cloné (ou une copie du dossier) ;
- FFmpeg : en général rien à installer séparément si `npm install` réussit, car `ffmpeg-static` fournit un binaire. Sinon, installe FFmpeg et définis `FFMPEG_PATH` (voir la section 7) ;
- les quatre variables `WORKER_SERVER_URL`, `WORKER_TOKEN`, `WORKER_NAME`, `WORKER_CONCURRENCY`.

Si le Dashboard tourne en local pour tes tests, `WORKER_SERVER_URL=http://localhost:3000` est accepté. Pour un Dashboard distant, il faut `https://`.

### Installation

Dans le dossier du projet :

```bash
npm install
```

Cela installe aussi `ffmpeg-static`. Tu peux vérifier la présence du binaire avec `ls node_modules/ffmpeg-static` (Linux/macOS) ou `dir node_modules\ffmpeg-static` (Windows).

### Windows (PowerShell)

```powershell
Set-Location C:\chemin\vers\tk-cdn
npm install

# Facultatif : uniquement si ffmpeg-static n'est pas disponible et que FFmpeg est installé ailleurs
# $env:FFMPEG_PATH = (Get-Command ffmpeg).Source

$env:WORKER_SERVER_URL = "https://tk-cdn-production.up.railway.app"
$env:WORKER_TOKEN = "colle_ici_le_jeton_du_worker"
$env:WORKER_NAME = "Mon PC"
$env:WORKER_CONCURRENCY = "1"

npm run worker
```

- `npm run worker` lance `node worker.js`. Tu peux aussi lancer `node worker.js` directement.
- Sans `DATA_DIR`, le dossier de travail est dans le dossier temporaire Windows : `%TEMP%\tkcdn-worker` (chemin exact donné par `os.tmpdir()`).
- Pour choisir le dossier : `$env:DATA_DIR = "D:\tkcdn-worker"` avant `npm run worker`.
- Pour tout retirer de la session PowerShell ensuite : `Remove-Item Env:WORKER_TOKEN` (les variables `$env:` ne sont que pour la session courante).
- Arrêt : `Ctrl+C`. Le worker affiche `[worker] arrêt (SIGINT).` et le Dashboard remet le job en file après expiration du bail.

### Linux et macOS (bash/zsh)

```bash
cd ~/tk-cdn
npm install

# Facultatif : uniquement si ffmpeg-static n'est pas disponible
# export FFMPEG_PATH="$(command -v ffmpeg)"

export WORKER_SERVER_URL="https://tk-cdn-production.up.railway.app"
export WORKER_TOKEN="colle_ici_le_jeton_du_worker"
export WORKER_NAME="Mon Mac"
export WORKER_CONCURRENCY=1

npm run worker
```

Ou en une seule commande :

```bash
WORKER_SERVER_URL="https://tk-cdn-production.up.railway.app" \
WORKER_TOKEN="colle_ici_le_jeton_du_worker" \
WORKER_NAME="Mon Mac" \
WORKER_CONCURRENCY=1 \
npm run worker
```

- Sans `DATA_DIR`, le dossier de travail est `os.tmpdir()/tkcdn-worker` (souvent `/tmp/tkcdn-worker` sous Linux, un dossier temporaire utilisateur sous macOS).
- Pour choisir le dossier : `export DATA_DIR="$HOME/tkcdn-worker"` avant de lancer.
- Arrêt : `Ctrl+C` (signal `SIGINT`).

### Fichier `.env` local (facultatif)

Au démarrage, `node worker.js` charge le fichier `.env` du **dossier du worker** (le dossier qui contient `worker.js`, résolu par rapport au script et non au dossier courant) avant de lire les variables et d'importer la configuration. Il suffit donc de lancer `node worker.js` : inutile d'ajouter `--env-file` ni d'exporter les variables à la main. Pour un worker local, tu peux mettre les variables dans `.env` (format `.env`, avec guillemets pour les valeurs contenant des espaces, commentaires `#`, lignes vides et préfixe `export` acceptés) :

```env
WORKER_SERVER_URL=https://tk-cdn-production.up.railway.app
WORKER_TOKEN=colle_ici_le_jeton_du_worker
WORKER_NAME="Mon PC"
WORKER_CONCURRENCY=1
```

- Le worker utilise `process.loadEnvFile` de Node s'il existe, sinon un analyseur `.env` intégré (utile avec les Node 20 antérieurs à 20.12).
- Quand le `.env` est chargé, le worker l'indique sans aucune valeur : `[worker] fichier .env chargé depuis /chemin/.env (N variable(s)).`
- **Les variables déjà définies dans l'environnement restent prioritaires** sur le fichier (shell, `export`, unité systemd `Environment=`/`EnvironmentFile=`, variables Railway). Si un comportement inattendu persiste, vérifier avec `printenv WORKER_SERVER_URL` que le shell ou le service ne définit pas déjà l'ancienne valeur.
- Les valeurs ne sont jamais affichées dans les journaux (ni `WORKER_TOKEN`, ni les autres).
- `tk` (`tk update`, `tk version`) charge le même `.env` de la même façon. Après `tk update`, le worker relancé hérite des variables du processus parent et relit de toute façon le `.env` du dossier.
- Ne commite jamais ce fichier : `.env` est dans `.gitignore`. Si le même dossier contient aussi le `.env` du Dashboard avec `TIKTOK_ORG_ID` et `TIKTOK_COOKIE`, le worker les lira et les utilisera en priorité (c'est le comportement prévu pour une configuration TikTok propre).

### Lancer le worker en service

Pour un fonctionnement permanent, utilise le même dossier et la même commande `node worker.js` dans un service (systemd, PM2, tâche planifiée Windows, conteneur Docker avec `docker run ... node worker.js`). Le worker se reconnecte tout seul si le réseau ou le Dashboard est temporairement indisponible. Avec systemd, utilise `Restart=on-failure` (pas `always`) : lors d'une mise à jour, le worker relance lui-même le nouveau processus et quitte avec le code 0.

### Installer `tk` et mettre à jour le worker sans git ni GitHub

Le Dashboard sert le paquet du worker (source + version + empreinte SHA-256) sur `GET /api/workers/package` et `GET /api/workers/package/download`, protégés par le jeton worker. Le paquet ne contient que les fichiers du worker (`worker.js`, `package.json`, `package-lock.json`, `bin/tk.mjs`, `scripts/install-tk.sh` et les modules `lib/*` nécessaires) : aucun `.env`, aucune donnée, aucun jeton.

Sur la box (Linux), une seule installation de la commande `tk` :

```bash
cd ~/tk-cdn
bash scripts/install-tk.sh        # lien dans /usr/local/bin, sinon ~/.local/bin
# équivalent npm : npm link
hash -r                           # recharge le PATH du shell si besoin
tk version                        # affiche la version installée du worker
```

Ensuite, pour mettre à jour le code du worker depuis le Dashboard :

```bash
tk update          # vérifie la version, télécharge, contrôle l'empreinte, remplace et relance
tk update --force  # réinstalle la même version
```

- `tk update` lit `WORKER_SERVER_URL`, `WORKER_TOKEN`, `WORKER_NAME`, `DATA_DIR` dans les variables d'environnement ou dans le `.env` du dossier du worker (même chargement que `node worker.js` : chemin depuis le dossier du script, shell prioritaire, aucune valeur loguée). Il n'utilise ni git ni GitHub.
- Il vérifie que le paquet est plus récent que la version installée (empreinte calculée sur le contenu des fichiers), contrôle l'empreinte SHA-256 du ZIP, remplace les fichiers source de façon atomique (`.tmp` puis renommage), sans toucher à `.env`, `users.json` ni aux données.
- S'il trouve `<DATA_DIR>/worker.pid` (écrit par le worker au démarrage) et que ce PID est bien un processus `worker.js`, il l'arrête (`SIGTERM`, puis `SIGKILL` après 8 s), applique la mise à jour et relance `node worker.js` en arrière-plan. Sinon il applique la mise à jour et demande de démarrer le worker avec `node worker.js`.
- `tk update` met à jour les fichiers source, pas `node_modules` : lancer `npm ci` seulement si `package-lock.json` a changé.
- **Depuis le Dashboard** : l'onglet **Workers** affiche la version de chaque worker et le bouton **Mettre à jour** (ou **Tout mettre à jour**). Le worker marqué reçoit la demande à son prochain heartbeat ou claim (au plus ~60 s par défaut), ne prend pas de nouveau job, termine d'abord ses jobs en cours, télécharge le paquet, vérifie l'empreinte et la version, remplace ses fichiers, relance un nouveau processus `node worker.js` (même `WORKER_TOKEN`, même `DATA_DIR`) et renvoie sa nouvelle version. Le serveur efface alors la demande. Le worker local (« Serveur principal ») n'est pas concerné : il suit le déploiement du Dashboard.
- **Compatibilité avec les anciens workers** : un worker qui exécute encore le code d'avant cette version n'envoie pas de version. Il continue de fonctionner normalement (heartbeat, claim, jobs) et le Dashboard l'affiche avec « Version inconnue ». Le bouton **Mettre à jour** le marque, mais ce code ignore la demande. Pour le passer une fois sur la nouvelle version : lancer `tk update` sur la box (ou récupérer le nouveau code une fois) puis redémarrer le worker ; à partir de là, il envoie sa version et le bouton du Dashboard fonctionne pour les mises à jour suivantes.

---

## 7. FFmpeg : comment le worker le trouve

Le chemin est résolu dans `lib/ffmpeg.js` :

```js
const FFMPEG = config.ffmpegPath || ffmpegStatic;
```

Puis, au lancement d'un job, le code vérifie que le fichier existe. S'il est absent :

```text
FFmpeg est introuvable. Lancez `npm install` ou définissez FFMPEG_PATH.
```

Conséquences pratiques :

- **Le code ne cherche pas `ffmpeg` dans le `PATH`.** Avoir FFmpeg installé et taper `ffmpeg -version` ne suffit pas si `FFMPEG_PATH` est vide et que `ffmpeg-static` est absent ou cassé.
- **En local avec `npm install`** : `ffmpeg-static` installe un binaire dans `node_modules/ffmpeg-static`. C'est le chemin utilisé par défaut, sans variable à régler.
- **En local avec FFmpeg système** : mets `FFMPEG_PATH` sur le chemin **absolu** du binaire (`C:\ffmpeg\bin\ffmpeg.exe` sous Windows, `/usr/bin/ffmpeg` ou `/opt/homebrew/bin/ffmpeg` sous Linux/macOS).
- **Dans l'image Docker / sur Railway** : le `Dockerfile` installe le paquet Debian `ffmpeg` et définit déjà `FFMPEG_PATH=/usr/bin/ffmpeg` (ainsi que `FFMPEG_BIN=/usr/bin/ffmpeg` pour éviter le téléchargement de `ffmpeg-static` pendant `npm ci`). Un service worker Railway construit avec le même `Dockerfile` a donc FFmpeg inclus, sans rien ajouter. Tu peux laisser `FFMPEG_PATH` vide ou le mettre à `/usr/bin/ffmpeg`.
- **Avec `nixpacks`** (si tu changes de builder Railway) : le dépôt est configuré en `DOCKERFILE` dans `railway.json`. Si tu passais sur Nixpacks, FFmpeg ne serait pas forcément inclus : ajoute-le ou définis `FFMPEG_PATH`. Le chemin recommandé reste le `Dockerfile` fourni.
- **Vérifier que le worker utilise le bon binaire** : les journaux du worker affichent la commande `ffmpeg ...` au début de chaque conversion. En cas d'échec de FFmpeg, le message du job est visible dans Status/Contenus et dans les journaux du worker.

---

## 8. Sécurité

Le dispositif a été conçu pour qu'un worker compromis ou un jeton volé ne donne pas accès aux comptes ni aux sauvegardes.

### Jetons

- **Un jeton par worker** : chaque worker créé dans **Workers** reçoit un jeton aléatoire de 32 octets (43 caractères base64url). Utilise un jeton dédié par service pour pouvoir révoquer séparément.
- **Stockage haché côté serveur** : le Dashboard ne garde que le SHA-256 du jeton dans `<DATA_DIR>/data/workers.json` (droits `600`, ignoré par Git). Le jeton n'est jamais renvoyé par `GET /api/workers`, jamais écrit dans `job.json` et jamais journalisé.
- **Affichage unique** : le jeton en clair n'est affiché qu'une seule fois, dans la fenêtre **Worker ajouté**. Copie-le immédiatement dans les variables Railway ou un gestionnaire de secrets. En cas de perte, révoque et recrée le worker.
- **Jeton partagé** : `WORKER_TOKEN` sur le Dashboard permet à plusieurs workers de se connecter sans jeton dédié. Il est stocké en clair dans les variables du Dashboard et n'est pas révocable individuellement : il faut le changer puis redéployer le Dashboard. Un avertissement est écrit dans les journaux s'il fait moins de 24 caractères. Préfère les jetons dédiés, ou génère au moins 32 octets aléatoires par exemple avec `openssl rand -base64 32`.
- **Ne jamais mettre un jeton dans un dépôt public**, une capture d'écran, un ticket, un message ou un fichier partagé. Utilise les variables d'environnement Railway ou un fichier `.env` local ignoré par Git.

### Transport et exposition

- **HTTPS obligatoire** : le worker refuse de démarrer si `WORKER_SERVER_URL` utilise HTTP sauf vers `localhost`, `127.0.0.1`, `::1` / `[::1]`. Sur Railway, utilise toujours l'URL publique `https://...`. N'utilise pas le réseau privé Railway en HTTP.
- **Ne pas exposer le port du Dashboard hors du proxy Railway** : l'application fait confiance à un seul proxy (`trust proxy = 1`). En pratique, laisse Railway exposer le domaine HTTPS et n'ouvre pas directement le port `3000` du conteneur sur Internet. Sur un serveur auto-hébergé, place le Dashboard derrière un reverse proxy HTTPS et ne publie pas le port interne.
- **Aucun port entrant sur le worker** : le worker n'écoute rien. Ne lui crée pas de domaine public.
- **Ce que le worker reçoit** : le jeton protège l'accès à la file. Sur la connexion HTTPS authentifiée, le serveur envoie la source, la clé AES du job et la configuration TikTok. Protège donc le Dashboard et le worker comme des composants sensibles. Le worker ne reçoit jamais Dropbox ni les comptes.
- **TikTok sur le worker** : si tu ne définis pas `TIKTOK_ORG_ID` / `TIKTOK_COOKIE` sur le worker, il utilise ceux du Dashboard. Si tu les définis, ils sont prioritaires ; dans ce cas, protège aussi les variables du worker.

### Authentification et refus

- Le Dashboard attend l'en-tête `Authorization: Bearer <jeton>` et, pour le nom d'instance, `X-Worker-Name`.
- Absence ou jeton invalide : `401` avec `Jeton worker invalide ou absent.`
- Après **30 échecs d'authentification worker en 15 minutes depuis la même IP**, l'IP est bloquée **10 minutes** : `429` avec `Trop de tentatives d'authentification worker. Réessaie plus tard.`
- Un worker qui reçoit `401` ou `403` affiche :
  `[worker] Jeton refusé par le serveur (HTTP 401). Vérifie WORKER_TOKEN (ou recrée le worker dans l'interface admin). Arrêt du worker.`
  puis s'arrête (code 1). Si l'IP est bloquée en `429`, le worker réessaie et finit par se reconnecter après le déblocage.
- **Révocation d'un worker dédié** : dans **Workers**, bouton **Révoquer**. Le jeton devient invalide immédiatement, le worker est retiré de la liste et ses jobs en cours sont immédiatement remis en file pour un autre worker (ou marqués en échec si le nombre maximal d'essais est atteint). Le processus worker encore en vie reçoit `401` à sa requête suivante et s'arrête.
- **Révocation d'un jeton partagé** : change `WORKER_TOKEN` sur le Dashboard, redéploie le serveur, puis mets à jour `WORKER_TOKEN` sur chaque worker et redéploie-les.
- **Bail (lease)** : chaque job réclamé reçoit un bail unique. Un autre worker ne peut pas réclamer le même job. Toute requête du worker (progression, segment, source, fin, échec) vérifie le couple worker + bail. En cas de bail perdu ou expiré, le serveur répond `409` (`Réservation invalide : ce traitement appartient à un autre worker ou a été repris.` ou `Réservation expirée.`) et le worker arrête proprement son job sans écraser le travail d'un autre.
- **Validation côté serveur** : le serveur vérifie la playlist renvoyée (balises HLS autorisées, une seule clé AES vers `/key/<id>?k=<jeton>`, segments exacts du job dans l'ordre, `ENDLIST` obligatoire), les noms d'images (`<id>-seg_xxxxx`), les URLs de segments et plafonne le nombre de segments. Un worker ne peut pas injecter d'URL externe ni rattacher ses segments à un autre contenu.
- **Validation côté worker** : avant de télécharger, le worker vérifie que l'identifiant de job est un UUID, que le bail a un format valide, que `sourceUrl` et `keyUri` appartiennent bien à ce job et que `keyHex` fait 32 caractères hexadécimaux. La source est plafonnée à 8 Go. Pour un lien distant, le téléchargement est plafonné à 2 heures par tentative (`WORKER_SOURCE_TIMEOUT_MS`, 120 minutes par défaut). Pour un flux relayé (fichier envoyé), seul un flux sans aucune donnée pendant 10 minutes est interrompu : une conversion ou une finalisation de plus d'une heure n'est jamais coupée.

### Journaux

- Ni le Dashboard ni le worker n'écrivent `WORKER_TOKEN`, le cookie TikTok ou la clé AES en clair dans les journaux.
- Les journaux du worker peuvent contenir le nom du worker, l'URL du Dashboard, les identifiants de job et des messages d'erreur. Ce n'est pas grave, mais évite de publier des journaux complets publiquement.
- Les tests automatisés vérifient qu'aucun jeton worker ni cookie TikTok n'apparaît dans les journaux du serveur et du worker.

### Sauvegarde des jetons

`<DATA_DIR>/data/workers.json` est **inclus dans la sauvegarde d'état Dropbox** `/tk-cdn/tkcdn-state.zip` (avec les comptes, les médias, les données de job et les couvertures), au format JSON habituel : nom, capacité, empreinte SHA-256 du jeton, version du worker, éventuelle demande de mise à jour et ordre de priorité (`priority`). **Aucun jeton en clair** n'est écrit dans l'archive : `workers.json` ne contient que les empreintes, comme le fichier local (droits `600`).

- **Sauvegarde immédiate** : à chaque changement de la configuration des workers (création, révocation, mise à jour demandée ou terminée, changement de version), le Dashboard renvoie `tkcdn-state.zip` sur Dropbox en quelques secondes, sans attendre la passe de 30 min. Le nouveau `workers.json` est donc déjà sur Dropbox avant un redéploiement.
- **Restauration automatique au démarrage** : si le Dashboard démarre sans fichier local `<DATA_DIR>/data/workers.json` (redéploiement sans volume, nouveau serveur, volume `/data` perdu), il télécharge `tkcdn-state.zip` et réécrit `workers.json` (droits `600`) **avant** d'ouvrir le service. Les workers existants continuent avec leur jeton habituel, sans être recréés. Le journal du Dashboard affiche `[dropbox] configuration des workers restaurée depuis tkcdn-state.zip : N worker(s).`
- **Restauration manuelle** : le bouton **Récupérer depuis Dropbox** (`POST /api/contents/dropbox/restore`) restaure aussi `workers.json` et renvoie le nombre de workers restaurés dans `stateRestored.workers`. Un `workers.json` local existant, même vide après révocation de tous les workers, reste prioritaire sur Dropbox au démarrage.
- **Ancienne sauvegarde** : un `tkcdn-state.zip` créé avant cette version ne contient pas `workers.json`. La restauration affiche un avertissement clair et les jetons dédiés ne sont pas restaurés ; recrée alors les workers dans **Workers** et mets à jour `WORKER_TOKEN` sur chaque worker.
- **Jeton partagé** : si tu utilisais un `WORKER_TOKEN` partagé dans les variables du Dashboard, il fonctionne toujours après restauration des variables (mais reste à changer si tu le soupçonnes compromis).
- **Vérifier sur Dropbox** : dans le dossier de l'application, `/tk-cdn/tkcdn-state.zip` doit contenir `workers.json` (visible avec un lecteur ZIP ou `unzip -l`). Aucun jeton en clair ne doit y figurer : seulement des empreintes sur 64 caractères hexadécimaux.
- **Boutons de l'onglet Workers** : la carte **Sauvegarde Dropbox** propose deux actions réservées à l'administrateur. **Tout envoyer** (`POST /api/dropbox/backup`) lance immédiatement la sauvegarde de tout l'état du Dashboard sur Dropbox : `tkcdn-state.zip` (comptes, dossiers et médias, couvertures, fiches des contenus, configuration des workers avec les empreintes uniquement). Le résultat affiche la date/heure, les compteurs (dont le nombre de workers) et le fichier ; si Dropbox n'est pas configuré ou échoue, un message rouge explique la cause. **Tout récupérer** (`POST /api/contents/dropbox/restore`) ouvre d'abord une confirmation (« Tout récupérer depuis Dropbox ? ») qui rappelle que les comptes, médias et workers locaux sont remplacés par la sauvegarde ; après validation, il restaure ce même état complet (workers compris) et les archives vidéo absentes localement, puis affiche le résultat daté. Un compte non-admin reçoit `403` sur ces deux routes.

---

## 9. Vérifier que tout fonctionne

Fais ces vérifications dans l'ordre, avec les résultats attendus.

### 9.1 Le worker est prêt et visible

1. Dans les **Logs** du worker, tu vois :
   ```text
   Worker FFmpeg « Worker Railway 1 » prêt : serveur https://..., 1 job(s) simultané(s).
   ```
2. Admin connecté → onglet **Workers** :
   - le bandeau indique **File distribuée** si tu as réglé `WORKER_DISTRIBUTED=on` (ou si un worker externe est connecté en mode `auto`), sinon **Conversion directe** ;
   - la carte du worker affiche **Disponible**, **Jeton dédié** (ou **Jeton partagé**), `0 / N job simultané` et un **Dernier contact** à l'heure courante (par exemple `Dernier contact : 14:32:10 (il y a 2 s)`) ;
   - le compteur en haut indique par exemple `2 workers · 2 en ligne · actualisé à 14:32:12` (avec le worker local s'il est activé). L'heure avance toute seule toutes les 60 s : aucun clic ni rechargement n'est nécessaire.
3. Le worker local, s'il est activé, apparaît comme **Ce serveur** / **Serveur principal**, statut **Disponible**. S'il est désactivé (`WORKER_LOCAL=0`), il apparaît **Désactivé**.

### 9.2 Envoyer une vidéo et suivre le job

1. Va dans **Convertir**, choisis une vidéo et lance l'envoi.
2. Si le mode distribué est actif, le job est mis en file après l'écriture de la source. Dans **Status**, la carte affiche (au moins un court instant avant qu'un worker le prenne, ou tant qu'aucun worker n'est disponible) :
   - badge **En cours**, étape **En attente d'un worker** ;
   - le texte « La vidéo est en file : un worker FFmpeg disponible va la prendre en charge » ;
   - `0 %`.
   La zone d'envoi de l'onglet **Convertir** affiche aussi « En attente d'un worker FFmpeg… ».
3. Dès qu'un worker réclame le job :
   - **Status** affiche `Worker : <nom du worker>` et l'étape **Conversion FFmpeg**, puis **Envoi TikTok**, **Réécriture de la playlist** (98 %), **Terminé** (100 %) avec le bouton **Lire la vidéo** ;
   - la carte du worker dans **Workers** passe **En cours**, avec le nom du job, l'étape et le pourcentage ; le badge de l'onglet Workers affiche le nombre de workers occupés ;
   - les **Logs** du worker affichent `[worker] job <uuid> pris en charge (« nom »)` puis `[worker] job <uuid> terminé.`
4. À la fin, la carte du worker redevient **Disponible** et `En attente` / `En cours` reviennent à `0`.

### 9.3 Lire la vidéo finale

- Ouvre la vidéo depuis **Contenus** ou **Status** (bouton **Lire la vidéo**) : la lecture doit être normale, comme pour une conversion directe.
- Si tu as testé le lien public ou le partage de dossier, la lecture publique fonctionne aussi : playlist et clé viennent du Dashboard, segments (plages Range de bundles BMP) directement du CDN TikTok.
- Côté Dashboard, vérifie que `master.m3u8`, `enc.key` et `job.json` sont présents et qu'aucun fichier `<DATA_DIR>/outputs/<id>/source` n'a été créé en mode distribué (lien : URL seule ; fichier : relais en flux).
- Le dossier de travail du worker (`<DATA_DIR worker>/outputs/<id>`) a été supprimé.
- Si Dropbox est configuré, l'archive `/tk-cdn/<id>.zip` est envoyée par le Dashboard, pas par le worker.

### 9.4 Arrêter un worker en plein job et vérifier la reprise

Pour un test contrôlé, utilise `WORKER_LEASE_SECONDS=5` ou `10` sur le Dashboard (minimum 2), puis remets la valeur par défaut `180` (ou ta valeur) ensuite. Avec le réglage par défaut, le test prend jusqu'à 3 minutes.

1. Lance une conversion assez longue sur un worker externe.
2. Pendant la conversion, arrête le worker (bouton Stop/Arrêt du service Railway, ou `Ctrl+C` en local). Le worker affiche `[worker] arrêt (SIGTERM).` ou `[worker] arrêt (SIGINT).` et ne signale pas d'échec au serveur.
3. Dans **Status**, le job porte encore le nom de l'ancien worker pendant l'attente. Dans les **Logs** du Dashboard, après expiration du bail (plus environ 1 seconde), tu vois :
   ```text
   [workers <id>] en attente du worker : Le worker « <nom> » ne répond plus (délai de 180 s dépassé).
   ```
4. Le job réapparaît **En attente d'un worker** avec le message « La vidéo est conservée sur le worker « <nom> » : elle reprendra automatiquement à son retour. » (0 %, aucun message de téléchargement par le serveur). Un job réservé à un worker externe n'est jamais repris par le worker local du Dashboard, même si `WORKER_LOCAL=1`.
5. Quand le worker revient, il réclame automatiquement le job et reprend la source conservée sur son disque (`reprise depuis la vidéo conservée sur le worker`). **Status** affiche le pourcentage ; la vidéo se termine normalement. Si le fichier conservé a disparu, le worker le signale et le job passe en échec avec « La vidéo conservée sur le worker est introuvable ou incomplète : renvoie la vidéo pour recommencer. »
6. Si `WORKER_MAX_ATTEMPTS` est atteint pour une autre raison (échecs signalés par le worker), le job passe en **Échec** avec un message clair ; il reste « Reprendre » dans **Contenus**. La perte d'un worker (bail expiré, redémarrage) ne consomme pas d'essai.

> L'interface **Workers** peut continuer à afficher l'ancien worker **En ligne** jusqu'à l'expiration du bail (fenêtre de détection `min(bail, max(3 s, 2 × heartbeat + 5 s))`, soit 125 s avec les valeurs par défaut). Le job, lui, est remis en file dès l'expiration du bail.

### 9.5 Vérifier la sauvegarde Dropbox des workers

Si Dropbox est configuré :

1. Créer ou modifier un worker dans **Workers** (création, révocation ou **Mettre à jour**).
2. Attendre quelques secondes : le journal du Dashboard affiche `[dropbox] état complet envoyé après changement (changement de la configuration des workers).`
3. Télécharger `/tk-cdn/tkcdn-state.zip` depuis Dropbox : il contient `workers.json` avec les workers (nom, capacité, empreinte SHA-256) et `manifest.json` indique leur nombre. Aucun jeton en clair ne doit apparaître.
4. Simuler un redéploiement sans données locales (nouveau serveur ou `workers.json` supprimé) : au démarrage, `workers.json` est restauré automatiquement (journal : `[dropbox] configuration des workers restaurée depuis tkcdn-state.zip : N worker(s).`) et les workers existants sont acceptés avec leur jeton habituel (heartbeat `200`).
5. Dans l'onglet **Workers**, carte **Sauvegarde Dropbox** : **Tout envoyer** doit afficher « Tout envoyé sur Dropbox le … » avec la date/heure et le nombre de workers ; **Tout récupérer** doit d'abord demander confirmation (« Tout récupérer depuis Dropbox ? »), puis afficher « Tout récupéré depuis Dropbox le … » avec les compteurs (dont les workers) et les archives. Sans configuration Dropbox, les deux actions affichent un message clair demandant `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` et `DROPBOX_REFRESH_TOKEN`.

### 9.6 Vérifier les journaux

- Dans les journaux du Dashboard et du worker, cherche le jeton (`WORKER_TOKEN`) et le cookie TikTok : ils ne doivent **jamais** apparaître en clair.
- Le worker ne journalise pas `keyHex` ni la playlist.
- Vérifie que le worker ne redémarre pas en boucle : sur Railway, cela arrive souvent si le healthcheck `/login` n'a pas été retiré (voir Dépannage).

---

## 10. Que se passe-t-il si un élément s'arrête ?

### Un worker s'arrête (crédit Railway coupé, crash, redéploiement, arrêt manuel)

1. Le worker ne répond plus aux heartbeats.
2. Son bail sur le job en cours expire après `WORKER_LEASE_SECONDS` (180 s par défaut). Le serveur vérifie les baux environ une fois par seconde au plus.
3. Le Dashboard libère le bail et remet le job en file (**En attente d'un worker**) ; la perte du worker ne consomme pas d'essai :
   - essais utilisés : `attempts` est incrémenté à chaque claim et décrémenté quand le worker est perdu ; les échecs signalés par le worker comptent, le job est remis en file si `attempts < WORKER_MAX_ATTEMPTS` (3 par défaut) ;
   - anciens segments TikTok du job : marqués à nettoyer, supprimés avant le prochain essai (uniquement les images préfixées par `<id>-seg_`) ;
   - **un lien distribué reste en file** avec son URL dans `job.json`, prêt pour le prochain worker ;
   - **un envoi de fichier relayé dont la vidéo a été entièrement reçue par le worker** (`uploadComplete`) est conservé pour **le même worker** (`sourceRetained`), même si le worker n'a pas eu le temps de le signaler : le job attend son retour (`waitingForWorker: true`) et il repart automatiquement dès qu'il se reconnecte ; le Dashboard ne télécharge ni ne stocke jamais la source ;
   - un envoi relayé interrompu avant la fin de la réception n'est pas conservé : il faut renvoyer la vidéo (message clair dans Status).
4. **Reprise automatique** : dès que le worker concerné revient, il réclame le job automatiquement. Un job marqué `externalOnly` (créé pendant qu'un worker externe était en ligne ou déjà pris par un worker externe) n'est jamais repris par le worker local du Dashboard. Le worker redémarre et se reconnecte tout seul ; il n'y a rien à cliquer.
5. **Échecs définitifs** : si `WORKER_MAX_ATTEMPTS` est atteint, ou si la vidéo source a disparu, le job passe en **Échec** (`error`) avec un message clair. Exemples de messages :
   - `Le worker « <nom> » ne répond plus (délai de 180 s dépassé). Échec après 3 essai(s) du worker.`
   - `Le worker « <nom> » ne répond plus (délai de 180 s dépassé). La vidéo source est introuvable sur le serveur.`
   - `Worker « <nom> » révoqué pendant le traitement. Échec après N essai(s) du worker.`
6. **Bouton Reprendre** (onglet **Contenus**) : pour un job distribué en échec dont la source est toujours sur le Dashboard, **Reprendre** supprime les anciens segments TikTok portant le préfixe `<id>-seg_`, efface les fichiers temporaires (`seg_*.ts`, `master.m3u8`, `enc.keyinfo`), génère une nouvelle clé AES, remet le job en file et remet `attempts` à zéro. Le prochain worker le reprend.
   - Si la source n'existe plus : `Impossible de reprendre : la vidéo source n'est plus disponible sur le serveur. Supprime ce contenu et renvoie la vidéo.` (HTTP 409).
   - Si le nettoyage TikTok échoue : `Impossible de reprendre : nettoyage TikTok impossible (...)` ou `Impossible de reprendre : suppression des anciens segments TikTok incomplète (...)` (HTTP 502).
   - **Reprendre** ne répare pas une vidéo invalide : si la source est illisible, le nouveau traitement échouera de nouveau. Pour changer de vidéo, supprime le contenu et renvoie la bonne vidéo.
7. Les vidéos déjà terminées, les comptes, les médias et les clés restent intacts sur le Dashboard. Un arrêt de worker ne fait perdre que le travail en cours du ou des jobs concernés, qui est repris ou remis en file.

> En cas de coupure de crédit Railway, le service est arrêté sans signal `SIGTERM`. C'est le même mécanisme : expiration du bail, remise en file, reprise quand un worker revient.

### Le Dashboard lui-même s'arrête

Le Dashboard est la source de vérité : sans lui, **plus rien ne tourne**.

- Un worker ne peut plus envoyer de heartbeat, réclamer de job, télécharger de source, envoyer sa progression ni finaliser. Il reste en vie et réessaie ; ses journaux affichent des avertissements espacés :
  `[worker] heartbeat : ...` et `[worker] file de jobs : ...` (au premier échec puis tous les 12 échecs).
- Aucun autre worker ne peut prendre le relais puisque la file est dans le Dashboard.
- Quand le Dashboard redémarre (avec son volume `/data`), `startWorkerManager` exécute `recoverDistributedJobs()` avant d'écouter :
  - un job **en cours** dont la source existe et dont les essais restent disponibles est remis en file ;
  - un job en cours sans source passe en échec (`Traitement interrompu par le redémarrage du serveur : la vidéo source est introuvable.`) ;
  - un job en cours ayant atteint le nombre maximal d'essais passe en échec (`Traitement interrompu par le redémarrage du serveur (worker « ... »). Échec après N essai(s) du worker.`) ;
  - un job **en attente** dont la source est prête reste en attente ; un job en attente dont l'écriture de la source n'était pas finie passe en échec avec `Envoi de la vidéo interrompu par le redémarrage du serveur : renvoie la vidéo.`
- Les workers se reconnectent automatiquement dès que le Dashboard répond. S'ils exécutaient encore un ancien job, leur prochaine requête reçoit `409` et ils arrêtent proprement ce job local.
- **Conseil** : garde le Dashboard sur un compte Railway avec un crédit sûr et ne le laisse pas s'endormir ou être suspendu. Un worker peut être sur n'importe quel compte Railway avec du crédit ; le Dashboard, lui, doit rester disponible pour que la file, les comptes, les clés et la lecture fonctionnent. Sans le volume `/data`, un redémarrage du Dashboard perd les sources en attente et les `enc.key`/`master.m3u8` des vidéos ; le volume est obligatoire sur Railway.

### La sauvegarde Dropbox ne remplace pas le Dashboard

- Dropbox sauvegarde l'état (comptes, médias, jobs, couvertures, configuration des workers avec les empreintes de jetons) et les archives des vidéos prêtes, pas les vidéos source en attente.
- La configuration des workers (`data/workers.json`) est dans `tkcdn-state.zip` (empreintes SHA-256 uniquement, aucun jeton en clair) et sauvegardée immédiatement à chaque changement. Un nouveau serveur sans données locales la restaure automatiquement au démarrage.
- Si Dropbox n'est pas configuré, ou si le Dashboard est restauré depuis une ancienne sauvegarde sans `workers.json`, les jetons dédiés sont perdus : recrée les workers ou mets à jour leurs jetons.

---

## 11. Espace disque et fichiers

### Sur le Dashboard

En mode distribué, **aucune vidéo source complète n'est stockée sur le Dashboard** : ni pour un lien (seule l'URL est dans `job.json`), ni pour un fichier envoyé (relais en flux navigateur → worker). Un fichier `source` ne peut exister que pour un ancien job ou le repli MP4 du mode direct.

Fichiers associés :

| Fichier | Rôle | Durée de vie |
|---|---|---|
| `<DATA_DIR>/outputs/<id>/source` | Absent en mode distribué (sauf reliquat d'un ancien job, nettoyé au redémarrage). Repli MP4 du mode direct uniquement | Supprimé après réussite ou échec |
| `<DATA_DIR>/outputs/<id>/enc.key` | Clé AES-128 du contenu | Reste sur le Dashboard |
| `<DATA_DIR>/outputs/<id>/job.json` | État du job, bail, segments, progression | Reste sur le Dashboard |
| `<DATA_DIR>/outputs/<id>/master.m3u8` | Playlist finale | Reste après réussite |
| `<DATA_DIR>/data/workers.json` | Hashs des jetons dédiés | Persistant (droits 600), sauvegardé dans `tkcdn-state.zip` sur Dropbox |

- **Contrôle avant upload distribué** : le serveur vérifie seulement l'espace de travail (2 segments estimés à 32 Mo + marge, soit environ **128 Mo**). La taille de la source n'est pas comptée puisqu'elle n'est jamais stockée sur le Dashboard.
- **Pendant un transfert relayé** : l'espace libre est vérifié tous les **8 Mo** transmis au worker ; si le disque passe sous le seuil de sécurité, l'envoi est arrêté proprement (HTTP 507 / message clair) au lieu de remplir le disque. La limite d'upload reste de **8 Go**.
- **Envoi refusé** : si aucun worker n'est joignable en mode distribué, l'envoi de fichier est refusé tout de suite (HTTP 503) avec un message clair ; aucun dossier n'est créé.
- **Messages d'erreur disque** (HTTP 507 ou message du job) :
  - `Espace disque insuffisant sur ce serveur pour préparer le traitement : X Mo libres, Y Mo nécessaires pour les fichiers de travail. Libère de l'espace puis réessaie.`
  - `Espace disque insuffisant sur le serveur pendant l'envoi : X Mo libres, Y Mo nécessaires pour protéger le serveur. L'envoi a été arrêté. Libère de l'espace puis renvoie la vidéo.`
  - `Espace disque insuffisant pendant la conversion : X Mo libres, Y Mo nécessaires pour les segments en cours. La conversion a été arrêtée. Libère de l'espace sur le serveur puis reprends le contenu.`
  - `Espace disque insuffisant sur le serveur : la vidéo n'a pas pu être traitée. Libère de l'espace puis réessaie.`
- **Après réussite** : `cleanupDoneFiles` supprime un éventuel `source`, les segments locaux, `enc.keyinfo` et les fichiers temporaires. Ne restent que `master.m3u8`, `enc.key` et `job.json`.
- **Après échec** : un lien distribué peut être repris (**Reprendre** remet le job en file avec la même URL). Un envoi de fichier en flux interrompu avant la fin des segments n'est pas conservé : il faut renvoyer la vidéo. Si **tous les segments ont déjà été envoyés** (échec pendant la finalisation, par exemple après une longue conversion), les segments TikTok sont conservés et **Reprendre** finalise le média sans renvoyer la vidéo : la playlist existante est gardée si elle est valide, sinon elle est reconstruite à partir des segments et de la durée connue. Les anciens jobs sont acceptés (segments au format `{ name }` ou sans `webUri`, liste complétée depuis la bibliothèque TikTok, jeton régénéré). Le bouton **Reprendre** reste visible sur toute carte en échec ; s'il est désactivé, la carte affiche ce qui manque (clé AES, segments, source de flux). Un ancien job avec `source` sur disque garde la source pour **Reprendre**.
- **Suppression d'un contenu** : dans **Contenus**, supprimer le contenu efface son dossier `outputs/<id>` et ses images TikTok préfixées par `<id>-seg_`.
- **Onglet Stockage du Dashboard (admin)** : `GET /api/storage` liste l'occupation du disque du Dashboard (restes de médias prêts ou en échec, orphelins, `tmp/`, données et clés) avec taille, utilité et caractère supprimable ; `POST /api/storage/cleanup` (confirmation dans l'interface) retire uniquement les restes supprimables de plus d'une heure. Cet onglet est **côté Dashboard uniquement** : il ne touche jamais au disque d'un worker, ne supprime ni média prêt, ni conversion en cours, ni clé (`enc.key`, jetons, `workers.json`, `media.json`). Aucune mise à jour du worker n'est nécessaire.
- **Nettoyage des anciens médias (bascule ad-site)** : la carte du même onglet Stockage (`GET /api/legacy-cleanup/inventory`, `GET /api/legacy-cleanup/state`, `POST /api/legacy-cleanup/start` avec `{ mode: "full" | "library", confirmation: "SUPPRIMER" }`) supprime les anciens contenus tk-cdn (segments de la bibliothèque TikTok classique), leurs images Business et leurs images correspondantes dans la Creative Library TikTok Ads (session Ads Manager, pagination lente et suppression par lots avec pause et nouvel essai sur 10009). Les contenus déjà en bundles ad-site, leurs images et les conversions en cours sont protégés. Le travail tourne sur le Dashboard ; aucune mise à jour du worker n'est nécessaire.
- **Sur Railway** : monte un volume sur `/data` et garde `DATA_DIR=/data`, comme pour le Dashboard (état, clés, playlists). La place nécessaire sur le Dashboard ne dépend plus de la taille des vidéos envoyées.

### Sur le worker

Le worker **stocke la source sur son propre disque** lorsqu'il en connaît la taille et que la place le permet : un envoi relayé depuis le navigateur est d'abord écrit dans `<DATA_DIR worker>/outputs/<id>/source` à la vitesse du réseau (jamais sur Wispbyte), pendant que FFmpeg lit ce fichier en cours d'écriture. Le téléchargement n'attend donc plus le rythme d'envoi TikTok et FFmpeg ne fait plus de pauses. Si la place manque ou si la taille est inconnue, le worker revient à l'ancien mode flux direct (`pipe:0`). Un lien distant écrit ses plages parallèles dans `source.part.*` (ou `source` pour le repli MP4 dont l'index `moov` est à la fin). En cas d'échec après réception complète, la source relayée est **conservée** dans le dossier du worker (`sourceRetained` dans `job.json`) et le job remis en file pour ce worker : **Reprendre** ou le nouvel essai automatique la réutilise sans renvoyer la vidéo. Elle est supprimée après réussite.

**Nettoyage automatique du disque du worker** : chaque heartbeat et chaque claim renvoient `keepJobs`, la liste des jobs que ce worker doit garder (jobs en cours et sources conservées pour **Reprendre**). À chaque heartbeat, le worker supprime les dossiers de `<DATA_DIR worker>/outputs/` absents de cette liste (job annulé, supprimé ou terminé, même si le worker était hors ligne au moment de la suppression), nettoie les dossiers conservés au repos pour ne laisser que `source` (segments `.ts`, morceaux `source.chunk.*`, `enc.key`, playlist retirés) et vide `<DATA_DIR worker>/tmp/` des fichiers portant l'identifiant d'un job non conservé ainsi que des restes de plus de 24 h. Aucun dossier n'est supprimé tant que le serveur n'a pas renvoyé la liste. Une mise à jour du worker (`tk update`) et du Dashboard est nécessaire.

```text
<DATA_DIR worker>/outputs/<id>/
  source        (envoi relayé en cours ou conservé pour Reprendre ; repli MP4 moov à la fin ; max 8 Go)
  source.chunk.* (morceaux Range en cours pour un lien distant : 8 Mo au plus, repris à l'octet après coupure, supprimés après lecture)
  source.part.* (plages parallèles du repli MP4 à index final : reprises à l'octet après coupure, supprimées après lecture)
  enc.key       (clé AES du job, écrite depuis keyHex)
  enc.keyinfo   (référence de clé pour FFmpeg)
  seg_*.ts      (un ou deux segments en cours : le pipeline met FFmpeg en pause quand 2 segments attendent)
  master.m3u8   (playlist produite par FFmpeg)
```

- **Avant de télécharger** : le serveur envoie la taille connue de la source (fichier, lien avec `Content-Length` ou taille envoyée par le navigateur) ; le worker vérifie l'espace libre pour l'espace de travail (≈ 128 Mo). L'espace nécessaire à la source complète n'est contrôlé (`checkSpoolDiskSpace(taille)`) que pour le repli MP4 ou le téléchargement par plages qui écrit des parties sur le worker. En flux direct, la source n'occupe pas le disque du worker.
- **Démarrage précoce de FFmpeg** : le worker lit les premiers octets pour reconnaître un MP4 (`ftyp`/`moov`/`mdat`). Si `moov` est avant `mdat` (Fast Start) ou pour un autre format lisible en pipe, FFmpeg démarre pendant l'envoi : sur `pipe:0` pour un petit fichier, ou sur le fichier en croissance. Au-delà de `WORKER_FULL_SPOOL_MB` (512 Mo par défaut), ou si `mdat` précède `moov`, le worker attend la réception complète sur son disque puis lance FFmpeg sur le fichier (`après réception complète sur le disque du worker`). La source est alors complète et conservée si FFmpeg échoue.
- **Mémoire FFmpeg** : les threads sont bornés par les limites réelles du conteneur (quota CPU et RAM cgroup, pas seulement les cœurs visibles) et x264 utilise un petit lookahead (`rc-lookahead=10:sync-lookahead=0`). Le worker journalise `[worker] ressources : ... thread(s) FFmpeg/x264` au démarrage. En cas de `SIGKILL`, le message indique un manque de mémoire du conteneur.
- **Copie sans perte ou conversion H.264 CRF 19 (même résolution)** : avant FFmpeg, le worker détecte le codec, le profil, la profondeur de bits, le sous-échantillonnage, la rotation et le codec audio (ffprobe s'il est disponible, sinon sortie texte de FFmpeg ; `FFPROBE_PATH` peut forcer le chemin de ffprobe). Une vidéo **H.264 8 bits 4:2:0 progressive** (Baseline/Main/High), sans rotation, avec des images clés assez rapprochées (écart ≤ 2× la durée de segment demandée, plafonné à 15 s, première image clé ≤ 1,5 s, et pas une seule image clé pour une vidéo plus longue que cette limite) est **copiée sans perte** (`-c:v copy`) et découpée en segments HLS d'environ 10 s ; l'audio **AAC-LC** (1 ou 2 canaux) est copié (`-c:a copy`), les autres sons (MP3, AC-3, E-AC-3, DTS, Opus, FLAC, HE-AAC, multicanal…) sont convertis en **AAC 192 kbit/s** (même quand la vidéo est copiée). Sont **convertis en H.264 CRF 19 à la résolution d'origine** (aucun redimensionnement, dimensions impaires ramenées au pair inférieur) : HEVC/H.265 (même Main, Main 10 ou HDR10), AV1, H.264 10 bits ou 4:2:2/4:4:4, vidéos entrelacées ou pivotées, images clés trop espacées ou non vérifiées. Limite honnête : le HLS MPEG-TS + hls.js ne lit pas HEVC/HDR10/AV1 de façon fiable dans tous les navigateurs (Safari lit HEVC, Chrome/Firefox non) ; ils restent donc convertis, ce qui ne rend rapide que les sources déjà H.264/AAC. Le preset x264 reste adapté aux cœurs (`superfast` sous 3,5 cœurs, `veryfast` au-delà). Les images clés sont vérifiées sur les fichiers ; pour un flux, le début (64 Ko à 8 Mo) est mémorisé dans un fichier temporaire le temps de sonder le format puis rejoué intégralement devant FFmpeg. Le résultat du job porte `encodeMode` (`copy`/`convert`), `encodeLabel`, `videoAction` et `audioAction`, affichés dans Status et Contenus. Une mise à jour du worker (`tk update` ou mise à jour depuis l'interface Workers) est nécessaire pour bénéficier de la copie sans perte.
- **Téléchargement en morceaux ordonnés** : pour un lien de fichier avec `Accept-Ranges: bytes`, une taille connue (≥ 32 Ko) et `WORKER_RANGE_CONNECTIONS > 1` (4 par défaut, 0 ou absent côté Dashboard = 4, 2 à 8), le worker découpe le fichier en morceaux de **8 Mo au plus** (petits morceaux pour un petit fichier) téléchargés par plusieurs requêtes `Range` en parallèle dans `source.chunk.N` sur son disque. FFmpeg lit les morceaux **dans l'ordre dès que le premier est prêt** et chaque morceau est supprimé après lecture ; au plus `2 × connexions` morceaux d'avance (8 minimum, **64 Mo au plus** sur disque) sont téléchargés. Chaque morceau vérifie `Content-Range`, la longueur et la taille finale ; une coupure est reprise à l'octet déjà reçu (3 essais, pause 0,8 s). Le journal affiche `[worker] téléchargement en morceaux : N connexion(s) Range, ...`. Si `Accept-Ranges` manque, si le serveur répond HTTP 200 en ignorant `Range`, ou si les requêtes `Range` échouent, le worker revient à une seule connexion. Pour le repli MP4 à index final, les plages parallèles remplissent un seul fichier `source` en parallèle (`source.part.*` pour le flux).
- **Durée inconnue d'un MP4 fragmenté** : si le `moov` ne donne aucune durée totale (`mvhd` à 0, sans `mehd`), FFmpeg sur un flux n'annonce que la durée du premier fragment (exemple mesuré : 10,43 s pour un film de 1 h 50). Le worker ignore cette valeur (journal `[worker] job <id> durée totale absente de l'en-tête (MP4 fragmenté) : progression d'après les octets de la source.`), calcule l'avancement sur les octets de la source reçus (`downloadReceived` / `downloadTotal`), n'affiche qu'un nombre de segments générés sans total (par exemple `17`, jamais `17 / 17`) et lit la durée finale dans la playlist.
- **Après le téléchargement** (repli ou fin de flux) : il contrôle la taille réelle reçue (plafond 8 Go, égalité exacte avec la taille annoncée) puis l'espace de travail restant. Un flux tronqué ou coupé échoue avec un message clair, même si FFmpeg a déjà commencé.
- **Progression** : pendant le flux ou le repli, le worker envoie `downloadReceived` et `downloadTotal` au serveur. Status et Convertir affichent les octets reçus, le pourcentage si la taille est connue et la vitesse (`Source téléchargée`). Pendant un envoi local relayé, la vitesse du relais dépend du débit montant du navigateur et de la bande passante du Dashboard ; le serveur utilise un tampon réseau de 512 Ko et ne stocke jamais la source.
- **Pendant FFmpeg** : il vérifie régulièrement que l'espace libre couvre `2 segments (au moins 32 Mo chacun, ou la taille réelle observée) + réserve de 32 Mo`, sans compter une deuxième fois la source déjà présente. En pratique, prévois au minimum **taille de la source + 150 Mo**, et davantage si les segments sont volumineux. En cas de manque de place, FFmpeg est arrêté proprement avec un message disque.
- **Limites** : vidéo source plafonnée à **8 Go** ; téléchargement d'un lien limité à **2 heures** par tentative (`WORKER_SOURCE_TIMEOUT_MS`) ; flux relayé interrompu seulement après **10 minutes sans aucune donnée** (le worker garde la connexion source ouverte jusqu'à la fin de la finalisation). La source relayée n'est conservée que si l'envoi est terminé (taille complète), si le disque du worker a la place pour la source et les segments, et elle n'est réutilisable que par le worker qui la détient.
- **Nettoyage** : le dossier du job est supprimé après réussite, après échec signalé (sauf source relayée conservée pour Reprendre), ou après perte du bail. Il est aussi nettoyé au début du job suivant. Après un crash brutal répété, des dossiers `outputs/<uuid>` peuvent rester dans le `DATA_DIR` du worker : tu peux les supprimer à la main quand aucun job de ce worker ne tourne.
- **Sur Railway** : l'image Docker définit `DATA_DIR=/data`. Sans volume, `/data` est sur le disque éphémère du conteneur. Vérifie que ce disque peut contenir ta plus grosse source + la marge. Un volume n'est pas obligatoire, mais il peut être utile si le disque temporaire est trop petit.
- **En local** : par défaut `os.tmpdir()/tkcdn-worker` (par exemple `%TEMP%\tkcdn-worker` sous Windows, `/tmp/tkcdn-worker` sous Linux). Définis `DATA_DIR` vers un disque avec assez de place si besoin.

---

## 12. Dépannage complet

| Symptôme | Cause probable | À vérifier / corriger | Message ou code exact |
|---|---|---|---|
| Le worker ne démarre pas et s'arrête tout de suite | Variables obligatoires manquantes | Renseigner `WORKER_SERVER_URL` et `WORKER_TOKEN` sur le service worker | `Démarrage refusé : WORKER_SERVER_URL et WORKER_TOKEN sont obligatoires pour lancer un worker FFmpeg.` |
| Le worker s'arrête au démarrage | URL mal formée | Vérifier qu'il n'y a pas d'espace, de faute de frappe ou de caractère interdit ; ne pas mettre `/api` ni `/login` | `Démarrage refusé : WORKER_SERVER_URL n'est pas une adresse valide.` |
| Le worker ignore le `.env` et utilise une autre URL ou un autre nom | `.env` absent du dossier de `worker.js`, ou variable déjà définie dans l'environnement (shell, service, Railway) qui reste prioritaire | Vérifier que `.env` est dans le dossier qui contient `worker.js` ; lancer `printenv WORKER_SERVER_URL WORKER_NAME` et retirer les variables du shell ou du service ; vérifier que la box exécute le code corrigé (`tk update` après redéploiement du Dashboard, journal `[worker] fichier .env chargé depuis ...`) | `[worker] fichier .env chargé depuis /chemin/.env (N variable(s)).` (absent si le fichier n'est pas trouvé ni lu) |
| Le worker s'arrête au démarrage | HTTP au lieu de HTTPS vers un serveur distant | Mettre l'URL publique `https://...` du Dashboard ; `http://localhost` est accepté uniquement en local | `Démarrage refusé : WORKER_SERVER_URL doit utiliser HTTPS (HTTP est accepté uniquement vers localhost). Le jeton worker et la clé AES ne doivent pas circuler en clair.` |
| Le worker s'arrête peu après `prêt` avec `HTTP 401` | Jeton faux, révoqué, ou recopié avec des guillemets/espaces | Recopier le jeton exact depuis Railway, recréer le worker dans **Workers** si le jeton est perdu, redéployer | `[worker] Jeton refusé par le serveur (HTTP 401). Vérifie WORKER_TOKEN (ou recrée le worker dans l'interface admin). Arrêt du worker.` |
| Le worker boucle sur des erreurs `HTTP 429` | Trop d'échecs d'authentification depuis la même IP (30 en 15 min) | Corriger le jeton puis attendre 10 minutes, ou redéployer depuis une autre IP | Serveur : `Trop de tentatives d'authentification worker. Réessaie plus tard.` Worker : `[worker] heartbeat : ...` / `[worker] file de jobs : ...` |
| Le worker écrit `prêt` mais reste **Hors ligne** ou n'apparaît pas | Mauvaise URL (autre site, page d'erreur), Dashboard endormi/arrêté, chemin incorrect, healthcheck Railway qui redémarre le worker | Ouvrir `WORKER_SERVER_URL/login` dans un navigateur : la page doit exister. Vérifier que le service worker ne redémarre pas en boucle. Vérifier le **Custom Start Command** = `node worker.js` et retirer le **Healthcheck Path** `/login` sur le service worker. Vérifier que le Dashboard a un domaine HTTPS actif. | Worker : `[worker] heartbeat : ...`, `[worker] file de jobs : ...`. S'il n'apparaît pas du tout : soit le jeton est refusé (`401`), soit c'est un worker à jeton partagé qui n'a encore jamais envoyé de heartbeat. |
| Un worker dédié apparaît **Hors ligne** immédiatement après sa création | Normal avant la première connexion | Lancer le worker avec les quatre variables ; il passera **Disponible** au premier heartbeat (attendre quelques secondes) | Aucune erreur : c'est l'état initial. |
| Le worker passe **Hors ligne** après quelques minutes de fonctionnement | Processus arrêté, crash, redéploiement, crédit Railway coupé, réseau | Regarder les logs du service worker ; vérifier qu'il tourne et que le disque n'est pas plein ; relancer | Worker arrêté : `[worker] arrêt (SIGTERM).` ou `SIGINT`. Crash FFmpeg/disque : message dans les logs et dans le job. |
| Deux workers avec un **jeton partagé** se comportent comme un seul | Même `WORKER_NAME` sur les deux, ou même jeton partagé sans nom distinct | Donner un `WORKER_NAME` unique à chaque worker ; ou créer un jeton dédié par worker dans **Workers** | Dans **Workers**, une seule carte peut regrouper les deux ; la capacité et les jobs sont partagés par identité `env-...`. |
| Création de worker refusée | Nom vide ou déjà utilisé | Choisir un autre nom | `Le nom du worker est obligatoire.` (400) ou `Un worker porte déjà ce nom.` (409) |
| Le worker a perdu le jeton (fenêtre fermée) | Le jeton n'est affiché qu'une fois | Révoquer le worker dans **Workers** et en créer un nouveau, puis mettre à jour `WORKER_TOKEN` sur le worker | — |
| FFmpeg introuvable | `npm install` absent/incomplet, `FFMPEG_PATH` vide avec `ffmpeg-static` cassé, ou FFmpeg système non référencé | Lancer `npm install` ; ou définir `FFMPEG_PATH` vers le chemin absolu du binaire. Sur Railway avec le `Dockerfile` fourni, vérifier le builder Docker (pas Nixpacks sans FFmpeg). | `FFmpeg est introuvable. Lancez \`npm install\` ou définissez FFMPEG_PATH.` |
| Job bloqué sur « En attente d'un worker » | Mode distribué actif mais aucun worker disponible : tous hors ligne, `WORKER_LOCAL=0`, ou tous les workers sont saturés | Vérifier dans **Workers** : workers en ligne, statut, `X / Y jobs simultanés`, compteur `En attente`. Démarrer un worker ou augmenter sa capacité (ou remettre `WORKER_LOCAL=1`). Si Status affiche `Téléchargement du lien`, ce n'est pas un problème de worker : le serveur télécharge encore la source depuis le lien. | Status : étape `En attente d'un worker`, texte `La vidéo est en file : un worker FFmpeg disponible va la prendre en charge` ; compteur `En attente` > 0. |
| Lien bloqué sur « Téléchargement du lien » ou en échec | Le site source n'envoie plus de données (abandon après 60 s sans données), dépasse le délai total (2 h), coupe la connexion ou envoie moins d'octets que le `Content-Length` annoncé | Vérifier les journaux du Dashboard (`[lien]`, `[job <id>] téléchargement du lien ...`) et réessayer avec un lien direct ; régler `REMOTE_IDLE_TIMEOUT_MS` / `REMOTE_TOTAL_TIMEOUT_MS` si besoin. | Status : étape `Téléchargement du lien`, puis échec avec `Le lien source n'envoie plus de données...`, `fichier tronqué` ou `la connexion au lien source a été coupée...`. |
| Un worker reste disponible mais ne reçoit aucun job | Un worker mieux classé dans l'ordre de priorité est en ligne, sous sa capacité et pas en attente de mise à jour : le job lui est réservé | Vérifier le badge **Préféré** / **Priorité N** dans **Workers** ; monter le worker voulu ou le désigner **Préféré**. Si le worker préféré est soupçonné de ne plus prendre de jobs, vérifier son heartbeat ou l'arrêter pour que le repli s'active. | `GET /api/workers` : `preferredWorkerId`, `priority` ; claim du worker moins prioritaire renvoie `job: null`. |
| L'ordre de priorité a disparu après un redéploiement | `workers.json` absent localement et Dropbox non configuré, ou ancienne sauvegarde `tkcdn-state.zip` sans `priority` | Configurer Dropbox et vérifier `workers.json` dans `tkcdn-state.zip`, ou refaire l'ordre dans **Workers** (enregistré immédiatement dans `workers.json` et sauvegardé sur Dropbox). | — |
| Job bloqué et le worker local est **Désactivé** | `WORKER_LOCAL=0` sur le Dashboard | Si tu veux que le serveur principal participe, mettre `WORKER_LOCAL=1` et redéployer. Si tu veux uniquement des workers externes, démarrer un worker externe. | Carte worker local : statut **Désactivé** ; `WORKER_LOCAL=0` |
| Le worker local prend les jobs alors que tu voulais seulement les workers externes | `WORKER_LOCAL=1` (défaut) et `WORKER_DISTRIBUTED=on` | Mettre `WORKER_LOCAL=0` et redéployer le Dashboard | Carte **Serveur principal** / **Ce serveur** |
| Le job reste attribué à un worker arrêté et ne revient pas tout de suite | Le bail n'est pas encore expiré ; l'interface garde le worker en ligne jusqu'à la fenêtre de détection | Attendre `WORKER_LEASE_SECONDS` (180 s par défaut) + environ 1 s. Pour tester plus vite, baisser `WORKER_LEASE_SECONDS` sur le Dashboard (minimum 2) et redéployer. Ne pas supprimer le job pendant ce temps. | Log Dashboard après expiration : `[workers <id>] remis en file (essai 1/3) : Le worker « ... » ne répond plus (délai de 180 s dépassé).` |
| Le job passe en **Échec** à 95 % avec tous les segments envoyés (y compris un ancien job créé avant le correctif) | Échec pendant la finalisation (réponse du serveur, playlist, Dropbox) après une longue conversion | Les segments sont conservés : cliquer sur **Reprendre** dans **Contenus** pour finaliser sans renvoyer la vidéo. Les anciens `job.json` (segments `{ name }` sans `webUri`, liste complétée depuis la bibliothèque TikTok, jeton régénéré) sont repris. Si le bouton est désactivé, la carte indique la raison (clé AES absente, segments manquants, flux non conservé). Vérifier les logs worker et l'espace disque. | `Échec en finalisation` ; `… Les N/N segments déjà envoyés sont conservés : utilise « Reprendre » pour finaliser sans renvoyer la vidéo.` ; `Reprise impossible : la clé AES (enc.key) est absente…` ; `Reprise impossible : il manque X segment(s) sur N…` |
| Le job passe en **Échec** après plusieurs essais | Le worker s'arrête ou perd le bail à répétition, ou la source est introuvable | Vérifier les logs worker, le disque, la stabilité du service. Si la source existe, cliquer sur **Reprendre** dans **Contenus**. | `Échec après N essai(s) du worker.` ou `La vidéo source est introuvable sur le serveur.` |
| Envoi relayé très lent ou FFmpeg qui semble faire des pauses | La source est relue au rythme de l'envoi TikTok (2 segments en attente côté Dashboard, vieux worker sans stockage disque) ou le disque du worker n'a pas la place de stocker la source | Mettre à jour le worker (`tk update`), vérifier que le worker a la place pour la vidéo + 150 Mo ; en cas de reprise, le journal du worker affiche `reprise depuis la vidéo conservée sur le worker`. Monter `WORKER_LOCAL_SEGMENTS` (4 → 6 ou 8) sur le worker et `WORKER_RANGE_CONNECTIONS` sur le Dashboard pour un lien | Status : `Source téléchargée` avec débit ; job `Échec …` avec compteur `X / N segments envoyés` |
| **Reprendre** refuse le job | Envoi en flux interrompu avant la fin des segments, source supprimée, segment sans image TikTok, job déjà actif, ou nettoyage TikTok impossible | Lire le bloc **Diagnostic** de la carte en échec (phase, segments envoyés / attendus, raison, action). Si tous les segments sont envoyés (échec tardif), **Reprendre** finalise directement le média. Pour un envoi relayé, la source conservée sur le worker est réutilisée automatiquement. Pour un flux incomplet sans source conservée, renvoyer la vidéo. Vérifier `<DATA_DIR>/outputs/<id>/job.json` (`sourceMode`, `segmentsTotal`, `segments`, `sourceRetained`) | `Impossible de reprendre : il manque X segment(s) sur N (ou leur image TikTok) et la vidéo envoyée en flux n'est pas conservée sur le serveur. Renvoie la vidéo pour recommencer.` (409) ; `Impossible de reprendre : la vidéo source n'est plus disponible sur le serveur. Supprime ce contenu et renvoie la vidéo.` (409) ; `Conversion déjà en cours pour ce contenu.` (409) |
| Message `409` dans les logs du worker | Le bail a expiré, le job a été repris par un autre worker, ou le job a été révoqué/remis en file | Normal après une coupure ou une révocation : le worker arrête son job local. Vérifier qu'un autre worker termine le job. S'il n'y en a pas, attendre la reprise ou **Reprendre**. | `Réservation invalide : ce traitement appartient à un autre worker ou a été repris.`, `Réservation expirée.`, `Ce traitement n'est plus actif.` |
| Conversion très lente (≈ 0,2–0,3×) sur un lien de plusieurs Go | Source **4K HEVC 10 bits** (HDR10) : le décodage seul consomme déjà plus d'un cœur en temps réel (mesuré sur 2 cœurs : décodage 4K HEVC 10 bits + réduction ≈ 1,30×, soit ~1,5 cœur par seconde de vidéo) ; s'y ajoutent l'encodage H.264 et les pauses d'envoi TikTok. Ancien worker : sortie 4K ou une seule connexion Range | Mettre à jour le Dashboard puis `tk update` sur le worker : les vidéos déjà H.264 8 bits 4:2:0 + AAC-LC sont désormais **copiées sans perte** (très rapide) ; les autres restent converties en H.264 CRF 19 à leur résolution d'origine, sans réduction 720p/1080p, donc un film 4K HEVC 10 bits reste lent (décodage 4K + encodage 4K sur 1,25 cœur). Vérifier dans les journaux `[worker] job <id> : Copié sans perte ...` ou `Converti en H.264 (CRF 19) ...`, et `[worker] téléchargement en morceaux : 4 connexion(s) Range` | Status : `Source téléchargée` avec débit, pourcentage et temps restant cohérents ; job `Conversion en cours` avec libellé « Copié sans perte » ou « Converti » |
| `FFmpeg a été arrêté (SIGKILL)` sur un gros fichier | Mémoire du conteneur insuffisante (OOM) : FFmpeg/x264 dépassait la RAM allouée, souvent à cause du nombre de cœurs visibles supérieur au quota | Mettre à jour le worker (`tk update`) : threads bornés par les limites du conteneur et x264 économe. Vérifier la ligne `[worker] ressources : ...` dans les logs. Si le message persiste, réduire la résolution avant l'envoi (1080p), découper le film, ou augmenter la RAM du worker. Le disque n'est pas en cause en dessous de 8 Go | `FFmpeg a été arrêté (SIGKILL) : le worker a manqué de mémoire (limite du conteneur).` Si la source complète est sur le worker : `La vidéo est conservée sur le worker « ... » : utilise « Reprendre »...` |
| Le worker reçoit `403` | Mauvais type d'authentification ou route admin appelée sans session | Le worker doit utiliser uniquement `Authorization: Bearer <WORKER_TOKEN>` sur `/api/workers/...` ; ne pas utiliser une session utilisateur | `Jeton refusé par le serveur (HTTP 403).` |
| Le worker télécharge la source mais échoue | Lien interrompu, serveur lourd, source trop grosse, délai dépassé | Vérifier la connexion worker → Dashboard, la taille de la vidéo (max 8 Go) et que le Dashboard n'est pas redémarré pendant le téléchargement (lien : délai max 2 h par tentative ; fichier relayé : 10 min sans aucune donnée) | `Téléchargement de la vidéo source interrompu : aucune donnée reçue depuis 10 minutes.`, `Téléchargement de la vidéo source impossible (HTTP ...).`, `La vidéo source dépasse la limite de 8 Go.`, `La vidéo source téléchargée est vide.`, `Vidéo source introuvable sur le serveur.` |
| Le job échoue côté FFmpeg | Vidéo invalide, format non pris en charge, disque plein | Vérifier le message dans **Status/Contenus** et les logs worker ; libérer du disque ; réencoder la vidéo si elle est illisible | `Fichier illisible : ce n'est pas une vidéo valide, ou le format n'est pas pris en charge.`, `Espace disque insuffisant...`, `FFmpeg n'a produit aucun segment.`, `FFmpeg ne répond plus : le traitement a été arrêté après 5 minutes sans activité.` |
| Lien HLS en `.ts` : `FFmpeg a été arrêté (SIGSEGV)` | Ancien worker avec le binaire `ffmpeg-static` Linux (build statique 7.0.2) qui plante sur les segments MPEG-TS | Mettre à jour le worker (`tk update` ou redéploiement du paquet) : `lib/ffmpeg.js` définit `GCONV_PATH` pour ce binaire et supprime le plantage. Le journal du worker montre la commande `ffmpeg ...` puis `[worker] job <id> en échec : FFmpeg a été arrêté (SIGSEGV).` | `FFmpeg a été arrêté (SIGSEGV).` |
| Message TikTok non configuré | Le Dashboard n'a pas `TIKTOK_ORG_ID` / `TIKTOK_COOKIE` | Configurer TikTok sur le Dashboard puis redéployer. Un upload est refusé en 503 si le Dashboard n'est pas configuré, même si le worker a sa propre configuration TikTok | Upload refusé (503) : `TikTok n'est pas configuré. Renseignez TIKTOK_ORG_ID et TIKTOK_COOKIE (variables d'environnement ou fichier .env), puis relancez le serveur.` Job worker : `TikTok n'est pas configuré : renseigne TIKTOK_ORG_ID et TIKTOK_COOKIE sur le serveur (ou sur le worker).` |
| Le mode distribué ne s'active pas après modification des variables | Variables Railway non redéployées, ou valeur mal orthographiée | Modifier les variables puis **redéployer** le service Dashboard. Vérifier la valeur exacte (`on`, `off`, `auto`). Une valeur inconnue retombe sur `auto`. | Au démarrage avec `on` : `File distribuée active (WORKER_DISTRIBUTED=on), worker local activé.` (ou `désactivé.`) ; bandeau **Workers** = **File distribuée** |
| Le worker est sur Railway mais ne se connecte jamais | Healthcheck `/login` du `railway.json` qui échoue, commande de démarrage restée `node server.js`, ou URL privée HTTP | Sur le service worker : commande `node worker.js`, healthcheck retiré/vide, URL publique `https://...`, pas de domaine nécessaire | Logs Railway : redémarrages en boucle ou `Démarrage refusé...` ; sinon `[worker] heartbeat : ...` |
| Le nom du worker s'affiche avec des guillemets | Copie littérale de `WORKER_NAME="Mon worker"` dans le champ Railway | Saisir `Mon worker` sans guillemets dans Railway. Dans un `.env`, les guillemets sont normaux. | — |
| Les logs du worker sont vides ou incomplets | Mauvais service ouvert dans Railway, ou processus qui redémarre | Ouvrir les logs du **service worker** (pas du Dashboard) et vérifier l'heure et le redéploiement en cours | — |
| Une mise à jour du dépôt interrompt un job worker | Le service worker redéploie automatiquement sur nouveau commit | C'est prévu : le job est remis en file à l'expiration du bail. Éviter les redéploiements en pleine conversion, ou désactiver le déploiement automatique du worker. | Log Dashboard : `[workers <id>] remis en file (...)` |
| Boutons **Tout envoyer** / **Tout récupérer** : « Dropbox n'est pas configuré sur le serveur » | Variables Dropbox absentes sur le Dashboard | Ajouter `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` et `DROPBOX_REFRESH_TOKEN`, puis redéployer le Dashboard | Message affiché dans la carte **Sauvegarde Dropbox** ; l'API renvoie `503` |
| Après restauration du Dashboard, tous les workers reçoivent `401` | `data/workers.json` absent localement et non restauré : Dropbox non configuré, ancienne sauvegarde `tkcdn-state.zip` sans `workers.json`, ou fichier `workers.json` local vide | Vérifier que Dropbox est configuré et que `/tk-cdn/tkcdn-state.zip` contient `workers.json` (journal : `[dropbox] configuration des workers restaurée depuis tkcdn-state.zip`). Lancer une sauvegarde manuelle (`POST /api/dropbox/backup`) après avoir recréé les workers, ou cliquer **Récupérer depuis Dropbox**. En dernier recours, recréer les workers dans **Workers** et mettre à jour `WORKER_TOKEN` sur chaque worker. | `Jeton refusé par le serveur (HTTP 401)...` |

### Où regarder les journaux

- **Dashboard (Railway : service principal)** : démarrage, mode distribué, avertissements de jeton court, remises en file `[workers <id>] remis en file (...)`, erreurs de finalisation `[workers complete ...]`, erreurs serveur. Pour un ajout par lien : `[lien] ouverture du lien : <URL sans paramètres>`, `[job <id>] téléchargement du lien démarré`, progression (`[job <id>] téléchargement du lien : 42 % — ... Mo / ... Mo (.../s, reste ~...)`), puis `terminé` ou `échoué`. Les jobs en échec et leur message sont aussi visibles dans **Status** et **Contenus**, et dans `outputs/<id>/job.json`.
- **Worker (Railway : service worker, ou terminal local)** : `Worker FFmpeg « ... » prêt...`, `[worker] job ... pris en charge`, `[worker] job ... terminé`, `[worker] job ... en échec : <message>`, `[worker] heartbeat : ...`, `[worker] file de jobs : ...`, `[worker] arrêt (SIGTERM/SIGINT).`, et les refus d'authentification.
- **Interface admin** : onglet **Workers** pour l'état des workers et de la file ; onglet **Status** pour l'étape, le worker assigné, le pourcentage et l'erreur ; onglet **Contenus** pour le bouton **Reprendre** et l'état Dropbox.

---

## 13. Checklist finale

Coche chaque ligne avant de considérer l'installation terminée.

### Dashboard

- [ ] Le Dashboard tourne sur le dernier `main` et la page `/login` répond en HTTPS.
- [ ] Un volume est monté sur `/data` avec `DATA_DIR=/data` (obligatoire sur Railway).
- [ ] Le mode est choisi et appliqué :
  - [ ] tout-en-un : `WORKER_DISTRIBUTED=auto`, `WORKER_LOCAL=1` ;
  - [ ] workers externes uniquement : `WORKER_DISTRIBUTED=on`, `WORKER_LOCAL=0`.
- [ ] Les variables du Dashboard ont été enregistrées **puis redéployées** (un simple changement d'environnement sans redéploiement ne s'applique pas).
- [ ] `TIKTOK_ORG_ID` et `TIKTOK_COOKIE` sont valides sur le Dashboard.
- [ ] `ADMIN_USER` / `ADMIN_PASSWORD` sont solides et ne sont **pas** sur le worker.
- [ ] Si un `WORKER_TOKEN` partagé est utilisé : il fait au moins 24 caractères (idéalement 32 octets aléatoires) et aucun avertissement de jeton court n'apparaît au démarrage.
- [ ] Le port brut du Dashboard n'est pas exposé hors du proxy HTTPS Railway.
- [ ] Si Dropbox est configuré : `/tk-cdn/tkcdn-state.zip` contient `workers.json` (empreintes seulement) après création ou modification d'un worker, et un redémarrage sans `workers.json` local le restaure automatiquement.

### Worker(s)

- [ ] Un worker par service a été créé dans **Workers** avec un nom unique et une capacité entre 1 et 8 (ou jeton partagé avec un `WORKER_NAME` unique par worker).
- [ ] Le jeton dédié a été copié à la création (affiché une seule fois) et stocké dans les variables Railway ou un gestionnaire de secrets, pas dans un dépôt.
- [ ] Le service worker utilise le même dépôt/image Docker (FFmpeg inclus) avec la commande de démarrage `node worker.js`.
- [ ] Le healthcheck `/login` est retiré/désactivé sur le service worker (pas de redémarrage en boucle).
- [ ] Aucun domaine public ni volume n'est requis pour le worker (ou volume seulement si le disque temporaire est trop petit).
- [ ] Les quatre variables sont présentes sur le worker : `WORKER_SERVER_URL` (HTTPS public, pas `.railway.internal`), `WORKER_TOKEN`, `WORKER_NAME`, `WORKER_CONCURRENCY`.
- [ ] Aucun secret Dropbox ni identifiant admin n'est présent sur le worker.
- [ ] En local : Node.js 20+ et `npm install` sont OK ; FFmpeg est trouvé (soit `ffmpeg-static`, soit `FFMPEG_PATH` vers le chemin absolu). Le teste `ffmpeg -version` dans le `PATH` ne suffit pas sans `FFMPEG_PATH`.
- [ ] Les logs du worker affichent `Worker FFmpeg « ... » prêt : serveur https://..., N job(s) simultané(s).` et le worker ne redémarre pas en boucle.

### Vérifications fonctionnelles

- [ ] Le worker apparaît **Disponible** dans **Workers** avec **Dernier contact** récent.
- [ ] Un upload en mode distribué affiche **En attente d'un worker** dans **Status** s'il attend un worker, puis `Worker : <nom>` et un pourcentage qui avance (un worker disponible peut prendre le job en quelques secondes).
- [ ] La conversion se termine en **Terminé**, la carte du worker redevient **Disponible**, et la vidéo se lit normalement (player privé et, si utilisé, lien public).
- [ ] En mode distribué, aucun fichier `<DATA_DIR>/outputs/<id>/source` n'est créé sur le Dashboard (lien : URL seule ; fichier : relais en flux) ; le dossier du job disparaît sur le worker.
- [ ] Un arrêt volontaire du worker en plein job : après expiration du bail (`WORKER_LEASE_SECONDS`, 180 s par défaut), un job avec source disponible (lien ou ancien fichier sur disque) est remis en file et terminé par un autre worker ; un envoi en flux interrompu échoue avec un message clair demandant de renvoyer la vidéo.
- [ ] Un job lien en échec propose **Reprendre** dans **Contenus** (même URL remise en file). Un envoi de fichier en flux en échec demande de renvoyer la vidéo.
- [ ] Les journaux du Dashboard et du worker ne contiennent ni `WORKER_TOKEN`, ni cookie TikTok, ni clé AES en clair.
- [ ] Tu as testé qu'un worker révoqué reçoit `401` et s'arrête.
- [ ] Tu sais que si le Dashboard s'arrête, plus rien ne tourne, et tu le gardes sur un compte Railway avec un crédit sûr.
- [ ] Le disque du Dashboard n'a plus besoin de la taille des vidéos sources (seulement ~128 Mo de travail par job) ; prévois la place de la plus grosse vidéo **sur le worker**, qui télécharge la source pour FFmpeg.

---

## 14. Exemples complets prêts à copier

Remplace tous les `<...>` par tes valeurs. Ne copie jamais un vrai jeton dans un document public.

### 14.1 Dashboard — workers externes uniquement (recommandé pour déléguer)

Variables à mettre sur le **service Dashboard** (Railway ou `.env` local) :

```env
ADMIN_USER=admin
ADMIN_PASSWORD=<mot_de_passe_admin_solide>
SESSION_SECRET=<openssl_rand_hex_32>
TIKTOK_ORG_ID=<ton_org_id>
TIKTOK_COOKIE=<ton_cookie_tiktok>
# Facultatif si TikTok fournit un jeton CSRF séparé
TIKTOK_CSRF_TOKEN=
# Facultatif : sauvegarde Dropbox
DROPBOX_APP_KEY=<ta_cle>
DROPBOX_APP_SECRET=<ton_secret>
DROPBOX_REFRESH_TOKEN=<ton_refresh_token>

DATA_DIR=/data
WORKER_DISTRIBUTED=on
WORKER_LOCAL=0
WORKER_LEASE_SECONDS=180
WORKER_MAX_ATTEMPTS=3
```

- Sur Railway, saisis chaque valeur sans guillemets dans l'onglet Variables.
- Sur Railway, ne mets pas `PORT` : Railway le fournit. En local, `PORT=3000` par défaut.
- `WORKER_TOKEN` n'est **pas** nécessaire sur le Dashboard si tu utilises uniquement des jetons dédiés créés dans **Workers**.

### 14.2 Dashboard — tout-en-un avec worker local de secours

```env
ADMIN_USER=admin
ADMIN_PASSWORD=<mot_de_passe_admin_solide>
SESSION_SECRET=<openssl_rand_hex_32>
TIKTOK_ORG_ID=<ton_org_id>
TIKTOK_COOKIE=<ton_cookie_tiktok>

DATA_DIR=/data
WORKER_DISTRIBUTED=auto
WORKER_LOCAL=1
WORKER_NAME=Serveur principal
WORKER_CONCURRENCY=1
WORKER_LEASE_SECONDS=180
WORKER_MAX_ATTEMPTS=3
```

Avec ce réglage, le Dashboard convertit en direct tant qu'aucun worker externe n'est connecté, puis met les nouveaux jobs en file dès qu'un worker externe apparaît. Le worker local peut aussi dépanner la file.

### 14.3 Worker sur Railway — variables du service worker

À mettre dans l'onglet **Variables** du service worker Railway (valeurs sans guillemets, même si le nom contient des espaces) :

```text
WORKER_SERVER_URL=https://tk-cdn-production.up.railway.app
WORKER_TOKEN=<jeton_cree_dans_Workers>
WORKER_NAME=Worker Railway 1
WORKER_CONCURRENCY=1
```

Optionnel :

```text
WORKER_POLL_MS=60000
WORKER_HEARTBEAT_MS=60000
DATA_DIR=/data
```

Rappels pour ce service :

- commande de démarrage : `node worker.js` ;
- healthcheck : retirer/vider le chemin `/login` hérité de `railway.json` ;
- pas de domaine public, pas de volume obligatoire ;
- ne pas mettre `ADMIN_*`, `DROPBOX_*`, `PORT`, `WORKER_DISTRIBUTED`, `WORKER_LOCAL`, `WORKER_LEASE_SECONDS`, `WORKER_MAX_ATTEMPTS`.

### 14.4 Worker local — fichier `.env`

À placer dans le dossier du worker (à la racine d'une copie locale du projet, fichier `.env`, ignoré par Git) :

```env
WORKER_SERVER_URL=https://tk-cdn-production.up.railway.app
WORKER_TOKEN=<jeton_cree_dans_Workers>
WORKER_NAME="Mon PC"
WORKER_CONCURRENCY=1
```

Puis lancer (le `.env` est lu automatiquement, sans `--env-file` ni `export`) :

```bash
npm install
node worker.js
```

Vérifier au démarrage la ligne `[worker] fichier .env chargé depuis /chemin/.env (4 variable(s)).` puis `Worker FFmpeg « Mon PC » prêt ... : serveur https://tk-cdn-production.up.railway.app`. Si le shell ou le service définit déjà `WORKER_SERVER_URL` ou `WORKER_TOKEN`, ces valeurs restent prioritaires : les retirer (`unset WORKER_SERVER_URL`) ou corriger le service.

### 14.5 Worker local — PowerShell Windows

```powershell
Set-Location C:\chemin\vers\tk-cdn
npm install
$env:WORKER_SERVER_URL = "https://tk-cdn-production.up.railway.app"
$env:WORKER_TOKEN = "<jeton_cree_dans_Workers>"
$env:WORKER_NAME = "Mon PC"
$env:WORKER_CONCURRENCY = "1"
# Facultatif si besoin :
# $env:DATA_DIR = "D:\tkcdn-worker"
# $env:FFMPEG_PATH = (Get-Command ffmpeg).Source
npm run worker
```

### 14.6 Worker local — Linux/macOS

```bash
cd ~/tk-cdn
npm install
export WORKER_SERVER_URL="https://tk-cdn-production.up.railway.app"
export WORKER_TOKEN="<jeton_cree_dans_Workers>"
export WORKER_NAME="Mon Mac"
export WORKER_CONCURRENCY=1
# Facultatif si besoin :
# export DATA_DIR="$HOME/tkcdn-worker"
# export FFMPEG_PATH="$(command -v ffmpeg)"
npm run worker
```

### 14.7 Commande Docker équivalente (worker)

Si tu préfères lancer l'image Docker du projet directement comme worker :

```bash
docker build -t tk-cdn .
docker run --rm \
  -e WORKER_SERVER_URL=https://tk-cdn-production.up.railway.app \
  -e WORKER_TOKEN=<jeton_cree_dans_Workers> \
  -e WORKER_NAME="Worker Docker" \
  -e WORKER_CONCURRENCY=1 \
  -v tkcdn-worker-data:/data \
  tk-cdn node worker.js
```

L'image contient déjà FFmpeg (`/usr/bin/ffmpeg`) et `DATA_DIR=/data`. Le volume `tkcdn-worker-data` est facultatif : il évite de perdre le dossier de travail en cas d'arrêt, mais le worker nettoie ses jobs terminés.

---

**En cas de doute** : ouvre l'onglet **Workers** (état des workers et de la file), puis **Status** (étape, worker assigné, pourcentage), puis les **Logs** du service worker. Ces trois endroits suffisent à identifier presque tous les problèmes.
