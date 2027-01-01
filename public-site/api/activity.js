const { getSql, ensureSchema, verifySession, verifySessionPayload } = require("./_lib/db");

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

module.exports = async (req, res) => {
  const uid = verifySession(req);
  if (!uid) {
    res.statusCode = 302;
    res.setHeader("Location", "/auth/garmin/login");
    res.end();
    return;
  }
  const session = verifySessionPayload(req);
  const chipName = (session && session.name) || `Garmin · ${uid.slice(0, 8)}`;

  const url = new URL(req.url, `https://${req.headers.host || "retraceit.smartsolutionz.fr"}`);
  const id = String(url.searchParams.get("id") || "").trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    res.statusCode = 400;
    res.end("Invalid activity id");
    return;
  }

  try {
    const sql = getSql();
    await ensureSchema(sql);
    const rows = await sql`
      SELECT id, name, sport, start_time_seconds, duration_seconds, distance_meters,
             elevation_gain_meters, avg_hr, max_hr, track_json
      FROM garmin_activities
      WHERE garmin_user_id = ${uid} AND id = ${id}
      LIMIT 1
    `;
    if (!rows.length) {
      res.statusCode = 404;
      res.end("Activity not found");
      return;
    }

    const a = rows[0];
    const t = a.track_json || null;
    const dateStr = a.start_time_seconds
      ? new Date(Number(a.start_time_seconds) * 1000).toISOString().slice(0, 16).replace("T", " ")
      : "—";
    const distKm = a.distance_meters ? `${(Number(a.distance_meters) / 1000).toFixed(2)} km` : "—";
    const durStr = fmtDuration(Number(a.duration_seconds || 0));
    const paceStr =
      a.distance_meters && a.duration_seconds && a.distance_meters > 100
        ? (() => {
            const spk = Number(a.duration_seconds) / (Number(a.distance_meters) / 1000);
            return `${Math.floor(spk / 60)}:${String(Math.round(spk % 60)).padStart(2, "0")} /km`;
          })()
        : "—";

    const scBefore = t ? Number(t.sc_b ?? 0) : null;
    const scAfter = t ? Number(t.sc_a ?? 0) : null;
    const cls = (s) => (s == null ? "" : s >= 85 ? "badge-good" : s >= 60 ? "badge-warn" : "badge-bad");

    const dpB = t ? Number(t.dp_b ?? 0) : Number(a.elevation_gain_meters ?? 0);
    const dpA = t ? Number(t.dp_a ?? dpB) : dpB;
    const dpGarmin = a.elevation_gain_meters != null ? Number(a.elevation_gain_meters) : null;
    const maxDp = Math.max(dpB, dpA, dpGarmin || 0, 1);

    const negB = t ? Number(t.neg_b ?? 0) : 0;
    const negA = t ? Number(t.neg_a ?? 0) : 0;
    const maxNeg = Math.max(negB, negA, 1);

    const anB = t ? Number(t.an_b ?? 0) : 0;
    const anA = t ? Number(t.an_a ?? 0) : 0;
    const maxAn = Math.max(anB, anA, 1);

    const isOptimized = t != null && scAfter != null && scAfter >= 90 && anA === 0;
    const anomMeta = {
      altitude_drift: { label: "Dérive baro", cls: "badge-bad" },
      altitude_slope: { label: "Pente extrême", cls: "badge-warn" },
      gps_jump: { label: "Saut GPS", cls: "badge-bad" },
      signal_gap: { label: "Trou signal", cls: "badge-muted" },
      pace: { label: "Allure", cls: "badge-warn" },
    };
    const anomCounts = {};
    const anomList = t && Array.isArray(t.anoms) ? t.anoms : [];
    for (const an of anomList) anomCounts[an.k] = (anomCounts[an.k] || 0) + 1;
    const summaryChips = Object.entries(anomCounts)
      .map(([k, count]) => {
        const meta = anomMeta[k] || { label: k, cls: "badge-warn" };
        return `<span class="badge ${meta.cls}">${count} × ${escapeHtml(meta.label)}</span>`;
      })
      .join(" ");

    const anomRows = anomList.length
      ? anomList
          .map((an, i) => {
            const meta = anomMeta[an.k] || { label: an.k, cls: "badge-warn" };
            const hiddenAttr = i >= 8 ? " class=\"anom-extra\" hidden" : "";
            return `<tr${hiddenAttr}><td><span class="badge ${meta.cls}">${escapeHtml(meta.label)}</span></td><td><code>#${escapeHtml(an.s)}–${escapeHtml(an.e)}</code></td><td>${escapeHtml(an.m)}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="3" style="color:var(--muted);">Aucune anomalie détectée sur cette activité.</td></tr>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "private, max-age=120, stale-while-revalidate=600");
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
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="icon" type="image/png" href="/logo.png" />
    <link rel="shortcut icon" href="/favicon.ico" />
    <link rel="apple-touch-icon" href="/logo.png" />
    <title>${escapeHtml(a.name || a.sport || id)} — RetraceIt</title>
    <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="" />
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>
    <link rel="stylesheet" href="/site.css" />
    <style>
      .rt-section-kicker {
        display: inline-flex; align-items: center; gap: .35rem; font-size: .72rem; font-weight: 600;
        text-transform: uppercase; letter-spacing: .04em; color: var(--muted);
        margin-bottom: .5rem;
      }
      .rt-section-kicker.suggested { color: #38bdf8; }
    </style>
    <script>
      document.documentElement.setAttribute("data-theme", localStorage.getItem("rt_theme") || "dark");
    </script>
  </head>
  <body>
    <a class="skip-link" href="#main-content">Aller au contenu principal</a>

    <header class="topbar">
      <div class="topbar-inner">
        <a class="brand" href="/dashboard">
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
          <span class="nav-menu-label">Menu</span>
        </button>

        <nav class="topbar-right" id="nav-menu-panel" aria-label="Navigation principale">
          <div class="nav-links-group">
            <a class="nav-link" href="/">Analyseur .FIT</a>
            <a class="nav-link active" href="/dashboard" aria-current="page">Dashboard</a>
            <a class="nav-link" href="/privacy">Confidentialité</a>
          </div>
          <div class="nav-controls-group">
            <a class="user-chip" href="/dashboard"><span class="user-dot"></span><span>${escapeHtml(chipName)}</span></a>
            <div class="nav-pref-row">
              <span class="nav-pref-label">Thème</span>
              <div class="control-group" role="group" aria-label="Thème">
                <button type="button" class="ctrl-btn theme-btn" id="theme-toggle" aria-label="Changer de thème">
                  <span aria-hidden="true">☀︎ / ☾</span>
                  <span class="theme-btn-text" id="theme-toggle-text">Sombre</span>
                </button>
              </div>
            </div>
          </div>
        </nav>
      </div>
    </header>

    <main id="main-content" class="container" tabindex="-1">
      <div class="cta-row" style="justify-content:space-between;margin-bottom:.8rem;">
        <a class="nav-link" href="/dashboard" style="padding-left:0;">← Retour au Dashboard</a>
        <div class="cta-row">
          ${
            isOptimized
              ? `<span class="badge badge-good">Trace optimisée ✓</span>
                 ${t && t.ca && t.ca.length ? `<button type="button" id="btn-gpx" class="btn-primary">Télécharger .GPX</button>` : ""}
                 <a class="btn-secondary" href="/">Choisir le FIT original</a>`
              : `${t && t.ca && t.ca.length ? `<button type="button" id="btn-gpx" class="btn-secondary">Télécharger .GPX</button>` : ""}
                 <a class="btn-primary" href="/">Choisir le FIT original</a>`
          }
        </div>
      </div>

      ${
        t && t.cb && t.cb.length
          ? `<section class="card" style="padding:.85rem;">
              <p style="margin:0 0 .5rem;font-size:.8rem;color:var(--muted);">
                <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:#fb923c;margin-right:4px;"></span>Originale observée (pointillée)
                <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:#38bdf8;margin:0 4px 0 12px;"></span>Suggestion RetraceIt (continue)
              </p>
              <div id="map" class="map-box"></div>
            </section>`
          : `<section class="card">
              <p style="margin:0 0 .35rem;font-weight:600;">Audit GPS en attente</p>
              <p style="margin:0;color:var(--muted);">Cette sortie n'a pas encore de tracé GPS détaillé disponible après synchronisation Garmin. Vous pouvez choisir le fichier .FIT original dans l'analyseur pour la vérifier immédiatement.</p>
            </section>`
      }

      <section class="card">
        <div class="profile-hero">
          <div>
            <div class="rt-section-kicker">Données enregistrées · Garmin Connect</div>
            <h1 style="margin:0;font-size:1.45rem;">${escapeHtml(a.name || a.sport || id)}</h1>
            <p class="profile-sub">${escapeHtml(a.sport || "—")} · ${escapeHtml(dateStr)}${t ? (t.dem ? ' · <span class="badge badge-good">Traité · Recalé MNT</span>' : ' · <span class="badge badge-warn">Traité · Local (sans MNT)</span>') : ' · <span class="badge badge-muted">Non traité</span>'}</p>
          </div>
          ${
            t
              ? `<div style="display:flex;align-items:center;gap:.45rem;flex-wrap:wrap;">
                  <span class="badge ${cls(scBefore)}">Brut ${scBefore}/100</span>
                  <span>→</span>
                  <span class="badge badge-lg ${cls(scAfter)}">Après RetraceIt ${scAfter}/100</span>
                </div>`
              : `<span class="badge badge-muted">Non traité · GPS en attente</span>`
          }
        </div>
        <div class="kpi-grid" style="margin-top:1rem;">
          <div class="kpi"><div class="kpi-label">Distance observée</div><div class="kpi-value">${distKm}</div></div>
          <div class="kpi"><div class="kpi-label">Durée observée</div><div class="kpi-value">${durStr}</div></div>
          <div class="kpi"><div class="kpi-label">Allure moy.</div><div class="kpi-value">${paceStr}</div></div>
          <div class="kpi"><div class="kpi-label">FC moy / max</div><div class="kpi-value">${a.avg_hr ? `${a.avg_hr} / ${a.max_hr || "—"}` : "—"}</div></div>
        </div>
        <p style="margin:.75rem 0 0;font-size:.82rem;color:var(--muted);">Les valeurs enregistrées dans Garmin Connect ne sont jamais modifiées par RetraceIt.</p>
      </section>

      ${
        t
          ? `<section class="card">
              <div class="rt-section-kicker suggested">Résultat suggéré · RetraceIt</div>
              <h3 style="margin-top:0;">Comparatif observé (Garmin) vs suggestion RetraceIt</h3>
              <div class="compare-bars">
                <div class="compare-group">
                  <div class="compare-title">Dénivelé positif (D+)</div>
                  <div class="mini-bar-row"><span>Brut</span><div class="bar-track"><div class="bar-fill bar-orange" style="width:${(dpB / maxDp) * 100}%"></div></div><span>${Math.round(dpB)} m</span></div>
                  ${dpGarmin != null ? `<div class="mini-bar-row"><span>Observé Garmin</span><div class="bar-track"><div class="bar-fill bar-bad" style="width:${(dpGarmin / maxDp) * 100}%"></div></div><span>${Math.round(dpGarmin)} m</span></div>` : ""}
                  <div class="mini-bar-row"><span>Après RetraceIt</span><div class="bar-track"><div class="bar-fill bar-blue" style="width:${(dpA / maxDp) * 100}%"></div></div><span class="good">${Math.round(dpA)} m</span></div>
                </div>
                <div class="compare-group">
                  <div class="compare-title">Points &lt; 0 m</div>
                  <div class="mini-bar-row"><span>Brut</span><div class="bar-track"><div class="bar-fill bar-bad" style="width:${(negB / maxNeg) * 100}%"></div></div><span>${negB}</span></div>
                  <div class="mini-bar-row"><span>Après RetraceIt</span><div class="bar-track"><div class="bar-fill bar-good" style="width:${(negA / maxNeg) * 100}%"></div></div><span>${negA}</span></div>
                </div>
                <div class="compare-group">
                  <div class="compare-title">Anomalies</div>
                  <div class="mini-bar-row"><span>Brutes</span><div class="bar-track"><div class="bar-fill bar-bad" style="width:${(anB / maxAn) * 100}%"></div></div><span>${anB}</span></div>
                  <div class="mini-bar-row"><span>Après RetraceIt</span><div class="bar-track"><div class="bar-fill bar-good" style="width:${(anA / maxAn) * 100}%"></div></div><span>${anA}</span></div>
                </div>
                ${negA > 0 && !t.dem ? `<p style="grid-column:1/-1;margin:.35rem 0 0;padding:.55rem .75rem;border-radius:8px;border:1px solid var(--warn-bd);background:var(--warn-bg);color:var(--warn-fg);font-size:.82rem;"><strong>Recalage terrain (Open-Elevation / MNT) non appliqué :</strong> cette sortie a été traitée uniquement en local, ce qui explique les ${negA} points encore sous 0 m. Pour les corriger, cliquez sur <em>Choisir le FIT original</em> puis activez la comparaison d’altitude.</p>` : ""}
              </div>
            </section>
            <section class="card">
              <h3>Courbe d'altitude — avant (orange) vs après (bleu)</h3>
              <canvas id="elevation-chart" width="900" height="220" class="chart-canvas"></canvas>
            </section>
            <section class="card">
              <div class="profile-hero" style="margin-bottom:.65rem;">
                <h3 style="margin:0;">Anomalies détectées avant correction (${anB})</h3>
                <div style="display:flex;flex-wrap:wrap;gap:.35rem;">${summaryChips}</div>
              </div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>Type</th><th>Segment</th><th>Détail</th></tr></thead>
                  <tbody>${anomRows}</tbody>
                </table>
              </div>
              ${anomList.length > 8 ? `<button type="button" id="toggle-anoms" class="btn-secondary" style="margin-top:.75rem;width:100%;">Voir les ${anomList.length - 8} autres anomalies</button>` : ""}
            </section>`
          : ""
      }
    </main>

    <script>
      function updateThemeLabel() {
        const theme = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        const textEl = document.getElementById("theme-toggle-text");
        if (textEl) textEl.textContent = theme === "light" ? "Clair" : "Sombre";
        const themeColor = document.querySelector('meta[name="theme-color"]');
        if (themeColor) themeColor.setAttribute("content", theme === "light" ? "#fafafa" : "#070709");
      }

      document.getElementById("theme-toggle").addEventListener("click", () => {
        const next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
        document.documentElement.setAttribute("data-theme", next);
        localStorage.setItem("rt_theme", next);
        updateThemeLabel();
      });

      const menuToggle = document.getElementById("nav-menu-toggle");
      const menuPanel = document.getElementById("nav-menu-panel");
      if (menuToggle && menuPanel) {
        const setMenuOpen = (open, restoreFocus = false) => {
          menuToggle.setAttribute("aria-expanded", String(open));
          menuPanel.classList.toggle("is-open", open);
          menuToggle.setAttribute("aria-label", open ? "Fermer le menu de navigation" : "Ouvrir le menu de navigation");
          if (!open && restoreFocus) menuToggle.focus();
        };

        menuToggle.addEventListener("click", (e) => {
          e.stopPropagation();
          const isOpen = menuToggle.getAttribute("aria-expanded") === "true";
          setMenuOpen(!isOpen);
        });

        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && menuToggle.getAttribute("aria-expanded") === "true") {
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

      updateThemeLabel();

      const TRACK = ${JSON.stringify(t)};
      if (TRACK && TRACK.cb && TRACK.cb.length && typeof L !== "undefined") {
        const map = L.map("map");
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
          attribution: "&copy; OpenStreetMap",
          maxZoom: 18,
        }).addTo(map);
        const bLine = L.polyline(TRACK.cb, { color: "#fb923c", weight: 3, dashArray: "6,6", opacity: 0.9 }).addTo(map);
        if (TRACK.ca && TRACK.ca.length) {
          L.polyline(TRACK.ca, { color: "#38bdf8", weight: 3, opacity: 0.95 }).addTo(map);
        }
        map.fitBounds(bLine.getBounds(), { padding: [18, 18] });
      }

      if (TRACK && TRACK.pb && TRACK.pb.length > 1) {
        const canvas = document.getElementById("elevation-chart");
        const ctx = canvas.getContext("2d");
        const all = TRACK.pb.concat(TRACK.pa || []);
        const padL = 50, padR = 14, padT = 14, padB = 26;
        const w = canvas.width - padL - padR, h = canvas.height - padT - padB;
        const maxD = Math.max(...all.map((p) => p[0]), 0.1);
        const minA = Math.min(...all.map((p) => p[1]));
        const maxA = Math.max(...all.map((p) => p[1]), minA + 1);
        const x = (d) => padL + (d / maxD) * w;
        const y = (a) => padT + h - ((a - minA) / (maxA - minA)) * h;
        ctx.strokeStyle = "#27272a";
        ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + h); ctx.lineTo(padL + w, padT + h); ctx.stroke();
        ctx.fillStyle = "#a1a1aa"; ctx.font = "11px ui-sans-serif,system-ui,sans-serif";
        ctx.fillText(Math.round(maxA) + " m", 4, padT + 10);
        ctx.fillText(Math.round(minA) + " m", 4, padT + h);
        ctx.fillText("0 km", padL, canvas.height - 8);
        ctx.fillText(maxD.toFixed(1) + " km", padL + w - 44, canvas.height - 8);
        const plot = (pts, color, dashed) => {
          if (!pts || pts.length < 2) return;
          ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 2;
          if (dashed) ctx.setLineDash([5, 4]);
          ctx.beginPath();
          pts.forEach((p, i) => (i === 0 ? ctx.moveTo(x(p[0]), y(p[1])) : ctx.lineTo(x(p[0]), y(p[1]))));
          ctx.stroke(); ctx.restore();
        };
        plot(TRACK.pb, "#fb923c", true);
        plot(TRACK.pa, "#38bdf8", false);
      }

      const toggleAnoms = document.getElementById("toggle-anoms");
      if (toggleAnoms) {
        toggleAnoms.addEventListener("click", () => {
          document.querySelectorAll(".anom-extra").forEach((el) => (el.hidden = false));
          toggleAnoms.remove();
        });
      }

      const gpxBtn = document.getElementById("btn-gpx");
      if (gpxBtn && TRACK && TRACK.ca) {
        gpxBtn.addEventListener("click", () => {
          const pts = TRACK.ca.map((c, i) => {
            const ele = TRACK.pa && TRACK.pa[i] ? "<ele>" + TRACK.pa[i][1] + "</ele>" : "";
            return '<trkpt lat="' + c[0] + '" lon="' + c[1] + '">' + ele + "</trkpt>";
          }).join("");
          const gpx = '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="RetraceIt"><trk><name>${escapeHtml(a.name || id)}</name><trkseg>' + pts + "</trkseg></trk></gpx>";
          const url = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
          const link = document.createElement("a"); link.href = url; link.download = "${escapeHtml(id)}.retraceit.gpx";
          document.body.appendChild(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
      }
    </script>
  </body>
</html>`);
  } catch {
    res.statusCode = 500;
    res.end("Activity database error.");
  }
};
