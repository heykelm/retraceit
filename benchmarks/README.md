# Benchmark RetraceIt

Ce dossier sert à comparer, activité par activité, la **montre brute**, **Strava corrigé**,
**Garmin corrigé** et **RetraceIt** à des valeurs de référence connues (piste d'athlétisme,
parcours certifié, montée au dénivelé officiel…), et à mesurer les sauts GPS détectés par
RetraceIt face à des sauts annotés à la main.

Aucun résultat n'est fourni avec le dépôt : les chiffres viennent uniquement des activités
que vous ajoutez. La démo (`manifest.demo.yaml`) n'utilise que des **données synthétiques**.

## Installation

```bash
uv sync --extra bench   # ajoute matplotlib et PyYAML
```

## 1. Ajouter une activité

Créez un dossier par activité et placez-y le FIT brut exporté de la montre :

```
benchmarks/data/<id>/raw.fit
```

`benchmarks/data/` est ignoré par git : vos activités restent privées et ne sont jamais
commitées. `<id>` est l'identifiant utilisé dans le manifest (ex. `piste-01`).

En option, ajoutez dans le même dossier :

- l'export corrigé par Strava : `strava.gpx`, `strava.fit` ou `strava.tcx` ;
- le fichier corrigé par Garmin : `garmin.fit`, `garmin.gpx` ou `garmin.tcx`.

Ces fichiers sont détectés automatiquement. Vous pouvez aussi indiquer un autre chemin
dans le manifest.

## 2. Remplir le manifest

Copiez `manifest.example.yaml` en `manifest.yaml`. Le manifest ne contient pas de coordonnées, mais évitez d’y écrire des lieux précis si vous le publiez.
`manifest.example.yaml` contient un exemple par catégorie : `track`, `race`, `climb`,
`city`, `trail`, `forest`.

Champs d'une activité :

| Champ | Description |
|---|---|
| `id` | identifiant, = nom du dossier dans `benchmarks/data/` |
| `raw` | optionnel : chemin du FIT brut, relatif au manifest (sinon `data/<id>/raw.fit`) |
| `sport` | `running`, `cycling`, `walking`, `hiking` ; sinon lu dans le FIT |
| `category` | `track`, `race`, `climb`, `city`, `trail`, `forest` |
| `reference.track_laps` | nombre de tours de piste ; distance de référence = tours × 400 m |
| `reference.distance_m` | distance de référence (parcours certifié, etc.) ; prioritaire sur `track_laps` |
| `reference.ascent_m` | D+ de référence (dénivelé officiel d'une montée) |
| `annotated_jumps` | liste de plages `[début, fin]` en ISO 8601 (voir §4) |
| `strava` / `garmin` | un chemin de fichier, ou `{file: …}`, ou des valeurs manuelles `{distance_m: …, ascent_m: …}` |
| `showcase` | `true` pour générer les figures avant/après (3 activités au plus) |
| `notes` | texte libre |

Si l'export Strava ou Garmin est impossible, saisissez les valeurs affichées à la main :

```yaml
    garmin:
      ascent_m: 1180   # le D+ corrigé Garmin n'est parfois visible que dans l'interface
```

Une valeur manuelle remplace celle lue dans le fichier. Une valeur absente apparaît
comme `n/a` dans le rapport.

Pour les fichiers FIT, la distance et le D+ sont ceux du message *session* (ce que la
montre ou l'application affiche). Pour GPX/TCX, la distance vient des tours TCX si
présents, sinon de la trace GPS ; le D+ est calculé sur les altitudes du fichier.

## 3. Anonymiser

Les traces révèlent souvent votre domicile. Avant de partager un fichier :

- **Décalage des coordonnées** : ajoutez un même décalage (ex. +0,5° en latitude) à tous
  les points. Les distances et le D+ ne changent pas. Ne le faites pas si vous utilisez
  `--dem open-elevation`, car le terrain lu ne serait plus celui du parcours.
- **Couper le début et la fin** : supprimez les premières et dernières minutes
  (par exemple avec un éditeur de FIT) pour masquer départ et arrivée. La distance de
  référence doit alors correspondre à la portion conservée.

Appliquez la même anonymisation au FIT brut et aux exports Strava/Garmin.

## 4. Annoter les sauts GPS à la main

Affichez la trace brute sur une carte et repérez les points aberrants (traits droits
qui partent et reviennent). Pour chaque saut, notez l'heure du point juste avant et
celle du point juste après, en UTC (suffixe `Z`) :

```yaml
    annotated_jumps:
      - ["2026-03-01T08:12:10Z", "2026-03-01T08:12:25Z"]
```

L'heure d'un point se lit dans un export GPX/TCX ou avec un outil FIT. Un saut détecté
compte comme retrouvé s'il recouvre une plage annotée ; une détection qui ne recouvre
aucune plage est une fausse alerte ; une plage sans détection est un saut manqué.
Laissez `annotated_jumps: []` si vous avez vérifié la trace et qu'elle n'a aucun saut.

## 5. Lancer le benchmark

```bash
uv run retraceit bench run --manifest benchmarks/manifest.yaml --out benchmarks/results
```

Options :

- `--dem open-elevation` : utilise le MNT Open-Elevation pour la correction d'altitude et
  l'affiche sur les profils. **Les coordonnées GPS sont alors envoyées à
  api.open-elevation.com.** Sans cette option, aucun appel réseau n'est fait.

Sorties dans `benchmarks/results/` (ignoré par git) :

- `results.json` : toutes les mesures ;
- `REPORT.md` : tableau par activité, tableau de synthèse, figures, section « Limites » ;
- `figures/` : carte avant/après (latitude/longitude, sans fond de carte) et profil
  d'altitude brut / corrigé / MNT, pour les activités `showcase: true` ;
- `fixed/` : les FIT corrigés par RetraceIt.

## Démo

```bash
uv run retraceit bench run --manifest benchmarks/manifest.demo.yaml
```

La démo utilise uniquement les fichiers synthétiques de `tests/fixtures/`. Ses résultats
ne mesurent pas la précision réelle.
