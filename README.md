# HugoDécrypte — Hub d'Actualités v2

Version entièrement refondue de ton application HugoDécrypte : plus rapide, mieux organisée, responsive (PC, tablette, mobile), plus sécurisée et sans dépendances npm lourdes.

## 🚀 Lancer l'application sur ton PC

Double-clique simplement sur **`start.bat`**, ou dans un terminal :

```powershell
node server.js
```

Puis ouvre : **http://localhost:3000**

*(Aucune installation `npm install` nécessaire : le serveur utilise uniquement les modules intégrés de Node.js.)*

## ✨ Ce qui a été corrigé & amélioré par rapport à la v1

### Performance & Architecture
- **Chargement ~690× plus rapide** : fini le fichier monolithique `all_media_data.json` de **19,6 Mo** chargé à chaque visite (et dupliqué dans `public/`). Les données sont maintenant nettoyées, dédupliquées, séparées dans `public/data/*.json` (**7,28 Mo** au total) et servies en **pagination + compression gzip** via l'API (`~28 Ko` au premier affichage !).
- **Double mode** :
  - **En local (`node server.js`)** : API rapide (`/api/meta`, `/api/media`, `/api/media/:type/:id`, `/api/sync`) avec recherche, filtres, tri et synchro réelle en arrière-plan.
  - **Sur GitHub Pages (statique)** : repli automatique vers les fichiers `public/data/*.json` sans aucun changement de code !
- **Dépôt propre** : `.gitignore` complet (plus de `node_modules/`, cookies, profils Playwright ou clés en dur).

### Bugs majeurs corrigés
- **Catégorisation des podcasts corrigée** : en v1, le texte promotionnel en bas de chaque épisode (mentionnant « Instagram », « TikTok », « interviews ») faussait les catégories (`841 Médias`, `662 Infos`, `582 Culture`). Désormais, la classification se fait proprement sur le titre et le contenu réel : **Actus du jour (1 777)**, **Pop & Culture (257)**, **Interviews (51)**.
- **Sources des podcasts structurées et cliquables** : au lieu d'afficher du HTML brut ou cassé, chaque épisode extrait proprement ses **sujets & liens médias vérifiés** (Sky News, France 24, BFMTV, franceinfo, Le Parisien, etc.).
- **Sécurité renforcée** :
  - Échappement strict anti-XSS sur tous les contenus externes (Instagram, YouTube, RSS).
  - Fin de la route `/:file.json` qui exposait les fichiers JSON de la racine (`package.json`, etc.) + protection contre le *path traversal*.
  - Headers de sécurité (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`).
- **Workflow GitHub Actions réparé** : ajout du secret manquant `YOUTUBE_API_KEY` et mise à jour incrémentale YouTube (avec **fallback RSS public** automatique même sans clé API !).
- **Synchronisation réelle** : le bouton **Sync** lance réellement la mise à jour côté serveur (au lieu de simplement recharger le même JSON statique avec une `alert()`).

### Nouvelles fonctionnalités UI/UX
- **Onglet unifié « Tout »** regroupant Instagram, YouTube et Podcasts par journée.
- **Vrai design responsive** (fini le bouton manuel « Mode PC / Mode Téléphone ») + sélecteur de **densité** (`Grille` / `Compact` / `Liste`).
- **Thème Sombre / Clair** mémorisé.
- **Mini-lecteur audio persistant en bas d'écran** : écoute un podcast *tout en* parcourant Instagram ou YouTube !
  - Reprise automatique là où tu t'étais arrêté (`localStorage`).
  - Vitesse de lecture (`1×`, `1.25×`, `1.5×`, `1.75×`, `2×`).
  - Bouton **+1 min** pour passer l'intro, `−15s / +15s`, précédent / suivant, raccourci clavier `Espace`, contrôle média verrouillé (`MediaSession`).
- **Carrousel Instagram amélioré** : compteur `1 / 10`, points cliquables, navigation **clavier (`←` / `→`)** et **swipe tactile** sur mobile, `referrerpolicy="no-referrer"` + fallback propre si une image expire.
- **Favoris** & suivi **déjà vu / écouté** (persistance locale).
- **Recherche globale instantanée** (raccourci `/` ou `Ctrl+K`), filtres rapides par période (`Dernier jour`, `7 jours`, `30 jours`, date exacte) et tri (`Plus récents`, `Plus anciens`, `Plus populaires`, `Plus commentés`).
- **Notifications toast** non bloquantes au lieu des popups `alert()`.
- **Prête pour PWA** (`manifest.json` + icône SVG).

## 🔄 Synchronisation automatique (GitHub Actions)

Dans ton dépôt GitHub → **Settings → Secrets and variables → Actions**, configure :
- `APIFY_TOKEN` (optionnel, pour mettre à jour les posts Instagram)
- `YOUTUBE_API_KEY` (optionnel : si absent, le script bascule automatiquement sur les flux RSS publics YouTube pour récupérer les 15 dernières vidéos de chaque chaîne)

> ⚠️ **Conseil sécurité** : si une clé API YouTube ou des cookies Instagram ont déjà été envoyés dans l'historique de ton ancien dépôt public, pense à les **révoquer / régénérer** dès que possible.

## 🗂️ Structure du projet

```
hugodecrypte-app-v2/
├── server.js                     # Serveur HTTP + API paginée + gzip + sécurité
├── start.bat                     # Lanceur rapide Windows
├── package.json                  # Scripts npm (zéro dépendance externe)
├── .gitignore
├── .github/workflows/
│   └── update_feeds.yml          # Synchro auto planifiée (8h, 14h, 20h UTC)
├── scripts/
│   ├── fetch_all_feeds.py        # Podcasts Acast + YouTube (API ou RSS)
│   ├── fetch_instagram.py        # Scraper Instagram Apify
│   └── build_data_from_orig.py   # Script de migration depuis la v1
└── public/
    ├── index.html
    ├── styles.css
    ├── app.js
    ├── icon.svg
    ├── manifest.json
    └── data/
        ├── meta.json             # Stats, dates & À la une (5 Ko)
        ├── initial.json          # Aperçu rapide
        ├── instagram.json
        ├── podcasts.json
        └── youtube.json
```
