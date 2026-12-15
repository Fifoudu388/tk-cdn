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

Le cookie se copie depuis une session connectée sur business.tiktok.com (outils de développement → onglet Réseau → en-tête `Cookie`). Le jeton CSRF est extrait du cookie `csrftoken` s'il n'est pas renseigné. L'`org_id` est l'identifiant du Business Center (pas celui du compte annonceur).

## Fonctionnement

1. **Conversion** (`lib/pipeline.js`, `lib/ffmpeg.js`) : FFmpeg encode la vidéo en H.264 + AAC, la découpe en segments `.ts` et chiffre chaque segment en AES-128. Une clé aléatoire est créée par vidéo.
2. **Camouflage** (`lib/png.js`) : chaque segment `.ts` est écrit dans les pixels d'un PNG RVBA 8 bits (largeur 1024). En-tête : magie `TKCDNP01` + longueur sur 4 octets, puis le segment, puis du bourrage aléatoire. TikTok réencode l'image mais conserve les pixels exacts et supprime les blocs texte : cacher dans les pixels résiste à ce traitement.
3. **Envoi** (`lib/tiktok.js`) : chaque PNG est envoyé à l'API TikTok Business, puis ajouté à la bibliothèque de matériaux. Le serveur garde le `webUri` de chaque segment.
4. **Lecture** (`server.js`, `public/player.html`, `public/sw.js`) : quand le lecteur demande `master.m3u8`, le serveur récupère les URLs CDN signées et à jour depuis la bibliothèque TikTok (elles expirent au bout d'environ 24 h) et les insère dans la playlist. Un service worker intercepte ces URLs, extrait le `.ts` des pixels du PNG et le renvoie au lecteur hls.js. La clé AES est servie par le serveur local, protégée par un jeton.
5. **Contenus** (onglet « Contenus », `public/js/contents.js`, `server.js`) : liste les vidéos envoyées (nom, date, durée, taille, segments, lien de lecture), permet de les renommer, copier leur lien, voir leurs segments et les supprimer avec confirmation. La liste vient des fichiers de suivi `outputs/*/job.json` (anciens contenus compris) et des archives TikTok dont les segments sont nommés `<uuid>-seg_xxxxx`. Supprimer un contenu efface ses images TikTok (`DELETE /api/contents/:id`), son dossier `outputs/<id>` et son entrée de suivi ; les images isolées ne sont pas touchées.
6. **Bibliothèque** (onglet « Bibliothèque », `public/js/library.js`, `lib/tiktok.js`) : liste les images de la bibliothèque TikTok (nom, date, aperçu) et permet de les supprimer avec confirmation. La suppression passe par `POST /api/v3/bm/material/delete/` avec la liste `ids` contenant les **`file_id`** des images (pas les `material_id`).

## Fichiers produits

- `outputs/<jobId>/master.m3u8` : playlist avec les noms de segments (réécrite à la volée)
- `outputs/<jobId>/job.json` : métadonnées du traitement, dont le nom d'origine, la durée, la taille et la correspondance segment → `webUri` / `file_id` (survit au redémarrage)
- `outputs/<jobId>/enc.key` : clé AES de la vidéo

## Limites

- Dépend de l'API interne TikTok Business et d'un cookie de session : une déconnexion ou une mise à jour de TikTok casse l'envoi et la lecture.
- Si le cookie expire, les playlists des nouvelles et anciennes vidéos ne peuvent plus s'afficher.
- Navigateur requis : service worker et `DecompressionStream` (Chrome, Edge, Firefox récent, Safari récent).
