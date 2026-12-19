# Journal des modifications

## Non publié — 19 décembre 2026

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
