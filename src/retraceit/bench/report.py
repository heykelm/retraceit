"""French Markdown report generated from benchmark results."""

from __future__ import annotations

from pathlib import Path

from retraceit.bench.metrics import SOURCES

LABELS = {
    "raw": "Montre brute",
    "strava": "Strava corrigé",
    "garmin": "Garmin corrigé",
    "retraceit": "RetraceIt",
}


def _pct(v: float | None) -> str:
    return "n/a" if v is None else f"{v:+.2f} %"


def _abs_pct(v: float | None) -> str:
    return "n/a" if v is None else f"{v:.2f} %"


def _frac(v: float | None) -> str:
    return "n/a" if v is None else f"{v * 100:.1f} %"


def _num(v: float | None) -> str:
    return "n/a" if v is None else f"{v:.1f}"


def _limits(payload: dict) -> list[str]:
    lines: list[str] = []
    acts = payload["activities"]
    if not acts:
        return ["- Aucune activité dans le manifest."]
    for r in acts:
        src = r["sources"]
        rt = src["retraceit"]
        for metric, label in (("distance_error_pct", "distance"), ("ascent_error_pct", "D+")):
            mine = rt[metric]
            if mine is None:
                lines.append(
                    f"- {r['id']} : erreur {label} de RetraceIt n/a "
                    "(valeur de référence ou valeur RetraceIt absente)."
                )
                continue
            for other in ("raw", "strava", "garmin"):
                theirs = src[other][metric]
                if theirs is not None and abs(mine) > abs(theirs) + 1e-9:
                    lines.append(
                        f"- {r['id']} : RetraceIt fait moins bien que {LABELS[other]} sur la "
                        f"{label} ({_pct(mine)} contre {_pct(theirs)})."
                    )
        for other in ("strava", "garmin"):
            missing = [
                m
                for m, key in (("distance", "distance_error_pct"), ("D+", "ascent_error_pct"))
                if src[other][key] is None
            ]
            if missing:
                lines.append(
                    f"- {r['id']} : {LABELS[other]} n/a pour {', '.join(missing)} "
                    "(pas de valeur fournie ou pas de référence) : comparaison incomplète."
                )
        j = r["jumps"]
        if j["annotated"] == 0:
            if j["detected"]:
                lines.append(
                    f"- {r['id']} : aucun saut annoté à la main ; les {j['detected']} détection(s) "
                    "ne peuvent être classées qu'après vérification de la trace."
                )
            else:
                lines.append(f"- {r['id']} : aucun saut annoté à la main, rappel non mesurable.")
        if j["missed"]:
            lines.append(f"- {r['id']} : {j['missed']} saut(s) annoté(s) non détecté(s).")
        if j["false_positives"]:
            lines.append(f"- {r['id']} : {j['false_positives']} fausse(s) alerte(s) de saut GPS.")
        frac = r["fit_fields"]["fraction"]
        if frac is not None and frac < 1.0:
            changed = ", ".join(r["fit_fields"]["changed_fields"]) or "?"
            lines.append(
                f"- {r['id']} : {_frac(frac)} des champs FIT conservés ; champs modifiés : {changed}."
            )
    if len(acts) < 20:
        lines.append(
            f"- Échantillon de {len(acts)} activité(s) : trop petit pour conclure statistiquement."
        )
    if payload.get("dem", "none") == "none":
        lines.append(
            "- Aucun MNT utilisé : l'altitude corrigée vient seulement du lissage local, "
            "et les profils n'affichent pas de terrain de référence."
        )
    lines.append(
        "- Les valeurs Strava/Garmin saisies à la main ou lues dans un export dépendent de ce "
        "que ces services affichent ou exportent ; elles ne sont pas recalculées par RetraceIt."
    )
    lines.append(
        "- Les sauts sont appariés par recouvrement temporel : une annotation large peut "
        "couvrir plusieurs détections, et l'annotation manuelle reste subjective."
    )
    return lines


def write_report(payload: dict, path: Path) -> Path:
    acts = payload["activities"]
    agg = payload["aggregate"]
    out: list[str] = ["# Benchmark RetraceIt", ""]
    if payload.get("synthetic"):
        out += [
            (
                "> **Données synthétiques** — ce rapport porte uniquement sur des fichiers générés "
                "artificiellement. Il ne mesure pas la précision sur de vraies activités."
            ),
            "",
        ]
    if payload.get("description"):
        out += [payload["description"], ""]
    out += [
        (
            f"Manifest : {payload['manifest']} — activités : {len(acts)} — "
            f"MNT : {payload.get('dem', 'none')}"
        ),
        "",
        "Les erreurs sont signées : positif = surestimation par rapport à la référence.",
        "",
        "## Résultats par activité",
        "",
        (
            "| Activité | Catégorie | Réf. distance (m) | Réf. D+ (m) | Source | Distance (m) "
            "| Erreur distance | D+ (m) | Erreur D+ |"
        ),
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for r in acts:
        for name in SOURCES:
            s = r["sources"][name]
            out.append(
                f"| {r['id']} | {r['category'] or ''} | {_num(r['reference']['distance_m'])} "
                f"| {_num(r['reference']['ascent_m'])} | {LABELS[name]} | {_num(s['distance_m'])} "
                f"| {_pct(s['distance_error_pct'])} | {_num(s['ascent_m'])} "
                f"| {_pct(s['ascent_error_pct'])} |"
            )
    out += [
        "",
        "### Sauts GPS et champs FIT (RetraceIt)",
        "",
        (
            "| Activité | Sauts détectés | Sauts annotés | Vrais positifs | Fausses alertes "
            "| Manqués | Champs FIT conservés |"
        ),
        "|---|---|---|---|---|---|---|",
    ]
    for r in acts:
        j = r["jumps"]
        out.append(
            f"| {r['id']} | {j['detected']} | {j['annotated']} | {j['true_positives']} "
            f"| {j['false_positives']} | {j['missed']} | {_frac(r['fit_fields']['fraction'])} |"
        )

    jumps = agg["jumps"]
    srcs = agg["sources"]
    out += [
        "",
        "## Synthèse",
        "",
        "| Mesure | " + " | ".join(LABELS[s] for s in SOURCES) + " |",
        "|---|" + "---|" * len(SOURCES),
        "| erreur distance % (médiane des valeurs absolues) | "
        + " | ".join(_abs_pct(srcs[s]["median_abs_distance_error_pct"]) for s in SOURCES)
        + " |",
        "| erreur D+ % (médiane des valeurs absolues) | "
        + " | ".join(_abs_pct(srcs[s]["median_abs_ascent_error_pct"]) for s in SOURCES)
        + " |",
        (
            "| sauts détectés / annotés | n/a | n/a | n/a | "
            f"{jumps['true_positives']} / {jumps['annotated']} |"
        ),
        f"| fausses alertes | n/a | n/a | n/a | {jumps['false_positives']} |",
        (f"| champs FIT conservés | n/a | n/a | n/a | {_frac(agg['fit_fields_preserved_mean'])} |"),
        "",
        (
            f"Précision des sauts RetraceIt : {_frac(jumps['precision'])} — "
            f"rappel : {_frac(jumps['recall'])} — manqués : {jumps['missed']}."
        ),
        "",
        (
            "Les sauts, fausses alertes et champs conservés ne sont mesurés que pour RetraceIt : "
            "les corrections Strava et Garmin ne sont disponibles que sous forme de totaux ou "
            "d'exports, sans annotation comparable."
        ),
        "",
    ]
    if payload.get("figures"):
        out += ["## Avant / après", ""]
        for act_id, figs in payload["figures"].items():
            for fig in figs:
                out += [f"![{act_id}]({fig})", ""]
    out += ["## Limites", "", *_limits(payload), ""]
    path.write_text("\n".join(out), encoding="utf-8")
    return path
