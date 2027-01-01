const { getSql, ensureSchema, verifySession } = require("./_lib/db");

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDuration(sec) {
  if (!sec || sec <= 0) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}` : `${m}m${String(s).padStart(2, "0")}`;
}

function initialsFrom(name, fallback = "RT") {
  const clean = String(name || "").trim();
  if (!clean) return fallback;
  const parts = clean.split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0].toUpperCase()).join("");
}

module.exports = async (req, res) => {
  const uid = verifySession(req);
  if (!uid) {
    res.statusCode = 302;
    res.setHeader("Location", "/auth/garmin/login");
    res.end();
    return;
  }

  try {
    const sql = getSql();
    await ensureSchema(sql);
    const url = new URL(req.url, `https://${req.headers.host || "retraceit.smartsolutionz.fr"}`);
    const actLimit = url.searchParams.get("all") === "1" ? 100 : 30;
    const healthLimit = url.searchParams.get("all") === "1" ? 90 : 30;

    const [userRows, activities, health, counts] = await Promise.all([
      sql`
        SELECT display_name, primary_sport, home_city, weekly_goal_km, preferred_lang
        FROM garmin_users
        WHERE garmin_user_id = ${uid}
        LIMIT 1
      `,
      sql`
        SELECT id, name, sport, start_time_seconds, duration_seconds, distance_meters,
               elevation_gain_meters, avg_hr, max_hr,
               (raw_json->>'reliability_score')::int AS reliability_score,
               (track_json->>'sc_b')::int AS sc_b,
               (track_json->>'sc_a')::int AS sc_a,
               (track_json->>'dp_b')::float AS dp_b,
               (track_json->>'dp_a')::float AS dp_a,
               (track_json->>'neg_b')::int AS neg_b,
               (track_json->>'an_b')::int AS an_b,
               (track_json->>'dem')::boolean AS dem_used
        FROM garmin_activities
        WHERE garmin_user_id = ${uid}
        ORDER BY start_time_seconds DESC NULLS LAST
        LIMIT ${actLimit}
      `,
      sql`
        SELECT calendar_date, kind, steps, rhr_bpm, hrv_avg_ms, sleep_seconds, stress_avg, bb_charged, bb_drained
        FROM garmin_health_daily
        WHERE garmin_user_id = ${uid}
        ORDER BY calendar_date DESC
        LIMIT ${healthLimit}
      `,
      sql`
        SELECT
          COUNT(*)::int AS activity_count,
          COALESCE(SUM(distance_meters), 0) AS distance_meters,
          COUNT(*) FILTER (WHERE track_json IS NOT NULL)::int AS processed_count,
          COUNT(*) FILTER (WHERE COALESCE((track_json->>'dem')::boolean, FALSE))::int AS dem_count,
          COALESCE(SUM(COALESCE((track_json->>'an_b')::int, 0)), 0)::int AS anomalies_total,
          COALESCE(SUM(COALESCE((track_json->>'neg_b')::int, 0)), 0)::int AS neg_total,
          AVG((track_json->>'sc_b')::float) AS avg_sc_b,
          AVG(COALESCE((track_json->>'sc_a')::float, (raw_json->>'reliability_score')::float)) AS avg_sc_a
        FROM garmin_activities
        WHERE garmin_user_id = ${uid}
      `,
    ]);
    const user = userRows[0] || {};
    const displayName = user.display_name || "";
    const primarySport = user.primary_sport || "running";
    const homeCity = user.home_city || "";
    const weeklyGoalKm = user.weekly_goal_km != null ? Number(user.weekly_goal_km) : "";
    const avatarInitials = initialsFrom(displayName, "AT");

    const cRow = counts[0] || {};
    const activityCount = Number(cRow.activity_count ?? activities.length);
    const totalKm = Number(cRow.distance_meters || 0) / 1000;
    const processedCount = Number(cRow.processed_count || 0);
    const demCount = Number(cRow.dem_count || 0);
    const localCount = Math.max(0, processedCount - demCount);
    const anomaliesTotal = Number(cRow.anomalies_total || 0);
    const negTotal = Number(cRow.neg_total || 0);
    const avgScB = cRow.avg_sc_b != null ? Math.round(Number(cRow.avg_sc_b)) : null;
    const avgScA = cRow.avg_sc_a != null ? Math.round(Number(cRow.avg_sc_a)) : null;
    const avgScColor = avgScA == null ? "var(--muted)" : avgScA >= 85 ? "var(--good-fg)" : avgScA >= 60 ? "var(--warn-fg)" : "var(--bad-fg)";
    const rhrRow = health.find((h) => h.rhr_bpm != null);
    const hrvRow = health.find((h) => h.hrv_avg_ms != null);
    const sleepRow = health.find((h) => h.sleep_seconds != null && Number(h.sleep_seconds) >= 7200) || health.find((h) => h.sleep_seconds != null);
    const latestRhr = rhrRow?.rhr_bpm ?? null;
    const latestHrv = hrvRow?.hrv_avg_ms ?? null;
    const latestSleep = sleepRow?.sleep_seconds ?? null;

    const actCards = activities.length
      ? activities
          .map((a, idx) => {
            const d = a.start_time_seconds
              ? new Date(Number(a.start_time_seconds) * 1000).toISOString().slice(0, 16).replace("T", " ")
              : "—";
            const dist = a.distance_meters ? `${(Number(a.distance_meters) / 1000).toFixed(2)} km` : null;
            const dur = a.duration_seconds ? fmtDuration(Number(a.duration_seconds)) : null;
            const hr = a.avg_hr ? `${a.avg_hr} bpm` : null;
            const scB = a.sc_b != null ? Number(a.sc_b) : a.reliability_score != null ? Number(a.reliability_score) : null;
            const scA = a.sc_a != null ? Number(a.sc_a) : scB;
            const hasAudit = scB != null || scA != null || a.dp_a != null;
            const scCls = scA == null ? "badge-muted" : scA >= 85 ? "badge-good" : scA >= 60 ? "badge-warn" : "badge-bad";
            const badgeText = scA != null
              ? `${a.dem_used ? "Traité · MNT" : "Traité · Local"} · ${scA}/100`
              : "Non traité";
            const badgeI18n = scA != null
              ? (a.dem_used ? ` data-i18n="badge_proc_dem" data-score="${scA}"` : ` data-i18n="badge_proc_local" data-score="${scA}"`)
              : ` data-i18n="badge_pending"`;

            const diffParts = [];
            if (scB != null && scA != null && scA !== scB) {
              const scColor = scA > scB ? "var(--good-fg)" : "var(--bad-fg)";
              diffParts.push(`<span class="act-diff-item">Score <span class="diff-old">${scB}</span> → <span style="color:${scColor};font-weight:700;">${scA}/100</span></span>`);
            }
            if (a.dp_b != null && a.dp_a != null && Math.abs(Number(a.dp_b) - Number(a.dp_a)) >= 5) {
              const garminDp = a.elevation_gain_meters != null ? Math.round(Number(a.elevation_gain_meters)) : Math.round(Number(a.dp_b));
              diffParts.push(`<span class="act-diff-item">D+ <span class="diff-old">${garminDp}m</span> → <span class="diff-new">${Math.round(Number(a.dp_a))}m</span></span>`);
            } else if (a.dp_a != null && Number(a.dp_a) > 0) {
              diffParts.push(`<span class="act-diff-item">D+ <strong>${Math.round(Number(a.dp_a))} m</strong></span>`);
            }
            if (a.neg_b != null && Number(a.neg_b) > 0) {
              diffParts.push(`<span class="act-diff-item"><span class="badge badge-bad">${a.neg_b} pts &lt; 0m</span></span>`);
            }
            if (a.dem_used) {
              diffParts.push(`<span class="badge badge-good" data-i18n="pill_dem_done">MNT appliqué</span>`);
            } else if (a.neg_a != null && Number(a.neg_a) > 0) {
              diffParts.push(`<span class="badge badge-warn" data-i18n="pill_dem_missing">Sans MNT</span>`);
            }
            const garminDpObs = a.elevation_gain_meters != null && Number(a.elevation_gain_meters) > 0
              ? `D+ ${Math.round(Number(a.elevation_gain_meters))} m`
              : null;
            const obsParts = [dist, dur, hr, garminDpObs].filter(Boolean).join(" · ");
            return `<a class="act-card" href="/activity?id=${encodeURIComponent(String(a.id))}" style="text-decoration:none;color:inherit;">
              <div class="act-card-top">
                <div>
                  <div class="act-title">${escapeHtml(a.name || a.sport || a.id)}</div>
                  <div class="act-meta"><code>${escapeHtml(a.sport || "—")}</code> · ${escapeHtml(d)}</div>
                </div>
                <span class="badge ${scCls}"${badgeI18n}>${badgeText}</span>
              </div>
              ${obsParts ? `<div class="act-stats"><span class="rt-data-label" data-i18n="lbl_observed">Observé Garmin</span> ${obsParts}</div>` : ""}
              <div class="act-diff">
                <div style="display:flex;flex-wrap:wrap;gap:.4rem .8rem;align-items:center;">
                  ${diffParts.length
                    ? `<span class="rt-data-label rt-data-label-suggested" data-i18n="lbl_suggested">Analysé par RetraceIt</span>${diffParts.join("")}`
                    : `<span style="color:var(--muted);" data-i18n="${hasAudit ? "act_see_detail" : "act_pending_hint"}">${hasAudit ? "Voir le détail" : "Trace GPS détaillée en attente"}</span>`}
                </div>
                <span class="act-open-hint" data-i18n="act_open_hint">Carte &amp; diff →</span>
              </div>
            </a>`;
          })
          .join("")
      : `<div class="rt-empty-state">
          <p class="rt-empty-title" data-i18n="empty_act_title">Aucune activité synchronisée pour l'instant</p>
          <p class="rt-empty-desc" data-i18n="empty_act">Vos futures sorties Garmin apparaîtront ici automatiquement après votre prochaine synchronisation. En attendant, vous pouvez vérifier tout de suite une sortie passée avec son fichier .FIT.</p>
          <a class="btn-primary" href="/#fit-input" data-href-fr="/#fit-input" data-href-en="/en#fit-input" data-i18n="empty_act_cta">Choisir un fichier .FIT</a>
        </div>`;

    // Merge multiple webhook rows (daily / sleep / hrv / stress / summary) into 1 clean row per date
    const byDate = new Map();
    for (const h of health) {
      const d = String(h.calendar_date || "");
      if (!d) continue;
      if (!byDate.has(d)) {
        byDate.set(d, {
          date: d,
          sleep_seconds: null,
          rhr_bpm: null,
          hrv_avg_ms: null,
          steps: null,
          stress_avg: null,
          bb_charged: null,
          bb_drained: null,
        });
      }
      const cur = byDate.get(d);
      if ((h.kind === "sleep" || h.kind === "summary") && h.sleep_seconds != null && Number(h.sleep_seconds) > 0) {
        cur.sleep_seconds = Number(h.sleep_seconds);
      }
      if (h.rhr_bpm != null) cur.rhr_bpm = Number(h.rhr_bpm);
      if (h.hrv_avg_ms != null) cur.hrv_avg_ms = Number(h.hrv_avg_ms);
      if (h.steps != null) cur.steps = Math.max(cur.steps ?? 0, Number(h.steps));
      if (h.stress_avg != null && Number(h.stress_avg) >= 0) cur.stress_avg = Number(h.stress_avg);
      if (h.bb_charged != null) cur.bb_charged = Number(h.bb_charged);
      if (h.bb_drained != null) cur.bb_drained = Number(h.bb_drained);
    }
    const mergedHealth = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? 1 : -1));
    const chronoHealth = [...mergedHealth].reverse();

    const avg = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null);
    const valsOf = (list, key, minV = 0) =>
      list.map((r) => r[key]).filter((v) => v != null && Number.isFinite(v) && v >= minV);

    const recent7 = mergedHealth.slice(0, 7);
    const sleepAll = valsOf(mergedHealth, "sleep_seconds", 7200).map((s) => s / 3600);
    const hrvAll = valsOf(mergedHealth, "hrv_avg_ms", 1);
    const rhrAll = valsOf(mergedHealth, "rhr_bpm", 25);
    const stepsAll = valsOf(mergedHealth, "steps", 1);
    const stressAll = valsOf(mergedHealth, "stress_avg", 0);

    const clampPct = (v) => Math.max(18, Math.min(100, Math.round(v)));
    const ratioScore = (cur, base, invert = false) => {
      if (cur == null || base == null || base <= 0) return 50;
      const ratio = invert ? base / cur : cur / base;
      return clampPct(75 * ratio);
    };

    const latestEntryOf = (list, key, minV = 0) => {
      for (const r of list) {
        const v = r[key];
        if (v != null && Number.isFinite(v) && v >= minV) return { value: v, date: r.date };
      }
      return { value: null, date: null };
    };
    const fmtShortDate = (iso) => {
      if (!iso || typeof iso !== "string") return "";
      const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return iso;
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return dt.toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" });
    };

    const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
    const completeHealth = mergedHealth.filter((r) => r.date < todayIso);
    const radarPool = completeHealth.length ? completeHealth : mergedHealth;
    const radarLastRow = radarPool[0] || null;
    const radarRecent7 = radarPool.slice(0, 7);

    const sleep7 = valsOf(radarRecent7, "sleep_seconds", 7200).map((s) => s / 3600);
    const hrv7 = valsOf(radarRecent7, "hrv_avg_ms", 1);
    const rhr7 = valsOf(radarRecent7, "rhr_bpm", 25);
    const steps7 = valsOf(radarRecent7, "steps", 1);
    const stress7 = valsOf(radarRecent7, "stress_avg", 0);

    const latestHealthDate = radarLastRow ? radarLastRow.date : null;
    const latestHealthDateLabel = latestHealthDate ? fmtShortDate(latestHealthDate) : "";
    const recent7StartLabel = radarRecent7.length ? fmtShortDate(radarRecent7[radarRecent7.length - 1].date) : "";
    const recent7RangeLabel =
      recent7StartLabel && latestHealthDateLabel && recent7StartLabel !== latestHealthDateLabel
        ? `${recent7StartLabel} – ${latestHealthDateLabel}`
        : latestHealthDateLabel;

    const latestSleepEntry = latestEntryOf(mergedHealth, "sleep_seconds", 7200);
    const latestSleepVal = latestSleepEntry.value != null ? latestSleepEntry.value / 3600 : null;
    const latestHrvEntry = latestEntryOf(mergedHealth, "hrv_avg_ms", 1);
    const latestHrvVal = latestHrvEntry.value;
    const latestRhrEntry = latestEntryOf(mergedHealth, "rhr_bpm", 25);
    const latestRhrVal = latestRhrEntry.value;
    const latestStepsEntry = latestEntryOf(mergedHealth, "steps", 1);
    const latestStepsVal = latestStepsEntry.value;
    const latestStressEntry = latestEntryOf(mergedHealth, "stress_avg", 0);
    const latestStressVal = latestStressEntry.value;

    const radarLastSleep = radarLastRow && radarLastRow.sleep_seconds != null && radarLastRow.sleep_seconds >= 7200
      ? radarLastRow.sleep_seconds / 3600
      : null;
    const radarLastHrv = radarLastRow && radarLastRow.hrv_avg_ms != null && radarLastRow.hrv_avg_ms >= 1
      ? radarLastRow.hrv_avg_ms
      : null;
    const radarLastRhr = radarLastRow && radarLastRow.rhr_bpm != null && radarLastRow.rhr_bpm >= 25
      ? radarLastRow.rhr_bpm
      : null;
    const radarLastSteps = radarLastRow && radarLastRow.steps != null && radarLastRow.steps >= 1
      ? radarLastRow.steps
      : null;
    const radarLastStress = radarLastRow && radarLastRow.stress_avg != null && radarLastRow.stress_avg >= 0
      ? radarLastRow.stress_avg
      : null;

    const radarAxesLast = [
      { label: "Sommeil", base: 75, val: ratioScore(radarLastSleep, avg(sleepAll), false) },
      { label: "HRV", base: 75, val: ratioScore(radarLastHrv, avg(hrvAll), false) },
      { label: "FC repos", base: 75, val: ratioScore(radarLastRhr, avg(rhrAll), true) },
      { label: "Pas", base: 75, val: ratioScore(radarLastSteps, avg(stepsAll), false) },
      {
        label: radarLastStress != null ? "Calme" : "Régularité",
        base: 75,
        val: radarLastStress != null
          ? ratioScore(radarLastStress, avg(stressAll), true)
          : clampPct((Math.min(7, sleep7.length) / 7) * 100),
      },
    ];

    const radarAxes7 = [
      { label: "Sommeil", base: 75, val: ratioScore(avg(sleep7), avg(sleepAll), false) },
      { label: "HRV", base: 75, val: ratioScore(avg(hrv7), avg(hrvAll), false) },
      { label: "FC repos", base: 75, val: ratioScore(avg(rhr7), avg(rhrAll), true) },
      { label: "Pas", base: 75, val: ratioScore(avg(steps7), avg(stepsAll), false) },
      {
        label: stress7.length ? "Calme" : "Régularité",
        base: 75,
        val: stress7.length
          ? ratioScore(avg(stress7), avg(stressAll), true)
          : clampPct((Math.min(7, sleep7.length) / 7) * 100),
      },
    ];

    function buildRadarSvg(axes) {
      const cx = 140;
      const cy = 132;
      const maxR = 88;
      const n = axes.length;
      const pt = (i, pct) => {
        const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n;
        const r = (pct / 100) * maxR;
        return [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
      };
      const rings = [25, 50, 75, 100]
        .map((p) => {
          const pts = axes.map((_, i) => pt(i, p).map((v) => v.toFixed(1)).join(",")).join(" ");
          return `<polygon points="${pts}" fill="none" stroke="rgba(161,161,170,0.2)" stroke-width="1"/>`;
        })
        .join("");
      const spokes = axes
        .map((a, i) => {
          const [x, y] = pt(i, 100);
          const [lx, ly] = pt(i, 122);
          return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(161,161,170,0.18)" stroke-width="1"/>
                  <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" fill="currentColor" font-size="11" font-weight="600" text-anchor="middle" dominant-baseline="middle" opacity="0.82">${escapeHtml(a.label)}</text>`;
        })
        .join("");
      const basePts = axes.map((a, i) => pt(i, a.base).map((v) => v.toFixed(1)).join(",")).join(" ");
      const valPts = axes.map((a, i) => pt(i, a.val).map((v) => v.toFixed(1)).join(",")).join(" ");
      const dots = axes
        .map((a, i) => {
          const [x, y] = pt(i, a.val);
          return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#34d399"/>`;
        })
        .join("");
      return `<svg viewBox="0 0 280 264" class="radar-svg" role="img" aria-label="Radar récupération">
        ${rings}${spokes}
        <polygon points="${basePts}" fill="rgba(161,161,170,0.08)" stroke="#a1a1aa" stroke-width="1.4" stroke-dasharray="4 3"/>
        <polygon points="${valPts}" fill="rgba(52,211,153,0.22)" stroke="#34d399" stroke-width="2"/>
        ${dots}
      </svg>`;
    }

    function buildSparkSvg(pts, color) {
      const valid = pts.filter((v) => v != null && Number.isFinite(v));
      if (valid.length < 2) {
        return `<svg viewBox="0 0 260 44" class="spark-svg"><text x="4" y="26" fill="#71717a" font-size="11">Données insuffisantes</text></svg>`;
      }
      const min = Math.min(...valid);
      const max = Math.max(...valid, min + 1);
      const w = 260;
      const h = 44;
      const coords = valid.map((v, i) => {
        const x = (i / (valid.length - 1)) * w;
        const y = 6 + (1 - (v - min) / (max - min)) * (h - 12);
        return [x, y];
      });
      const line = coords.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      const area = `0,${h} ${line} ${w},${h}`;
      const last = coords[coords.length - 1];
      return `<svg viewBox="0 0 ${w} ${h}" class="spark-svg" preserveAspectRatio="none">
        <polygon points="${area}" fill="${color}" fill-opacity="0.13"/>
        <polyline points="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${color}"/>
      </svg>`;
    }

    const hrvSpark = buildSparkSvg(chronoHealth.map((r) => r.hrv_avg_ms), "#34d399");
    const rhrSpark = buildSparkSvg(chronoHealth.map((r) => r.rhr_bpm), "#fb7185");
    const sleepSpark = buildSparkSvg(
      chronoHealth.map((r) => (r.sleep_seconds && r.sleep_seconds >= 7200 ? r.sleep_seconds / 3600 : null)),
      "#38bdf8"
    );

    const healthCards = mergedHealth.length
      ? mergedHealth
          .slice(0, 14)
          .map((h) => {
            const parts = [];
            if (h.sleep_seconds && h.sleep_seconds >= 1800) parts.push(`😴 ${fmtDuration(h.sleep_seconds)}`);
            if (h.rhr_bpm != null) parts.push(`❤️ ${h.rhr_bpm} bpm`);
            if (h.hrv_avg_ms != null) parts.push(`〰️ ${Math.round(h.hrv_avg_ms)} ms`);
            if (h.steps != null) parts.push(`👟 ${h.steps.toLocaleString("fr-FR")}`);
            if (h.stress_avg != null) parts.push(`⚡ Stress ${h.stress_avg}`);
            if (h.bb_charged != null) parts.push(`🔋 +${h.bb_charged}${h.bb_drained != null ? `/-${h.bb_drained}` : ""}`);
            return `<div class="health-day">
              <div class="health-day-head">
                <strong><code>${escapeHtml(h.date)}</code></strong>
                ${h.sleep_seconds && h.sleep_seconds >= 7 * 3600 ? '<span class="badge badge-good">Bonne nuit</span>' : h.sleep_seconds && h.sleep_seconds < 6 * 3600 ? '<span class="badge badge-warn">Courte</span>' : ""}
              </div>
              <div class="health-day-metrics">${parts.join(" · ") || "—"}</div>
            </div>`;
          })
          .join("")
      : `<p style="color:var(--muted);margin:0;" data-i18n="empty_health">Aucune donnée santé reçue pour l'instant.</p>`;

    const initialData = JSON.stringify({
      displayName,
      primarySport,
      homeCity,
      weeklyGoalKm,
      preferredLang: user.preferred_lang || "fr",
    });
    const activitiesJson = JSON.stringify(
      activities.map((a) => ({
        id: a.id,
        name: a.name || a.sport || a.id,
        sport: a.sport || "—",
        date: a.start_time_seconds
          ? new Date(Number(a.start_time_seconds) * 1000).toISOString().slice(0, 16).replace("T", " ")
          : "—",
        distance_m: a.distance_meters != null ? Number(a.distance_meters) : null,
        duration_s: a.duration_seconds != null ? Number(a.duration_seconds) : null,
        d_plus_m: a.elevation_gain_meters != null ? Number(a.elevation_gain_meters) : null,
        avg_hr: a.avg_hr ?? null,
        max_hr: a.max_hr ?? null,
        score: a.sc_a != null ? Number(a.sc_a) : a.sc_b != null ? Number(a.sc_b) : null,
      }))
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=300");
    res.statusCode = 200;
    res.end(`<!doctype html>
<html lang="fr" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="theme-color" content="#070709" />
    <link rel="manifest" href="/manifest.json" />
    <title>Dashboard — RetraceIt</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="icon" type="image/png" href="/logo.png" />
    <link rel="shortcut icon" href="/favicon.ico" />
    <link rel="apple-touch-icon" href="/logo.png" />
    <link rel="stylesheet" href="/site.css" />
    <style>
      .rt-modal {
        width: min(480px, calc(100vw - 2rem));
        border: 1px solid var(--border);
        border-radius: 14px;
        background: var(--card, #111115);
        color: var(--text, #f4f4f5);
        padding: 1.25rem 1.35rem;
        box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
      }
      .rt-modal::backdrop {
        background: rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(4px);
      }
      .rt-modal h3 { margin: 0 0 .5rem; font-size: 1.08rem; }
      .rt-modal p { margin: 0 0 .7rem; font-size: .9rem; color: var(--text-soft, #d4d4d8); line-height: 1.48; }
      .rt-modal ul { margin: 0 0 .9rem; padding-left: 1.15rem; font-size: .86rem; color: var(--text-soft, #d4d4d8); line-height: 1.45; }
      .rt-modal li { margin-bottom: .3rem; }
      .rt-modal-actions { display: flex; justify-content: flex-end; gap: .6rem; margin-top: 1rem; flex-wrap: wrap; }
      .rt-btn-secondary {
        padding: .5rem .9rem; border-radius: 8px; border: 1px solid var(--border);
        background: transparent; color: var(--text); font-size: .86rem; cursor: pointer;
      }
      .rt-btn-warn {
        padding: .5rem .95rem; border-radius: 8px; border: 1px solid rgba(245, 158, 11, .45);
        background: rgba(245, 158, 11, .16); color: #fbbf24; font-size: .86rem; font-weight: 600; cursor: pointer;
      }
      .rt-btn-danger {
        padding: .5rem .95rem; border-radius: 8px; border: 1px solid rgba(244, 63, 94, .45);
        background: rgba(244, 63, 94, .18); color: #fb7185; font-size: .86rem; font-weight: 600; cursor: pointer;
      }
      .rt-btn-secondary:disabled, .rt-btn-warn:disabled, .rt-btn-danger:disabled { opacity: .55; cursor: not-allowed; }
      .rt-modal-status { font-size: .84rem; margin-top: .65rem; line-height: 1.4; color: var(--muted); }
      .rt-modal-status.ok { color: var(--good-fg, #34d399); }
      .rt-modal-status.warn { color: #fbbf24; }
      .rt-modal-status.err { color: var(--bad-fg, #fb7185); }
      .account-actions-box {
        margin-top: 1rem; padding-top: .9rem; border-top: 1px solid var(--border);
        display: flex; flex-wrap: wrap; gap: .55rem; align-items: center;
      }
      .rt-welcome-card {
        display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
        gap: 1rem 1.5rem; margin-bottom: 1rem;
      }
      .rt-welcome-copy { flex: 1 1 280px; }
      .rt-welcome-copy h1 { margin: 0 0 .4rem; font-size: 1.25rem; }
      .rt-welcome-copy p { margin: 0 0 .35rem; color: var(--text-soft, #d4d4d8); font-size: .92rem; line-height: 1.5; }
      .rt-welcome-copy .rt-welcome-note { margin: 0; color: var(--muted); font-size: .84rem; }
      .rt-welcome-actions { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
      .rt-empty-state {
        padding: 1.25rem 1rem; text-align: center; border: 1px dashed var(--border); border-radius: 12px;
      }
      .rt-empty-title { margin: 0 0 .35rem; font-weight: 600; font-size: .98rem; color: var(--text); }
      .rt-empty-desc { margin: 0 auto .9rem; max-width: 560px; font-size: .88rem; color: var(--muted); line-height: 1.5; }
      .rt-data-label {
        display: inline-flex; align-items: center; font-size: .7rem; font-weight: 600;
        text-transform: uppercase; letter-spacing: .03em; padding: .12rem .4rem;
        border-radius: 999px; border: 1px solid var(--border); color: var(--muted); margin-right: .35rem;
      }
      .rt-data-label-suggested {
        border-color: rgba(56, 189, 248, .35); color: #38bdf8;
      }
    </style>
    <script>
      (function () {
        const t = localStorage.getItem("rt_theme") || "dark";
        document.documentElement.setAttribute("data-theme", t);
      })();
    </script>
  </head>
  <body>
    <a class="skip-link" href="#main-content" data-i18n="skip_link">Aller au contenu principal</a>

    <header class="topbar">
      <div class="topbar-inner">
        <a class="brand" href="/">
          <img src="/favicon.svg" alt="" width="34" height="34" />
          <span>RetraceIt</span>
        </a>

        <button
          type="button"
          class="nav-menu-toggle"
          id="nav-menu-toggle"
          aria-expanded="false"
          aria-controls="nav-menu-panel"
          aria-haspopup="true"
          data-i18n-aria-label="menu_open"
          aria-label="Ouvrir le menu de navigation"
        >
          <svg class="icon-menu" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="4" y1="7" x2="20" y2="7"></line>
            <line x1="4" y1="12" x2="20" y2="12"></line>
            <line x1="4" y1="17" x2="20" y2="17"></line>
          </svg>
          <svg class="icon-close" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="6" y1="6" x2="18" y2="18"></line>
            <line x1="18" y1="6" x2="6" y2="18"></line>
          </svg>
          <span class="nav-menu-label" data-i18n="menu_btn">Menu</span>
        </button>

        <nav class="topbar-right" id="nav-menu-panel" aria-label="Navigation principale" data-i18n-aria-label="nav_aria">
          <div class="nav-links-group">
            <a class="nav-link" href="/" data-i18n="nav_analyzer">Analyseur .FIT</a>
            <a class="nav-link active" href="/dashboard" aria-current="page">Dashboard</a>
            <a class="nav-link" href="/privacy" data-i18n="privacy_short">Confidentialité</a>
          </div>
          <div class="nav-controls-group">
            <div class="nav-pref-row">
              <span class="nav-pref-label" data-i18n="lang_label">Langue</span>
              <div class="control-group" role="group" aria-label="Langue" data-i18n-aria-label="lang_label">
                <button type="button" class="ctrl-btn" data-lang="fr" aria-pressed="true">FR</button>
                <button type="button" class="ctrl-btn" data-lang="en" aria-pressed="false">EN</button>
              </div>
            </div>
            <div class="nav-pref-row">
              <span class="nav-pref-label" data-i18n="theme_label">Thème</span>
              <div class="control-group" role="group" aria-label="Thème" data-i18n-aria-label="theme_label">
                <button type="button" class="ctrl-btn theme-btn" id="theme-toggle" aria-label="Changer de thème" data-i18n-aria-label="theme_toggle_aria">
                  <span aria-hidden="true">☀︎ / ☾</span>
                  <span class="theme-btn-text" id="theme-toggle-text">Sombre</span>
                </button>
              </div>
            </div>
            <div class="account-menu-wrap">
              <button type="button" class="user-chip" id="account-menu-btn" aria-expanded="false" aria-controls="account-dropdown" style="cursor:pointer;">
                <span style="display:inline-flex;align-items:center;gap:.45rem;"><span class="user-dot"></span><span id="topbar-user-name">${escapeHtml(displayName || "Mon compte")}</span></span>
                <span aria-hidden="true">▾</span>
              </button>
              <div class="account-dropdown" id="account-dropdown" hidden>
                <button type="button" class="dropdown-item" id="toggle-profile-btn">Mon profil</button>
                <a class="dropdown-item" href="/dashboard">Dashboard</a>
                <a class="dropdown-item" href="/">Analyseur .FIT</a>
                <a class="dropdown-item" href="/privacy" data-i18n="privacy">Confidentialité</a>
                <div class="dropdown-sep"></div>
                <a class="dropdown-item" href="/auth/garmin/logout" data-i18n="nav_logout">Fermer ma session</a>
                <button type="button" class="dropdown-item" data-open-modal="unlink" data-i18n="nav_unlink">Dissocier mon compte Garmin</button>
                <button type="button" class="dropdown-item danger" data-open-modal="delete" data-i18n="nav_delete">Supprimer mes données</button>
              </div>
            </div>
          </div>
        </nav>
      </div>
    </header>

    <main id="main-content" class="container" tabindex="-1">
      <section class="card" id="profile-drawer" style="display:none;margin-top:0;margin-bottom:1rem;">
        <div class="profile-hero" style="margin-bottom:.9rem;">
          <div class="profile-left">
            <div class="avatar" id="avatar-initials" style="width:42px;height:42px;font-size:1rem;">${escapeHtml(avatarInitials)}</div>
            <div>
              <h1 class="profile-name" id="greeting" style="font-size:1.15rem;"></h1>
              <div class="profile-sub"><span id="profile-meta"></span></div>
            </div>
          </div>
        </div>
        <form id="profile-form">
          <div class="form-grid">
            <div class="field">
              <label data-i18n="lbl_name">Prénom / Nom</label>
              <input id="inp-name" type="text" placeholder="Prénom ou pseudo" value="${escapeHtml(displayName)}" />
            </div>
            <div class="field">
              <label data-i18n="lbl_sport">Sport principal</label>
              <select id="inp-sport">
                <option value="running" ${primarySport === "running" ? "selected" : ""}>Running</option>
                <option value="trail_running" ${primarySport === "trail_running" ? "selected" : ""}>Trail Running</option>
                <option value="cycling" ${primarySport === "cycling" ? "selected" : ""}>Cycling</option>
                <option value="triathlon" ${primarySport === "triathlon" ? "selected" : ""}>Triathlon</option>
                <option value="hiking" ${primarySport === "hiking" ? "selected" : ""}>Hiking</option>
              </select>
            </div>
            <div class="field">
              <label data-i18n="lbl_city">Ville</label>
              <input id="inp-city" type="text" placeholder="Votre ville" value="${escapeHtml(homeCity)}" />
            </div>
            <div class="field">
              <label data-i18n="lbl_goal">Objectif hebdo (km)</label>
              <input id="inp-goal" type="number" min="0" max="500" step="1" placeholder="40" value="${escapeHtml(weeklyGoalKm)}" />
            </div>
          </div>
          <div class="cta-row" style="margin-top:.9rem;">
            <button type="submit" class="btn-primary" data-i18n="btn_save">Enregistrer</button>
            <span id="profile-status" style="font-size:.84rem;color:var(--muted);"></span>
          </div>
        </form>
        <div class="account-actions-box" aria-label="Account and data actions">
          <span style="font-size:.8rem;color:var(--muted);margin-right:.25rem;" data-i18n="acct_section">Compte &amp; données :</span>
          <a class="rt-btn-secondary" href="/auth/garmin/logout" style="text-decoration:none;" data-i18n="nav_logout">Fermer ma session</a>
          <button type="button" class="rt-btn-warn" data-open-modal="unlink" data-i18n="nav_unlink">Dissocier mon compte Garmin</button>
          <button type="button" class="rt-btn-danger" data-open-modal="delete" data-i18n="nav_delete">Supprimer mes données</button>
        </div>
      </section>

      ${
        activities.length === 0
          ? `<section class="card rt-welcome-card" aria-labelledby="welcome-title">
              <div class="rt-welcome-copy">
                <h1 id="welcome-title" data-i18n="welcome_title">Vérifiez une sortie passée dès maintenant</h1>
                <p data-i18n="welcome_desc">Vos futures activités arriveront automatiquement ici après chaque synchronisation Garmin. L'historique passé n'est pas transféré automatiquement.</p>
                <p class="rt-welcome-note" data-i18n="welcome_note">Pour contrôler une ancienne sortie, importez son fichier .FIT depuis votre ordinateur ou Garmin Connect.</p>
              </div>
              <div class="rt-welcome-actions">
                <a class="btn-primary" href="/#fit-input" data-href-fr="/#fit-input" data-href-en="/en#fit-input" data-i18n="empty_act_cta">Choisir un fichier .FIT</a>
              </div>
            </section>`
          : `<div class="kpi-grid">
              <div class="kpi">
                <div class="kpi-label" data-i18n="kpi_acts">Activités synchronisées</div>
                <div class="kpi-value">${activityCount}</div>
                <div class="kpi-sub">${totalKm.toFixed(1)} km</div>
              </div>
              <div class="kpi">
                <div class="kpi-label" data-i18n="kpi_processed">Traitées (RetraceIt)</div>
                <div class="kpi-value" style="color:var(--good-fg);">${processedCount}<span style="font-size:1rem;color:var(--muted);font-weight:500;"> / ${activityCount}</span></div>
                <div class="kpi-sub" data-i18n="kpi_processed_sub" data-dem="${demCount}" data-local="${localCount}">MNT : ${demCount} · Local : ${localCount}</div>
              </div>
              <div class="kpi">
                <div class="kpi-label" data-i18n="kpi_anomalies">Anomalies détectées</div>
                <div class="kpi-value" style="color:${anomaliesTotal > 0 ? "var(--warn-fg)" : "var(--good-fg)"};">${anomaliesTotal}</div>
                <div class="kpi-sub">${negTotal} pts &lt; 0 m</div>
              </div>
              <div class="kpi">
                <div class="kpi-label" data-i18n="kpi_avg_score">Score moyen</div>
                <div class="kpi-value" style="color:${avgScColor};">${avgScA != null ? `${avgScA}<span style="font-size:1rem;color:var(--muted);font-weight:500;">/100</span>` : "—"}</div>
                <div class="kpi-sub">${avgScB != null && avgScA != null ? `<span data-i18n="kpi_avg_before">Brut</span> ${avgScB} → ${avgScA}/100` : "—"}</div>
              </div>
            </div>`
      }

      <div class="tabs-card">
        <div class="tabs-head" role="tablist" aria-label="Vues du tableau de bord" data-i18n-aria-label="tabs_aria">
          <button type="button" class="tab-attach active" role="tab" id="tab-acts" aria-controls="dtab-acts" aria-selected="true" tabindex="0" data-dtab="acts" data-i18n="tab_acts">Activités (${activityCount})</button>
          <button type="button" class="tab-attach" role="tab" id="tab-health" aria-controls="dtab-health" aria-selected="false" tabindex="-1" data-dtab="health" data-i18n="tab_health">Santé &amp; Récupération (${mergedHealth.length} j)</button>
        </div>

        <div class="tab-body" id="dtab-acts" role="tabpanel" aria-labelledby="tab-acts" tabindex="0">
          ${activities.length > 0 ? `<div class="profile-hero" style="margin-bottom:.75rem;">
            <span style="font-size:.82rem;color:var(--muted);" data-i18n="acts_hint">Cliquez sur une sortie pour comparer les données enregistrées par Garmin et la suggestion RetraceIt.</span>
          </div>` : ""}
          <div class="act-list" id="acts-list">${actCards}</div>
          <nav class="rt-pager" id="pager-acts" aria-label="Pagination activités" hidden></nav>
        </div>

        <div class="tab-body" id="dtab-health" role="tabpanel" aria-labelledby="tab-health" tabindex="0" hidden>
        <div class="profile-hero" style="margin-bottom:.75rem;">
          <h2 style="margin:0;" data-i18n="sec_health">Santé &amp; Récupération (${mergedHealth.length} j)</h2>
          <div class="control-group" aria-label="Période radar">
            <button type="button" class="ctrl-btn active" data-radar="last">${latestHealthDateLabel ? `Dernier jour complet (${escapeHtml(latestHealthDateLabel)})` : "Dernier jour complet"}</button>
            <button type="button" class="ctrl-btn" data-radar="7d">7j</button>
          </div>
        </div>
        ${
          mergedHealth.length
            ? `<div class="health-viz-grid">
                <div class="radar-wrap">
                  <div id="radar-last">${buildRadarSvg(radarAxesLast)}</div>
                  <div id="radar-7d" style="display:none;">${buildRadarSvg(radarAxes7)}</div>
                  <div class="radar-legend">
                    <span><span class="radar-dot" style="background:#34d399;"></span><span id="radar-label" data-label-last="${escapeHtml(latestHealthDateLabel ? `Dernier jour complet (${latestHealthDateLabel})` : "Dernier jour complet")}" data-label-7d="${escapeHtml(recent7RangeLabel ? `7 derniers jours complets (${recent7RangeLabel})` : "7 derniers jours complets")}">${escapeHtml(latestHealthDateLabel ? `Dernier jour complet (${latestHealthDateLabel})` : "Dernier jour complet")}</span></span>
                    <span><span class="radar-dot" style="background:#a1a1aa;"></span>Ta référence</span>
                  </div>
                </div>
                <div class="spark-grid">
                  <div class="spark-card">
                    <div class="spark-head"><strong>${latestHrvVal != null ? `${Math.round(latestHrvVal)} ms` : "—"}</strong><span>HRV nocturne (${latestHrvEntry.date ? escapeHtml(fmtShortDate(latestHrvEntry.date)) : "dernier"} · réf. ${avg(hrvAll) ? Math.round(avg(hrvAll)) : "—"} ms)</span></div>
                    ${hrvSpark}
                  </div>
                  <div class="spark-card">
                    <div class="spark-head"><strong>${latestRhrVal != null ? `${Math.round(latestRhrVal)} bpm` : "—"}</strong><span>FC de repos (${latestRhrEntry.date ? escapeHtml(fmtShortDate(latestRhrEntry.date)) : "dernier"} · réf. ${avg(rhrAll) ? avg(rhrAll).toFixed(1) : "—"} bpm)</span></div>
                    ${rhrSpark}
                  </div>
                  <div class="spark-card">
                    <div class="spark-head"><strong>${latestSleepVal != null ? `${latestSleepVal.toFixed(1)} h` : "—"}</strong><span>Sommeil (${latestSleepEntry.date ? escapeHtml(fmtShortDate(latestSleepEntry.date)) : "dernier"} · réf. ${avg(sleepAll) ? avg(sleepAll).toFixed(1) : "—"} h)</span></div>
                    ${sleepSpark}
                  </div>
                </div>
              </div>
              <div class="health-day-list" id="health-list">${healthCards}</div>
              <nav class="rt-pager" id="pager-health" aria-label="Pagination santé" hidden></nav>`
            : `<p style="color:var(--muted);margin:0;" data-i18n="empty_health">Aucune donnée santé reçue pour l'instant (sommeil, FC repos, HRV, stress et Body Battery arriveront automatiquement après synchronisation Garmin).</p>`
        }
        </div>
      </div>

    </main>

    <footer>
      Smart Solutions · <a href="/privacy" data-i18n="nav_privacy">Confidentialité</a> · <a href="mailto:retraceit@smartsolutionz.fr">retraceit@smartsolutionz.fr</a> · <span id="visit-counter" title="Visites cumulées du site public (lecture seule, sans cookie)" style="display:inline-flex;align-items:center;gap:.3rem;font-variant-numeric:tabular-nums;color:var(--muted);" aria-label="Visites cumulées"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg><span id="visit-count">—</span></span>
    </footer>

    <dialog class="rt-modal" id="modal-unlink" aria-labelledby="unlink-title">
      <h3 id="unlink-title" data-i18n="unlink_title">Dissocier mon compte Garmin</h3>
      <p data-i18n="unlink_desc">Cette action révoque l'accès OAuth RetraceIt chez Garmin (au mieux), efface les jetons enregistrés et arrête immédiatement la synchronisation future.</p>
      <ul>
        <li data-i18n="unlink_b1">Votre historique et votre profil déjà hébergés sur RetraceIt restent enregistrés, sauf si vous demandez leur suppression ou si Garmin envoie une notification externe de désinscription (deregistrations) après révocation depuis Garmin Connect.</li>
        <li data-i18n="unlink_b2">Aucune nouvelle activité ni donnée santé ne sera synchronisée (même si la révocation distante chez Garmin échoue).</li>
        <li data-i18n="unlink_b3">Vos données dans Garmin Connect ne sont ni modifiées ni supprimées.</li>
      </ul>
      <div class="rt-modal-status" id="unlink-status" role="status" aria-live="polite"></div>
      <div class="rt-modal-actions">
        <button type="button" class="rt-btn-secondary" data-close-modal="unlink" data-i18n="btn_cancel">Annuler</button>
        <button type="button" class="rt-btn-warn" id="confirm-unlink-btn" data-i18n="btn_confirm_unlink">Dissocier Garmin</button>
      </div>
    </dialog>

    <dialog class="rt-modal" id="modal-delete" aria-labelledby="delete-title">
      <h3 id="delete-title" data-i18n="delete_title">Supprimer mes données RetraceIt</h3>
      <p data-i18n="delete_desc">Cette action est définitive. Elle révoque la liaison Garmin (au mieux) et supprime toutes vos données hébergées sur RetraceIt.</p>
      <ul>
        <li data-i18n="delete_b1">Votre profil, vos activités et vos données santé hébergés sont supprimés définitivement.</li>
        <li data-i18n="delete_b2">Votre session est fermée sur cet appareil.</li>
        <li data-i18n="delete_b3">Vos données dans Garmin Connect ne sont ni modifiées ni supprimées.</li>
      </ul>
      <div class="rt-modal-status" id="delete-status" role="status" aria-live="polite"></div>
      <div class="rt-modal-actions">
        <button type="button" class="rt-btn-secondary" data-close-modal="delete" data-i18n="btn_cancel">Annuler</button>
        <a class="rt-btn-secondary" id="delete-home-link" href="/" style="display:none;text-decoration:none;" data-i18n="btn_back_home">Retour à l'accueil</a>
        <button type="button" class="rt-btn-danger" id="confirm-delete-btn" data-i18n="btn_confirm_delete">Supprimer définitivement</button>
      </div>
    </dialog>

    <script>
      const INIT = ${initialData};
      const I18N = {
        fr: {
          skip_link: "Aller au contenu principal",
          menu_btn: "Menu",
          menu_open: "Ouvrir le menu de navigation",
          menu_close: "Fermer le menu de navigation",
          nav_aria: "Navigation principale",
          lang_label: "Langue",
          theme_label: "Thème",
          theme_toggle_aria: "Changer de thème",
          theme_dark: "Sombre",
          theme_light: "Clair",
          privacy_short: "Confidentialité",
          nav_analyzer: "Analyseur .FIT",
          nav_logout: "Fermer ma session",
          nav_unlink: "Dissocier mon compte Garmin",
          nav_delete: "Supprimer mes données",
          acct_section: "Compte & données :",
          unlink_title: "Dissocier mon compte Garmin",
          unlink_desc: "Cette action révoque l'accès OAuth RetraceIt chez Garmin (au mieux), efface les jetons enregistrés et arrête immédiatement la synchronisation future.",
          unlink_b1: "Votre historique et votre profil déjà hébergés sur RetraceIt restent enregistrés, sauf si vous demandez leur suppression ou si Garmin envoie une notification externe de désinscription (deregistrations) après révocation depuis Garmin Connect.",
          unlink_b2: "Aucune nouvelle activité ni donnée santé ne sera synchronisée (même si la révocation distante chez Garmin échoue).",
          unlink_b3: "Vos données dans Garmin Connect ne sont ni modifiées ni supprimées.",
          btn_confirm_unlink: "Dissocier Garmin",
          delete_title: "Supprimer mes données RetraceIt",
          delete_desc: "Cette action est définitive. Elle révoque la liaison Garmin (au mieux) et supprime toutes vos données hébergées sur RetraceIt.",
          delete_b1: "Votre profil, vos activités et vos données santé hébergés sont supprimés définitivement.",
          delete_b2: "Votre session est fermée sur cet appareil.",
          delete_b3: "Vos données dans Garmin Connect ne sont ni modifiées ni supprimées.",
          btn_confirm_delete: "Supprimer définitivement",
          btn_cancel: "Annuler",
          btn_back_home: "Retour à l'accueil",
          working: "Traitement en cours…",
          unlink_ok: "Compte Garmin dissocié et synchronisation arrêtée immédiatement. Votre historique RetraceIt reste enregistré sauf demande de suppression ou notification externe de désinscription Garmin (deregistrations). Vos données Garmin Connect restent intactes.",
          unlink_partial: "Révocation distante chez Garmin échouée (état partiel 207). Toutefois, vos jetons locaux sont effacés et la synchronisation future est immédiatement arrêtée. Votre historique RetraceIt reste enregistré sauf demande de suppression ou notification externe de désinscription Garmin après révocation depuis Garmin Connect.",
          unlink_err: "Impossible de dissocier le compte Garmin pour l'instant. Aucune donnée n'a été supprimée.",
          delete_ok: "Vos données RetraceIt ont été supprimées et votre session est fermée. Redirection…",
          delete_partial_ok_db: "Vos données RetraceIt sont supprimées et votre session est fermée, mais la révocation chez Garmin a échoué. Pensez à révoquer RetraceIt dans Garmin Connect.",
          delete_partial_ok_garmin: "L'accès Garmin a été révoqué, mais la suppression en base a échoué. Réessayez ou contactez retraceit@smartsolutionz.fr.",
          delete_err: "La suppression a échoué. Votre session reste ouverte pour vous permettre de réessayer.",
          edit_profile: "Modifier le profil",
          lbl_name: "Prénom / Nom",
          lbl_sport: "Sport principal",
          lbl_city: "Ville",
          lbl_goal: "Objectif hebdo (km)",
          btn_save: "Enregistrer",
          saved: "Profil enregistré ✓",
          save_err: "Erreur lors de la sauvegarde.",
          greet_empty: "Bonjour, athlète",
          greet_name: (n) => "Bonjour, " + n,
          goal_fmt: (g) => "Objectif " + g + " km/sem",
          kpi_acts: "Activités synchronisées",
          kpi_processed: "Traitées (RetraceIt)",
          kpi_anomalies: "Anomalies détectées",
          kpi_avg_score: "Score moyen",
          kpi_avg_before: "Brut",
          kpi_latest: "Dernière valeur reçue",
          tabs_aria: "Vues du tableau de bord",
          tab_acts: "Activités (${activityCount})",
          tab_health: "Santé & Récupération (${mergedHealth.length} j)",
          welcome_title: "Vérifiez une sortie passée dès maintenant",
          welcome_desc: "Vos futures activités arriveront automatiquement ici après chaque synchronisation Garmin. L'historique passé n'est pas transféré automatiquement.",
          welcome_note: "Pour contrôler une ancienne sortie, importez son fichier .FIT depuis votre ordinateur ou Garmin Connect.",
          empty_act_title: "Aucune activité synchronisée pour l'instant",
          empty_act_cta: "Choisir un fichier .FIT",
          acts_hint: "Cliquez sur une sortie pour comparer les données Garmin et le résultat calculé par RetraceIt. Garmin Connect n’est jamais modifié.",
          lbl_observed: "Garmin (original)",
          lbl_suggested: "Analysé par RetraceIt",
          badge_pending: "Non traité · GPS en attente",
          badge_proc_local: "Traité · Local",
          badge_proc_dem: "Traité · MNT",
          pill_dem_done: "MNT appliqué",
          pill_dem_missing: "Sans MNT",
          act_see_detail: "Voir le détail",
          act_pending_hint: "Trace GPS non reçue — utilisez le .FIT original",
          act_open_hint: "Carte & diff →",
          sec_acts: "Activités reçues (${activities.length})",
          sec_health: "Santé & Récupération (${mergedHealth.length} j)",
          sec_webhooks: "Configuration technique · Garmin",
          th_name: "Nom",
          th_dur: "Durée",
          th_steps: "Pas",
          empty_act: "Vos futures sorties Garmin apparaîtront ici automatiquement après votre prochaine synchronisation. En attendant, vous pouvez vérifier tout de suite une sortie passée avec son fichier .FIT.",
          empty_health: "Aucune donnée santé reçue pour l'instant (sommeil, FC repos, HRV, stress et Body Battery arriveront automatiquement après synchronisation Garmin).",
          privacy: "Politique de confidentialité",
          nav_privacy: "Confidentialité",
        },
        en: {
          skip_link: "Skip to main content",
          menu_btn: "Menu",
          menu_open: "Open navigation menu",
          menu_close: "Close navigation menu",
          nav_aria: "Primary navigation",
          lang_label: "Language",
          theme_label: "Theme",
          theme_toggle_aria: "Toggle theme",
          theme_dark: "Dark",
          theme_light: "Light",
          privacy_short: "Privacy",
          nav_analyzer: ".FIT Analyzer",
          nav_logout: "Sign out (this device)",
          nav_unlink: "Unlink Garmin account",
          nav_delete: "Delete my data",
          acct_section: "Account & data:",
          unlink_title: "Unlink Garmin account",
          unlink_desc: "This revokes RetraceIt's OAuth registration with Garmin (best effort), removes stored tokens, and stops future sync immediately.",
          unlink_b1: "Already-stored RetraceIt history and profile remain saved unless you request deletion or Garmin sends an external deregistration notification (deregistrations) after revoking access from Garmin Connect.",
          unlink_b2: "No new activities or health data will be synced (even if remote Garmin revocation fails).",
          unlink_b3: "Data inside your Garmin Connect account is not modified or deleted.",
          btn_confirm_unlink: "Unlink Garmin",
          delete_title: "Delete my RetraceIt data",
          delete_desc: "This action is permanent. It revokes the Garmin link (best effort) and deletes all data hosted on RetraceIt.",
          delete_b1: "Your hosted profile, activities, and health records are permanently deleted.",
          delete_b2: "Your session is signed out on this device.",
          delete_b3: "Data inside your Garmin Connect account is not modified or deleted.",
          btn_confirm_delete: "Delete permanently",
          btn_cancel: "Cancel",
          btn_back_home: "Back to home",
          working: "Processing…",
          unlink_ok: "Garmin account unlinked and future sync stopped immediately. Already-stored RetraceIt history remains saved unless you request deletion or Garmin sends an external deregistration notification (deregistrations). Your Garmin Connect data remains untouched.",
          unlink_partial: "Remote Garmin revocation failed (partial 207). However, local tokens are cleared and future sync is stopped immediately. Already-stored RetraceIt history remains saved unless you request deletion or Garmin sends an external deregistration notification after revoking access in Garmin Connect.",
          unlink_err: "Could not unlink your Garmin account right now. No data was deleted.",
          delete_ok: "Your RetraceIt data has been deleted and your session is closed. Redirecting…",
          delete_partial_ok_db: "Your RetraceIt data was deleted and your session is closed, but Garmin revocation failed. Please revoke RetraceIt in Garmin Connect settings.",
          delete_partial_ok_garmin: "Garmin access was revoked, but database deletion failed. Please retry or contact retraceit@smartsolutionz.fr.",
          delete_err: "Deletion failed. Your session remains open so you can retry.",
          edit_profile: "Edit profile",
          lbl_name: "First / Display name",
          lbl_sport: "Primary sport",
          lbl_city: "City",
          lbl_goal: "Weekly goal (km)",
          btn_save: "Save profile",
          saved: "Profile saved ✓",
          save_err: "Failed to save profile.",
          greet_empty: "Welcome, athlete",
          greet_name: (n) => "Welcome back, " + n,
          goal_fmt: (g) => "Goal " + g + " km/wk",
          kpi_acts: "Synced activities",
          kpi_processed: "Processed (RetraceIt)",
          kpi_anomalies: "Anomalies detected",
          kpi_avg_score: "Average score",
          kpi_avg_before: "Raw",
          kpi_latest: "Latest received value",
          tabs_aria: "Dashboard views",
          tab_acts: "Activities (${activityCount})",
          tab_health: "Health & Recovery (${mergedHealth.length} d)",
          welcome_title: "Check a past activity right now",
          welcome_desc: "Future workouts will appear here automatically after each Garmin sync. Past history is not transferred automatically.",
          welcome_note: "To check an earlier workout, upload its .FIT file from your computer or Garmin Connect.",
          empty_act_title: "No synced activities yet",
          empty_act_cta: "Choose a .FIT file",
          acts_hint: "Select a workout to compare Garmin data with the RetraceIt result. Garmin Connect is never modified.",
          lbl_observed: "Garmin (original)",
          lbl_suggested: "Analyzed by RetraceIt",
          badge_pending: "Not processed · GPS pending",
          badge_proc_local: "Processed · Local",
          badge_proc_dem: "Processed · DEM",
          pill_dem_done: "DEM applied",
          pill_dem_missing: "No DEM",
          act_see_detail: "View details",
          act_pending_hint: "GPS track not received — use the original .FIT",
          act_open_hint: "Map & diff →",
          sec_acts: "Received activities (${activities.length})",
          sec_health: "Health & Recovery (${mergedHealth.length} d)",
          sec_webhooks: "Technical setup · Garmin",
          th_name: "Name",
          th_dur: "Duration",
          th_steps: "Steps",
          empty_act: "Future Garmin workouts will appear here automatically after your next sync. In the meantime, you can check a past workout right away with its .FIT file.",
          empty_health: "No health data received yet (sleep, resting HR, HRV, stress, and Body Battery arrive automatically after Garmin sync).",
          privacy: "Privacy Policy",
          nav_privacy: "Privacy",
        },
      };

      let profileState = { ...INIT };
      let lang = localStorage.getItem("rt_lang") || INIT.preferredLang || "fr";

      function updateThemeLabel() {
        const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        const dict = I18N[lang];
        const textEl = document.getElementById("theme-toggle-text");
        if (textEl) textEl.textContent = theme === "light" ? dict.theme_light : dict.theme_dark;
        const themeColor = document.querySelector('meta[name="theme-color"]');
        if (themeColor) themeColor.setAttribute("content", theme === "light" ? "#fafafa" : "#070709");
      }

      function updateMenuAriaLabel(isOpen) {
        const mt = document.getElementById("nav-menu-toggle");
        if (!mt) return;
        const dict = I18N[lang];
        mt.setAttribute("aria-label", isOpen ? dict.menu_close : dict.menu_open);
      }

      function applyLang(l) {
        lang = l === "en" ? "en" : "fr";
        localStorage.setItem("rt_lang", lang);
        document.documentElement.lang = lang;
        document.querySelectorAll("[data-lang]").forEach((b) => {
          const isActive = b.dataset.lang === lang;
          b.classList.toggle("active", isActive);
          b.setAttribute("aria-pressed", String(isActive));
        });
        const dict = I18N[lang];
        document.querySelectorAll("[data-i18n]").forEach((el) => {
          const key = el.getAttribute("data-i18n");
          if (typeof dict[key] === "string") {
            const sc = el.getAttribute("data-score");
            el.textContent = sc != null ? dict[key] + " · " + sc + "/100" : dict[key];
          }
          if (key === "kpi_processed_sub") {
            const dem = el.getAttribute("data-dem") || "0";
            const loc = el.getAttribute("data-local") || "0";
            el.textContent = (lang === "en" ? "DEM: " : "MNT : ") + dem + " · Local: " + loc;
          }
        });
        document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
          const key = el.getAttribute("data-i18n-aria-label");
          if (typeof dict[key] === "string") el.setAttribute("aria-label", dict[key]);
        });
        document.querySelectorAll("[data-href-fr][data-href-en]").forEach((el) => {
          el.setAttribute("href", lang === "en" ? el.getAttribute("data-href-en") : el.getAttribute("data-href-fr"));
        });
        const mt = document.getElementById("nav-menu-toggle");
        if (mt) updateMenuAriaLabel(mt.getAttribute("aria-expanded") === "true");
        updateThemeLabel();
        renderProfileHeader();
      }

      function renderProfileHeader() {
        const dict = I18N[lang];
        const name = (profileState.displayName || "").trim();
        document.getElementById("greeting").textContent = name ? dict.greet_name(name) : dict.greet_empty;
        const initials = name ? name.split(/\\s+/).slice(0, 2).map((p) => p[0].toUpperCase()).join("") : "AT";
        document.getElementById("avatar-initials").textContent = initials;
        const parts = [];
        if (profileState.primarySport) parts.push(profileState.primarySport.replace("_", " "));
        if (profileState.homeCity) parts.push(profileState.homeCity);
        if (profileState.weeklyGoalKm) parts.push(dict.goal_fmt(profileState.weeklyGoalKm));
        document.getElementById("profile-meta").textContent = parts.join(" · ");
        const chipLabel = document.getElementById("topbar-user-name");
        if (chipLabel) chipLabel.textContent = name || (document.documentElement.lang === "en" ? "My account" : "Mon compte");
      }

      document.querySelectorAll("[data-lang]").forEach((btn) =>
        btn.addEventListener("click", () => applyLang(btn.dataset.lang))
      );

      document.getElementById("theme-toggle").addEventListener("click", () => {
        const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
        document.documentElement.setAttribute("data-theme", next);
        localStorage.setItem("rt_theme", next);
        updateThemeLabel();
      });

      const menuToggle = document.getElementById("nav-menu-toggle");
      const menuPanel = document.getElementById("nav-menu-panel");
      const setMenuOpen = (open, restoreFocus = false) => {
        if (!menuToggle || !menuPanel) return;
        menuToggle.setAttribute("aria-expanded", String(open));
        menuPanel.classList.toggle("is-open", open);
        updateMenuAriaLabel(open);
        if (!open) {
          if (accountDrop) {
            accountDrop.hidden = true;
            if (accountBtn) accountBtn.setAttribute("aria-expanded", "false");
          }
          if (restoreFocus) menuToggle.focus();
        }
      };

      const accountBtn = document.getElementById("account-menu-btn");
      const accountDrop = document.getElementById("account-dropdown");
      if (accountBtn && accountDrop) {
        accountBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const nextOpen = accountDrop.hidden;
          accountDrop.hidden = !nextOpen;
          accountBtn.setAttribute("aria-expanded", String(nextOpen));
        });
        document.addEventListener("click", (e) => {
          if (!accountDrop.hidden && !accountDrop.contains(e.target) && !accountBtn.contains(e.target)) {
            accountDrop.hidden = true;
            accountBtn.setAttribute("aria-expanded", "false");
          }
        });
      }

      if (menuToggle && menuPanel) {
        menuToggle.addEventListener("click", (e) => {
          e.stopPropagation();
          const isOpen = menuToggle.getAttribute("aria-expanded") === "true";
          setMenuOpen(!isOpen);
        });

        document.addEventListener("keydown", (e) => {
          if (e.key !== "Escape") return;
          const anyModalOpen = (modalUnlink && modalUnlink.open) || (modalDelete && modalDelete.open);
          if (anyModalOpen) return;
          if (accountDrop && !accountDrop.hidden) {
            e.preventDefault();
            accountDrop.hidden = true;
            if (accountBtn) {
              accountBtn.setAttribute("aria-expanded", "false");
              if (menuToggle.getAttribute("aria-expanded") !== "true") accountBtn.focus();
              else accountBtn.focus();
            }
            return;
          }
          if (menuToggle.getAttribute("aria-expanded") === "true") {
            e.preventDefault();
            setMenuOpen(false, true);
          }
        });

        document.addEventListener("click", (e) => {
          if (
            menuToggle.getAttribute("aria-expanded") === "true" &&
            !menuPanel.contains(e.target) &&
            !menuToggle.contains(e.target)
          ) {
            setMenuOpen(false);
          }
        });

        window.addEventListener("resize", () => {
          if (window.innerWidth > 640 && menuToggle.getAttribute("aria-expanded") === "true") {
            setMenuOpen(false);
          }
        });
      }

      document.getElementById("toggle-profile-btn").addEventListener("click", () => {
        if (accountDrop) {
          accountDrop.hidden = true;
          if (accountBtn) accountBtn.setAttribute("aria-expanded", "false");
        }
        setMenuOpen(false);
        const d = document.getElementById("profile-drawer");
        if (d) d.style.display = d.style.display === "none" ? "block" : "none";
      });

      const modalUnlink = document.getElementById("modal-unlink");
      const modalDelete = document.getElementById("modal-delete");
      const unlinkStatus = document.getElementById("unlink-status");
      const deleteStatus = document.getElementById("delete-status");
      const confirmUnlinkBtn = document.getElementById("confirm-unlink-btn");
      const confirmDeleteBtn = document.getElementById("confirm-delete-btn");
      const deleteHomeLink = document.getElementById("delete-home-link");

      function openModal(kind) {
        if (accountDrop) {
          accountDrop.hidden = true;
          if (accountBtn) accountBtn.setAttribute("aria-expanded", "false");
        }
        setMenuOpen(false);
        const dlg = kind === "delete" ? modalDelete : modalUnlink;
        if (!dlg) return;
        if (kind === "unlink") {
          unlinkStatus.textContent = "";
          unlinkStatus.className = "rt-modal-status";
          confirmUnlinkBtn.disabled = false;
        } else {
          deleteStatus.textContent = "";
          deleteStatus.className = "rt-modal-status";
          confirmDeleteBtn.disabled = false;
          if (deleteHomeLink) deleteHomeLink.style.display = "none";
        }
        if (typeof dlg.showModal === "function") dlg.showModal();
        else dlg.setAttribute("open", "");
      }

      function closeModal(kind) {
        const dlg = kind === "delete" ? modalDelete : modalUnlink;
        if (!dlg) return;
        if (typeof dlg.close === "function") dlg.close();
        else dlg.removeAttribute("open");
      }

      document.querySelectorAll("[data-open-modal]").forEach((btn) =>
        btn.addEventListener("click", () => openModal(btn.dataset.openModal))
      );
      document.querySelectorAll("[data-close-modal]").forEach((btn) =>
        btn.addEventListener("click", () => closeModal(btn.dataset.closeModal))
      );
      [modalUnlink, modalDelete].forEach((dlg) => {
        if (!dlg) return;
        dlg.addEventListener("click", (e) => {
          if (e.target === dlg) dlg.close();
        });
      });

      if (confirmUnlinkBtn) {
        confirmUnlinkBtn.addEventListener("click", async () => {
          const dict = I18N[lang];
          confirmUnlinkBtn.disabled = true;
          unlinkStatus.className = "rt-modal-status";
          unlinkStatus.textContent = dict.working;
          try {
            const resp = await fetch("/auth/garmin/unlink", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({ confirm: true }),
            });
            const data = await resp.json().catch(() => ({}));
            if (data.ok === true && data.tokens_cleared) {
              unlinkStatus.className = "rt-modal-status ok";
              unlinkStatus.textContent = dict.unlink_ok;
            } else if (data.partial === true && data.tokens_cleared) {
              unlinkStatus.className = "rt-modal-status warn";
              unlinkStatus.textContent = dict.unlink_partial;
            } else {
              unlinkStatus.className = "rt-modal-status err";
              unlinkStatus.textContent = dict.unlink_err;
              confirmUnlinkBtn.disabled = false;
            }
          } catch {
            unlinkStatus.className = "rt-modal-status err";
            unlinkStatus.textContent = dict.unlink_err;
            confirmUnlinkBtn.disabled = false;
          }
        });
      }

      if (confirmDeleteBtn) {
        confirmDeleteBtn.addEventListener("click", async () => {
          const dict = I18N[lang];
          confirmDeleteBtn.disabled = true;
          deleteStatus.className = "rt-modal-status";
          deleteStatus.textContent = dict.working;
          try {
            const resp = await fetch("/auth/garmin/delete", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({ confirm: true }),
            });
            const data = await resp.json().catch(() => ({}));
            if (data.ok === true && data.data_deleted) {
              deleteStatus.className = "rt-modal-status ok";
              deleteStatus.textContent = dict.delete_ok;
              setTimeout(() => { window.location.href = "/"; }, 1200);
            } else if (data.partial === true && data.data_deleted) {
              deleteStatus.className = "rt-modal-status warn";
              deleteStatus.textContent = dict.delete_partial_ok_db;
              if (deleteHomeLink) deleteHomeLink.style.display = "inline-flex";
            } else if (data.partial === true && data.garmin_revoked) {
              deleteStatus.className = "rt-modal-status warn";
              deleteStatus.textContent = dict.delete_partial_ok_garmin;
              confirmDeleteBtn.disabled = false;
            } else {
              deleteStatus.className = "rt-modal-status err";
              deleteStatus.textContent = dict.delete_err;
              confirmDeleteBtn.disabled = false;
            }
          } catch {
            deleteStatus.className = "rt-modal-status err";
            deleteStatus.textContent = dict.delete_err;
            confirmDeleteBtn.disabled = false;
          }
        });
      }

      document.getElementById("profile-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const status = document.getElementById("profile-status");
        const payload = {
          display_name: document.getElementById("inp-name").value,
          primary_sport: document.getElementById("inp-sport").value,
          home_city: document.getElementById("inp-city").value,
          weekly_goal_km: document.getElementById("inp-goal").value,
          preferred_lang: lang,
        };
        const res = await fetch("/api/profile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          profileState = {
            displayName: payload.display_name,
            primarySport: payload.primary_sport,
            homeCity: payload.home_city,
            weeklyGoalKm: payload.weekly_goal_km,
          };
          renderProfileHeader();
          status.textContent = I18N[lang].saved;
        } else {
          status.textContent = I18N[lang].save_err;
        }
      });

      document.querySelectorAll("[data-copy]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await navigator.clipboard.writeText(btn.dataset.copy);
          const orig = btn.textContent;
          btn.textContent = "Copied ✓";
          setTimeout(() => (btn.textContent = orig), 1400);
        });
      });

      document.querySelectorAll("[data-radar]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.radar;
          document.querySelectorAll("[data-radar]").forEach((b) => b.classList.toggle("active", b.dataset.radar === mode));
          const rLast = document.getElementById("radar-last");
          const r7 = document.getElementById("radar-7d");
          const lbl = document.getElementById("radar-label");
          if (rLast && r7) {
            rLast.style.display = mode === "last" ? "block" : "none";
            r7.style.display = mode === "7d" ? "block" : "none";
          }
          if (lbl) lbl.textContent = mode === "last" ? (lbl.dataset.labelLast || "Dernier jour") : (lbl.dataset.label7d || "7 derniers jours");
        });
      });

      const dashboardTabs = Array.from(document.querySelectorAll("[data-dtab]"));
      function setDashboardTab(tab, focusTab = false) {
        const next = tab === "health" ? "health" : "acts";
        localStorage.setItem("rt_dtab", next);
        dashboardTabs.forEach((b) => {
          const active = b.dataset.dtab === next;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
          b.setAttribute("tabindex", active ? "0" : "-1");
          if (active && focusTab) b.focus();
        });
        const actsEl = document.getElementById("dtab-acts");
        const healthEl = document.getElementById("dtab-health");
        if (actsEl) actsEl.hidden = next !== "acts";
        if (healthEl) healthEl.hidden = next !== "health";
      }
      dashboardTabs.forEach((btn, idx) => {
        btn.addEventListener("click", () => setDashboardTab(btn.dataset.dtab));
        btn.addEventListener("keydown", (e) => {
          let targetIdx = null;
          if (e.key === "ArrowRight") targetIdx = (idx + 1) % dashboardTabs.length;
          else if (e.key === "ArrowLeft") targetIdx = (idx - 1 + dashboardTabs.length) % dashboardTabs.length;
          else if (e.key === "Home") targetIdx = 0;
          else if (e.key === "End") targetIdx = dashboardTabs.length - 1;
          else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setDashboardTab(btn.dataset.dtab, true);
            return;
          }
          if (targetIdx != null) {
            e.preventDefault();
            setDashboardTab(dashboardTabs[targetIdx].dataset.dtab, true);
          }
        });
      });
      setDashboardTab(localStorage.getItem("rt_dtab") || "acts");

      // Client-side pagination for both tabs (0 extra DB queries / egress)
      function setupPager(listId, itemSelector, pagerId, pageSize) {
        const listEl = document.getElementById(listId);
        const pagerEl = document.getElementById(pagerId);
        if (!listEl || !pagerEl) return () => {};
        const items = Array.from(listEl.querySelectorAll(itemSelector));
        const totalPages = Math.ceil(items.length / pageSize);
        if (totalPages <= 1) {
          pagerEl.hidden = true;
          return () => {};
        }
        let page = 1;
        function render(scrollTop = false) {
          const isEn = document.documentElement.lang === "en";
          const start = (page - 1) * pageSize;
          const end = start + pageSize;
          items.forEach((el, i) => {
            el.hidden = i < start || i >= end;
          });
          pagerEl.hidden = false;
          pagerEl.innerHTML =
            '<button type="button" class="rt-btn-secondary rt-pager-btn" data-dir="prev"' + (page <= 1 ? " disabled" : "") + ">" +
              (isEn ? "← Previous" : "← Précédent") +
            "</button>" +
            '<span class="rt-pager-info">' +
              (isEn ? "Page " : "Page ") + page + " / " + totalPages + " (" + items.length + ")" +
            "</span>" +
            '<button type="button" class="rt-btn-secondary rt-pager-btn" data-dir="next"' + (page >= totalPages ? " disabled" : "") + ">" +
              (isEn ? "Next →" : "Suivant →") +
            "</button>";
          pagerEl.querySelectorAll("button[data-dir]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const dir = btn.getAttribute("data-dir");
              if (dir === "prev" && page > 1) page -= 1;
              else if (dir === "next" && page < totalPages) page += 1;
              else return;
              render(true);
            });
          });
          if (scrollTop) {
            const card = listEl.closest(".tabs-card");
            if (card && card.scrollIntoView) card.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }
        render(false);
        return () => render(false);
      }

      const refreshActsPager = setupPager("acts-list", ":scope > .act-card", "pager-acts", 10);
      const refreshHealthPager = setupPager("health-list", ":scope > *", "pager-health", 7);

      // Re-localize pager labels on language toggle
      document.querySelectorAll("[data-lang]").forEach((btn) => {
        btn.addEventListener("click", () => {
          setTimeout(() => {
            refreshActsPager();
            refreshHealthPager();
          }, 0);
        });
      });

      applyLang(lang);

      // Read-only anonymous visit count (does not increment on dashboard views)
      fetch("/api/visits")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          const el = document.getElementById("visit-count");
          if (el && d && typeof d.count === "number") {
            el.textContent = d.count.toLocaleString(lang === "en" ? "en-US" : "fr-FR");
          }
        })
        .catch(() => {});
    </script>
  </body>
</html>`);
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Dashboard database error.");
  }
};
