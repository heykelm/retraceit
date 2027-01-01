import { Decoder, Encoder, Profile, Stream } from "/vendor/fit-codec.js";

const SEMICIRCLES_TO_DEG = 180 / 2 ** 31;
const DEG_TO_SEMICIRCLES = 2 ** 31 / 180;
const OPEN_ELEVATION_URL = "https://api.open-elevation.com/api/v1/lookup";

let demAbortController = null;
let analysisSeq = 0;

let state = {
  analysisRunId: 0,
  fileToken: "",
  isDemo: false,
  statusKind: "idle", // "idle" | "insufficient_gps" | "healthy" | "repairable" | "error"
  fileName: "activity.fit",
  rawBytes: null,
  messages: null,
  records: [],
  fixed: [],
  anomalies: [],
  reportBefore: null,
  reportAfter: null,
  demUsed: false,
  baroDemCorr: null,
  sport: "running",
  decodeErrors: [],
  map: null,
  layerGroup: null,
};

function isEn() {
  return typeof document !== "undefined" && document.documentElement && document.documentElement.lang === "en";
}

function formatAnomalyKind(kind, en) {
  const labels = en
    ? {
        signal_gap: "Signal gap",
        gps_jump: "GPS jump",
        altitude_slope: "Extreme slope",
        altitude_drift: "Altitude drift",
      }
    : {
        signal_gap: "Coupure de signal",
        gps_jump: "Saut GPS",
        altitude_slope: "Pente extrême",
        altitude_drift: "Dérive d’altitude",
      };
  return labels[kind] || kind;
}

function formatAnomalyMessage(a, en) {
  const msg = String((a && a.message) || "");
  if (en) return msg;
  let m = msg.match(/^Signal gap of (\d+) s \(threshold ([\d.]+) s\)\.$/);
  if (m) return `Coupure de signal de ${m[1]} s (seuil ${m[2]} s).`;
  m = msg.match(/^GPS jump \(([\d.]+) m\/s > ([\d.]+) m\/s\)\.$/);
  if (m) return `Saut GPS (${m[1]} m/s > ${m[2]} m/s).`;
  m = msg.match(/^Extreme slope \((\d+)% > ([\d.]+)%\)\.$/);
  if (m) return `Pente extrême (${m[1]} % > ${m[2]} %).`;
  m = msg.match(/^Negative barometric drift \(min (-?[\d.]+) m\)\.$/);
  if (m) return `Dérive barométrique négative (min ${m[1]} m).`;
  return msg;
}

function formatSignedMeters(delta) {
  const rounded = Math.round(delta);
  if (rounded === 0) return "0 m";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)} m`;
}

function getWatchDistanceMeters() {
  const session =
    state.messages &&
    Array.isArray(state.messages.sessionMesgs) &&
    state.messages.sessionMesgs[0];
  if (session && typeof session.totalDistance === "number" && Number.isFinite(session.totalDistance)) {
    return session.totalDistance;
  }
  for (let i = state.records.length - 1; i >= 0; i--) {
    const d = state.records[i].distance;
    if (Number.isFinite(d) && d > 0) return d;
  }
  return 0;
}

function closeDemConsentDialog() {
  if (typeof document === "undefined") return;
  const dialog = document.getElementById("dem-consent-dialog");
  if (dialog && dialog.open && typeof dialog.close === "function") {
    dialog.close("cancel");
  }
}

function openDemConsentDialog() {
  if (
    !state.records.length ||
    state.isDemo ||
    (state.reportBefore && state.reportBefore.gpsInsufficient)
  ) {
    return;
  }
  if (typeof document === "undefined") return;
  const dialog = document.getElementById("dem-consent-dialog");
  if (dialog && typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal();
    const cancelBtn = document.getElementById("btn-dem-cancel");
    if (cancelBtn && typeof cancelBtn.focus === "function") cancelBtn.focus();
  }
}

function abortInFlightDem() {
  if (demAbortController) {
    try {
      demAbortController.abort();
    } catch {
      // ignore abort errors
    }
    demAbortController = null;
  }
}

function nextRunIdentity(fileName = "", recordCount = 0) {
  abortInFlightDem();
  analysisSeq += 1;
  return {
    analysisRunId: analysisSeq,
    fileToken: `${analysisSeq}:${String(fileName)}:${recordCount}`,
  };
}

function isActiveRun(runId, fileToken, signal = null) {
  if (signal && signal.aborted) return false;
  return state.analysisRunId === runId && state.fileToken === fileToken;
}

function destroyMap() {
  if (state.map) {
    try {
      state.map.remove();
    } catch {
      // map container may already be detached
    }
    state.map = null;
    state.layerGroup = null;
  }
}

function getState() {
  return state;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function groupIndices(indices, maxGap = 2) {
  if (!indices.length) return [];
  const groups = [];
  let start = indices[0];
  let prev = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const idx = indices[i];
    if (idx <= prev + maxGap) {
      prev = idx;
    } else {
      groups.push([start, prev]);
      start = prev = idx;
    }
  }
  groups.push([start, prev]);
  return groups;
}

function detectAnomalies(recs, sport = "running") {
  const maxSpeed = sport.includes("cycling") ? 28.0 : 12.0;
  const maxGrade = 45.0;
  const maxGapS = 15.0;

  const dists = new Float64Array(recs.length);
  const dts = new Float64Array(recs.length);
  const speeds = new Float64Array(recs.length);
  const grades = new Float64Array(recs.length);
  const negIdx = [];
  const jumpIdx = [];
  const steepIdx = [];
  const gapAnomalies = [];

  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (Number.isFinite(r.alt) && r.alt < -5.0) negIdx.push(i);
    if (i === 0) continue;
    const p = recs[i - 1];
    if (
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lon) &&
      Number.isFinite(r.lat) &&
      Number.isFinite(r.lon)
    ) {
      dists[i] = haversineMeters(p.lat, p.lon, r.lat, r.lon);
    }
    if (p.tsMs != null && r.tsMs != null && r.tsMs > p.tsMs) {
      dts[i] = (r.tsMs - p.tsMs) / 1000;
    }
    if (dts[i] > 0) speeds[i] = dists[i] / dts[i];
    if (speeds[i] > maxSpeed) jumpIdx.push(i);
    if (dists[i] >= 3.0 && Number.isFinite(p.alt) && Number.isFinite(r.alt)) {
      grades[i] = (Math.abs(r.alt - p.alt) / dists[i]) * 100;
      if (grades[i] > maxGrade) steepIdx.push(i);
    }
    if (dts[i] > maxGapS) {
      gapAnomalies.push({
        kind: "signal_gap",
        start: i - 1,
        end: i,
        severity: Math.min(1, dts[i] / 60),
        message: `Signal gap of ${Math.round(dts[i])} s (threshold ${maxGapS} s).`,
      });
    }
  }

  const anomalies = [...gapAnomalies];
  for (const [s, e] of groupIndices(jumpIdx, 2)) {
    let peak = 0;
    for (let k = s; k <= e; k++) peak = Math.max(peak, speeds[k]);
    anomalies.push({
      kind: "gps_jump",
      start: s,
      end: e,
      severity: Math.min(1, peak / (maxSpeed * 2)),
      message: `GPS jump (${peak.toFixed(1)} m/s > ${maxSpeed.toFixed(1)} m/s).`,
    });
  }
  for (const [s, e] of groupIndices(steepIdx, 3)) {
    let peak = 0;
    for (let k = s; k <= e; k++) peak = Math.max(peak, grades[k]);
    anomalies.push({
      kind: "altitude_slope",
      start: s,
      end: e,
      severity: Math.min(1, peak / 100),
      message: `Extreme slope (${Math.round(peak)}% > ${maxGrade}%).`,
    });
  }
  for (const [s, e] of groupIndices(negIdx, 3)) {
    let minA = Infinity;
    for (let k = s; k <= e; k++) minA = Math.min(minA, recs[k].alt);
    anomalies.push({
      kind: "altitude_drift",
      start: s,
      end: e,
      severity: Math.min(1, Math.abs(minA) / 50),
      message: `Negative barometric drift (min ${minA.toFixed(1)} m).`,
    });
  }

  anomalies.sort((a, b) => a.start - b.start);

  let totalDist = 0;
  let altMin = Infinity;
  let altMax = -Infinity;
  let ptsBelow0 = 0;
  let gpsCount = 0;
  const alts = [];

  for (let i = 0; i < recs.length; i++) {
    if (Number.isFinite(recs[i].lat) && Number.isFinite(recs[i].lon)) gpsCount++;
    totalDist += dists[i];
    const a = recs[i].alt;
    if (Number.isFinite(a)) {
      if (a < altMin) altMin = a;
      if (a > altMax) altMax = a;
      if (a < 0) ptsBelow0++;
      alts.push(a);
    }
  }
  const { dPlus, dMinus } = elevationChange(alts, 3);
  const gpsInsufficient = gpsCount < 2;

  let score = null;
  if (!gpsInsufficient) {
    let penalty = 0;
    for (const a of anomalies) {
      const span = Math.max(1, a.end - a.start + 1);
      const weight = Math.min(1, span / Math.max(20, recs.length * 0.02));
      penalty += 4 + a.severity * 12 * (0.5 + weight);
    }
    score = recs.length ? Math.max(0, Math.min(100, Math.round(100 - penalty))) : null;
  }

  return {
    anomalies,
    score,
    gpsCount,
    gpsInsufficient,
    distanceKm: totalDist / 1000,
    dPlus,
    dMinus,
    altMin: Number.isFinite(altMin) ? altMin : 0,
    altMax: Number.isFinite(altMax) ? altMax : 0,
    ptsBelow0,
  };
}

function elevationChange(alts, minStep = 3) {
  if (alts.length < 2) return { dPlus: 0, dMinus: 0 };
  let dPlus = 0;
  let dMinus = 0;
  let ref = alts[0];
  for (let i = 1; i < alts.length; i++) {
    const delta = alts[i] - ref;
    if (delta >= minStep) {
      dPlus += delta;
      ref = alts[i];
    } else if (delta <= -minStep) {
      dMinus += -delta;
      ref = alts[i];
    }
  }
  return { dPlus, dMinus };
}

function pearson(a, b) {
  const valid = [];
  for (let i = 0; i < a.length; i++) {
    if (Number.isFinite(a[i]) && Number.isFinite(b[i])) valid.push([a[i], b[i]]);
  }
  if (valid.length < 3) return null;
  const ma = valid.reduce((s, p) => s + p[0], 0) / valid.length;
  const mb = valid.reduce((s, p) => s + p[1], 0) / valid.length;
  let num = 0;
  let da = 0;
  let db = 0;
  for (const [x, y] of valid) {
    num += (x - ma) * (y - mb);
    da += (x - ma) ** 2;
    db += (y - mb) ** 2;
  }
  const den = Math.sqrt(da * db);
  return den > 0 ? num / den : null;
}

function smoothArray(arr, halfWindow = 5) {
  const n = arr.length;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, i - halfWindow); k <= Math.min(n - 1, i + halfWindow); k++) {
      if (Number.isFinite(arr[k])) {
        sum += arr[k];
        cnt++;
      }
    }
    out[i] = cnt ? sum / cnt : arr[i];
  }
  return out;
}

function repairRecords(recs, anomalies, demElevs = null) {
  const fixed = recs.map((r) => ({ ...r }));
  const bad = new Uint8Array(fixed.length);
  for (const a of anomalies) {
    if (a.kind === "gps_jump") {
      for (let i = Math.max(0, a.start); i <= Math.min(fixed.length - 1, a.end); i++) bad[i] = 1;
    }
  }
  const jumped = bad.some((v) => v === 1);
  if (jumped) {
    for (const key of ["lat", "lon"]) {
      let lastGood = -1;
      for (let i = 0; i < fixed.length; i++) {
        if (!bad[i] && Number.isFinite(fixed[i][key])) {
          if (lastGood !== -1 && i - lastGood > 1) {
            for (let k = lastGood + 1; k < i; k++) {
              const t = (k - lastGood) / (i - lastGood);
              fixed[k][key] = fixed[lastGood][key] + t * (fixed[i][key] - fixed[lastGood][key]);
            }
          }
          lastGood = i;
        }
      }
    }
  }

  let corr = null;
  const hasAltAnomaly = anomalies.some(
    (a) => a.kind === "altitude_slope" || a.kind === "altitude_drift"
  );
  if (demElevs && demElevs.length === fixed.length) {
    const origAlt = fixed.map((r) => r.alt);
    corr = pearson(origAlt, demElevs);
    const smoothed = smoothArray(demElevs, 5);
    for (let i = 0; i < fixed.length; i++) {
      if (Number.isFinite(smoothed[i])) fixed[i].alt = smoothed[i];
    }
  } else if (hasAltAnomaly) {
    const smoothed = smoothArray(
      fixed.map((r) => r.alt),
      4
    );
    for (let i = 0; i < fixed.length; i++) {
      if (Number.isFinite(smoothed[i])) fixed[i].alt = smoothed[i];
    }
  }

  if (jumped) {
    let cum = 0;
    for (let i = 0; i < fixed.length; i++) {
      if (i > 0) {
        const p = fixed[i - 1];
        const r = fixed[i];
        if (
          Number.isFinite(p.lat) &&
          Number.isFinite(p.lon) &&
          Number.isFinite(r.lat) &&
          Number.isFinite(r.lon)
        ) {
          const d = haversineMeters(p.lat, p.lon, r.lat, r.lon);
          cum += d;
          const dt = p.tsMs != null && r.tsMs != null && r.tsMs > p.tsMs ? (r.tsMs - p.tsMs) / 1000 : 0;
          if (dt > 0) r.speed = d / dt;
        }
      }
      fixed[i].distance = cum;
    }
  }

  return { fixed, corr };
}

async function fetchOpenElevation(recs, { signal } = {}) {
  const validIdx = [];
  for (let i = 0; i < recs.length; i++) {
    if (Number.isFinite(recs[i].lat) && Number.isFinite(recs[i].lon)) validIdx.push(i);
  }
  if (!validIdx.length) {
    throw new Error(
      isEn()
        ? "No valid GPS coordinates in this file."
        : "Aucune coordonnée GPS valide dans ce fichier."
    );
  }
  const maxSamples = 150;
  const sampleIdx =
    validIdx.length <= maxSamples
      ? validIdx
      : Array.from({ length: maxSamples }, (_, i) =>
          validIdx[Math.round((i * (validIdx.length - 1)) / (maxSamples - 1))]
        );

  const elevByPos = [];
  const batchSize = 100;
  for (let i = 0; i < sampleIdx.length; i += batchSize) {
    if (signal && signal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const chunk = sampleIdx.slice(i, i + batchSize);
    const locations = chunk.map((idx) => ({
      latitude: Number(recs[idx].lat.toFixed(5)),
      longitude: Number(recs[idx].lon.toFixed(5)),
    }));
    const res = await fetch(OPEN_ELEVATION_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locations }),
      signal,
    });
    if (!res.ok) {
      throw new Error(
        isEn()
          ? `Open-Elevation error (HTTP ${res.status}).`
          : `Erreur Open-Elevation (HTTP ${res.status}).`
      );
    }
    const data = await res.json();
    if (!data.results || data.results.length !== chunk.length) {
      throw new Error(
        isEn()
          ? "Unexpected response from Open-Elevation."
          : "Réponse inattendue du service Open-Elevation."
      );
    }
    for (let j = 0; j < chunk.length; j++) {
      elevByPos.push([chunk[j], Number(data.results[j].elevation)]);
    }
  }

  // Interpolate back to full length
  const full = new Array(recs.length).fill(NaN);
  for (let k = 0; k < elevByPos.length; k++) {
    const [idx, el] = elevByPos[k];
    full[idx] = el;
    if (k > 0) {
      const [pIdx, pEl] = elevByPos[k - 1];
      for (let m = pIdx + 1; m < idx; m++) {
        const t = (m - pIdx) / (idx - pIdx);
        full[m] = pEl + t * (el - pEl);
      }
    }
  }
  const firstIdx = elevByPos[0][0];
  const lastIdx = elevByPos[elevByPos.length - 1][0];
  for (let i = 0; i < firstIdx; i++) full[i] = elevByPos[0][1];
  for (let i = lastIdx + 1; i < recs.length; i++) full[i] = elevByPos[elevByPos.length - 1][1];
  return full;
}

function downsample(arr, maxPts = 350) {
  if (arr.length <= maxPts) return arr;
  return Array.from({ length: maxPts }, (_, i) =>
    arr[Math.round((i * (arr.length - 1)) / (maxPts - 1))]
  );
}

function drawElevationChart(before, after) {
  const canvas = document.getElementById("elevation-chart");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const bPts = downsample(before).filter((r) => Number.isFinite(r.alt));
  const aPts = downsample(after).filter((r) => Number.isFinite(r.alt));
  const all = bPts.concat(aPts);
  if (all.length < 2) return;

  const padL = 52;
  const padR = 16;
  const padT = 16;
  const padB = 28;
  const w = canvas.width - padL - padR;
  const h = canvas.height - padT - padB;
  const maxD = Math.max(...all.map((r) => r.distance / 1000), 0.1);
  const minA = Math.min(...all.map((r) => r.alt));
  const maxA = Math.max(...all.map((r) => r.alt), minA + 1);
  const x = (d) => padL + (d / maxD) * w;
  const y = (a) => padT + h - ((a - minA) / (maxA - minA)) * h;

  ctx.strokeStyle = "#27272a";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT);
  ctx.lineTo(padL, padT + h);
  ctx.lineTo(padL + w, padT + h);
  ctx.stroke();

  ctx.fillStyle = "#a1a1aa";
  ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
  ctx.fillText(`${Math.round(maxA)} m`, 4, padT + 10);
  ctx.fillText(`${Math.round(minA)} m`, 4, padT + h);
  ctx.fillText("0 km", padL, canvas.height - 8);
  ctx.fillText(`${maxD.toFixed(1)} km`, padL + w - 46, canvas.height - 8);

  const plot = (pts, color, dashed) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    pts.forEach((p, i) =>
      i === 0 ? ctx.moveTo(x(p.distance / 1000), y(p.alt)) : ctx.lineTo(x(p.distance / 1000), y(p.alt))
    );
    ctx.stroke();
    ctx.restore();
  };
  plot(bPts, "#fb923c", true);
  plot(aPts, "#38bdf8", false);
}

function renderMap(before, after, anomalies) {
  const el = document.getElementById("map");
  if (!el) return;
  const bCoords = downsample(before)
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon))
    .map((r) => [r.lat, r.lon]);
  const aCoords = downsample(after)
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon))
    .map((r) => [r.lat, r.lon]);
  if (bCoords.length < 2) {
    destroyMap();
    const msg = isEn()
      ? "Insufficient GPS track in this FIT file."
      : "Trace GPS absente ou insuffisante dans ce fichier FIT.";
    el.innerHTML = `<p style="padding:1rem;color:#a1a1aa;">${msg}</p>`;
    return;
  }
  if (typeof window === "undefined" || typeof window.L === "undefined") return;
  if (!state.map) {
    el.innerHTML = "";
    state.map = window.L.map(el);
    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap",
      maxZoom: 18,
    }).addTo(state.map);
    state.layerGroup = window.L.layerGroup().addTo(state.map);
  }
  state.layerGroup.clearLayers();
  const bLine = window.L.polyline(bCoords, {
    color: "#fb923c",
    weight: 3,
    dashArray: "6,6",
    opacity: 0.9,
  }).addTo(state.layerGroup);
  if (aCoords.length >= 2) {
    window.L.polyline(aCoords, { color: "#38bdf8", weight: 3, opacity: 0.95 }).addTo(
      state.layerGroup
    );
  }
  for (const a of anomalies.slice(0, 40)) {
    const r = before[Math.min(a.start, before.length - 1)];
    if (r && Number.isFinite(r.lat) && Number.isFinite(r.lon)) {
      const en = isEn();
      window.L.circleMarker([r.lat, r.lon], {
        radius: 5,
        color: "#fb7185",
        fillOpacity: 0.75,
      })
        .bindPopup(document.createTextNode(`${formatAnomalyKind(a.kind, en)} : ${formatAnomalyMessage(a, en)}`))
        .addTo(state.layerGroup);
    }
  }
  state.map.fitBounds(bLine.getBounds(), { padding: [20, 20] });
  setTimeout(() => {
    if (state.map) state.map.invalidateSize();
  }, 60);
}

function scoreClass(score) {
  if (score == null || !Number.isFinite(score)) return "badge-warn";
  return score >= 85 ? "badge-good" : score >= 60 ? "badge-warn" : "badge-bad";
}

function clearResultsUi() {
  if (typeof document === "undefined") return;
  closeDemConsentDialog();
  destroyMap();
  const results = document.getElementById("results");
  if (results) results.hidden = true;
  const mapEl = document.getElementById("map");
  if (mapEl) mapEl.innerHTML = "";
  const compareBars = document.getElementById("compare-bars");
  if (compareBars) compareBars.innerHTML = "";
  const tbody = document.getElementById("anomaly-tbody");
  if (tbody) tbody.innerHTML = "";
  const verdict = document.getElementById("verdict-text");
  if (verdict) verdict.textContent = "";
  const summary = document.getElementById("verdict-summary");
  if (summary) {
    summary.innerHTML = "";
    summary.hidden = true;
  }
  const sb = document.getElementById("score-before");
  if (sb) {
    sb.textContent = "";
    sb.className = "badge";
  }
  const sa = document.getElementById("score-after");
  if (sa) {
    sa.textContent = "";
    sa.className = "badge badge-lg";
  }
  const canvas = document.getElementById("elevation-chart");
  if (canvas && canvas.getContext) {
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  const dlFit = document.getElementById("btn-dl-fit");
  const dlGpx = document.getElementById("btn-dl-gpx");
  const demBtn = document.getElementById("btn-dem");
  if (dlFit) dlFit.disabled = true;
  if (dlGpx) {
    dlGpx.disabled = true;
    dlGpx.hidden = true;
  }
  if (demBtn) {
    demBtn.disabled = true;
    demBtn.hidden = true;
  }
}

function resetAnalysisState(statusKind = "idle") {
  const { analysisRunId, fileToken } = nextRunIdentity("", 0);
  clearResultsUi();
  state = {
    ...state,
    analysisRunId,
    fileToken,
    isDemo: false,
    statusKind,
    fileName: "activity.fit",
    rawBytes: null,
    messages: null,
    records: [],
    fixed: [],
    anomalies: [],
    reportBefore: null,
    reportAfter: null,
    demUsed: false,
    baroDemCorr: null,
    decodeErrors: [],
  };
}

function computeStatusKind(report) {
  if (!report) return "error";
  if (report.gpsInsufficient) return "insufficient_gps";
  if (!report.anomalies.length) return "healthy";
  return "repairable";
}

function renderResults() {
  if (typeof document === "undefined") return;
  const results = document.getElementById("results");
  if (results) results.hidden = false;

  const rb = state.reportBefore;
  const ra = state.reportAfter;
  const en = isEn();
  const insufficient = Boolean(rb && rb.gpsInsufficient);
  const demo = Boolean(state.isDemo);

  const titleEl = document.getElementById("res-file-title");
  if (titleEl) {
    const demoPrefix = demo ? (en ? "Synthetic example · " : "Exemple synthétique · ") : "";
    titleEl.textContent = `${demoPrefix}${state.fileName} · ${state.records.length} points`;
  }

  const sb = document.getElementById("score-before");
  const sa = document.getElementById("score-after");
  if (insufficient) {
    if (sb) {
      sb.textContent = en ? "Before N/A — Insufficient GPS" : "Avant N/A — GPS insuffisant";
      sb.className = "badge badge-warn";
    }
    if (sa) {
      sa.textContent = en ? "After N/A — Insufficient GPS" : "Après N/A — GPS insuffisant";
      sa.className = "badge badge-lg badge-warn";
    }
  } else {
    if (sb) {
      sb.textContent = en ? `Before ${rb.score}/100` : `Avant ${rb.score}/100`;
      sb.className = `badge ${scoreClass(rb.score)}`;
    }
    if (sa) {
      sa.textContent = en ? `After ${ra.score}/100` : `Après ${ra.score}/100`;
      sa.className = `badge badge-lg ${scoreClass(ra.score)}`;
    }
  }

  const dlFit = document.getElementById("btn-dl-fit");
  const dlGpx = document.getElementById("btn-dl-gpx");
  const demBtn = document.getElementById("btn-dem");
  const ctaAnalyze = document.getElementById("btn-cta-analyze");

  if (dlFit) {
    dlFit.disabled = !state.messages || !state.fixed.length;
    dlFit.textContent = en ? "Download .FIT copy" : "Télécharger la copie .FIT";
  }
  if (dlGpx) {
    dlGpx.disabled = insufficient;
    dlGpx.hidden = insufficient;
    dlGpx.textContent = en ? "Download .GPX copy" : "Télécharger la copie .GPX";
  }
  if (demBtn) {
    const hideDem = insufficient || demo;
    demBtn.disabled = hideDem;
    demBtn.hidden = hideDem;
    if (!hideDem) {
      demBtn.textContent = en
        ? "Compare elevation to terrain (Open-Elevation)"
        : "Comparer l’altitude au terrain (Open-Elevation)";
    }
  }
  if (ctaAnalyze) ctaAnalyze.disabled = false;

  const watchDistM = getWatchDistanceMeters();
  const estBeforeM = rb.distanceKm * 1000;
  const estAfterM = ra.distanceKm * 1000;
  const distDeltaM = estAfterM - estBeforeM;
  const dpDeltaM = ra.dPlus - rb.dPlus;

  const summaryEl = document.getElementById("verdict-summary");
  if (summaryEl) {
    summaryEl.hidden = false;
    if (insufficient) {
      summaryEl.innerHTML = `
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "Watch distance" : "Distance montre"}</div>
        <div class="verdict-metric-value">${Math.round(watchDistM)} m</div>
        <div class="verdict-metric-sub">${en ? "Preserved in FIT copy" : "Préservée dans la copie FIT"}</div>
      </div>
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "GPS positions" : "Positions GPS"}</div>
        <div class="verdict-metric-value">${rb.gpsCount}</div>
        <div class="verdict-metric-sub">${en ? "Too few to verify track" : "Insuffisant pour vérifier la trace"}</div>
      </div>
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "Elevation gain (D+)" : "Dénivelé positif (D+)"}</div>
        <div class="verdict-metric-value">${Math.round(rb.dPlus)} m</div>
        <div class="verdict-metric-sub">${en ? "3 m cumulative threshold" : "Seuil de cumul 3 m"}</div>
      </div>`;
    } else {
      const reviewLabel =
        rb.anomalies.length === 0
          ? en
            ? "0 sections"
            : "0 passage"
          : en
            ? `${rb.anomalies.length} section${rb.anomalies.length > 1 ? "s" : ""}`
            : `${rb.anomalies.length} passage${rb.anomalies.length > 1 ? "s" : ""}`;
      const reviewSub =
        rb.anomalies.length === 0
          ? en
            ? "Keep original file"
            : "Gardez votre original"
          : en
            ? "Check map before saving copy"
            : "Vérifiez sur la carte avant export";
      summaryEl.innerHTML = `
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "Distance delta (GPS estimate)" : "Écart de distance (estimation GPS)"}</div>
        <div class="verdict-metric-value">${formatSignedMeters(distDeltaM)}</div>
        <div class="verdict-metric-sub">${en ? `Before: ${Math.round(estBeforeM)} m → After: ${Math.round(estAfterM)} m (watch: ${Math.round(watchDistM)} m)` : `Avant : ${Math.round(estBeforeM)} m → Après : ${Math.round(estAfterM)} m (montre : ${Math.round(watchDistM)} m)`}</div>
      </div>
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "Elevation delta (D+)" : "Écart de dénivelé (D+)"}</div>
        <div class="verdict-metric-value">${formatSignedMeters(dpDeltaM)}</div>
        <div class="verdict-metric-sub">${Math.round(rb.dPlus)} m → ${Math.round(ra.dPlus)} m</div>
      </div>
      <div class="verdict-metric">
        <div class="verdict-metric-label">${en ? "Sections to review" : "Passages à vérifier"}</div>
        <div class="verdict-metric-value">${reviewLabel}</div>
        <div class="verdict-metric-sub">${reviewSub}</div>
      </div>`;
    }
  }

  const maxDist = Math.max(watchDistM, estAfterM, 1);
  const maxDp = Math.max(rb.dPlus, ra.dPlus, 1);
  const maxAn = Math.max(rb.anomalies.length, ra.anomalies.length, 1);

  const compareBars = document.getElementById("compare-bars");
  if (compareBars) {
    const belowZeroBlock =
      rb.ptsBelow0 > 0 || ra.ptsBelow0 > 0
        ? `
    <div class="compare-group">
      <div class="compare-title">${en ? "Points below 0 m" : "Points sous 0 m"}</div>
      <div class="mini-bar-row"><span>${en ? "Before" : "Avant"}</span><div class="bar-track"><div class="bar-fill bar-bad" style="width:${(rb.ptsBelow0 / Math.max(rb.ptsBelow0, ra.ptsBelow0, 1)) * 100}%"></div></div><span>${rb.ptsBelow0}</span></div>
      <div class="mini-bar-row"><span>${en ? "After" : "Après"}</span><div class="bar-track"><div class="bar-fill bar-good" style="width:${(ra.ptsBelow0 / Math.max(rb.ptsBelow0, ra.ptsBelow0, 1)) * 100}%"></div></div><span>${ra.ptsBelow0}</span></div>
    </div>`
        : "";
    compareBars.innerHTML = `
    <div class="compare-group">
      <div class="compare-title">${en ? "Watch distance vs GPS estimate" : "Distance montre vs estimation GPS"}</div>
      <div class="mini-bar-row"><span>${en ? "Watch" : "Montre"}</span><div class="bar-track"><div class="bar-fill bar-orange" style="width:${(watchDistM / maxDist) * 100}%"></div></div><span>${Math.round(watchDistM)} m</span></div>
      <div class="mini-bar-row"><span>${en ? "Estimate" : "Estimation"}</span><div class="bar-track"><div class="bar-fill bar-blue" style="width:${(estAfterM / maxDist) * 100}%"></div></div><span class="good">${Math.round(estAfterM)} m</span></div>
    </div>
    <div class="compare-group">
      <div class="compare-title">${en ? "Elevation gain (D+, 3 m threshold)" : "Dénivelé positif (D+, seuil 3 m)"}</div>
      <div class="mini-bar-row"><span>${en ? "Original" : "Original"}</span><div class="bar-track"><div class="bar-fill bar-orange" style="width:${(rb.dPlus / maxDp) * 100}%"></div></div><span>${Math.round(rb.dPlus)} m</span></div>
      <div class="mini-bar-row"><span>${en ? "Estimate" : "Estimation"}</span><div class="bar-track"><div class="bar-fill bar-blue" style="width:${(ra.dPlus / maxDp) * 100}%"></div></div><span class="good">${Math.round(ra.dPlus)} m</span></div>
    </div>${belowZeroBlock}
    <div class="compare-group">
      <div class="compare-title">${en ? "Flagged passages" : "Anomalies repérées"}</div>
      <div class="mini-bar-row"><span>${en ? "Before" : "Avant"}</span><div class="bar-track"><div class="bar-fill bar-bad" style="width:${(rb.anomalies.length / maxAn) * 100}%"></div></div><span>${rb.anomalies.length}</span></div>
      <div class="mini-bar-row"><span>${en ? "After" : "Après"}</span><div class="bar-track"><div class="bar-fill bar-good" style="width:${(ra.anomalies.length / maxAn) * 100}%"></div></div><span>${ra.anomalies.length}</span></div>
    </div>`;
  }

  const verdictEl = document.getElementById("verdict-text");
  if (verdictEl) {
    const corrText =
      state.baroDemCorr !== null
        ? en
          ? ` · Baro ↔ DEM correlation: ${state.baroDemCorr.toFixed(2)}`
          : ` · Corrélation baro ↔ DEM : ${state.baroDemCorr.toFixed(2)}`
        : "";
    const jumpCount = rb.anomalies.filter((a) => a.kind === "gps_jump").length;
    if (insufficient) {
      verdictEl.textContent = en
        ? `This activity does not contain enough positions to verify GPS. GPS points: ${rb.gpsCount}. Watch distance preserved (${Math.round(watchDistM)} m). No GPS score is assigned; GPX export and terrain comparison are disabled.`
        : `Cette séance ne contient pas assez de positions pour vérifier le GPS. Points GPS : ${rb.gpsCount}. Distance montre préservée (${Math.round(watchDistM)} m). Aucune note GPS n’est attribuée ; export GPX et comparaison au terrain sont désactivés.`;
    } else if (demo) {
      verdictEl.textContent = en
        ? `Synthetic example analyzed with the same local engine (no external elevation call). ${rb.anomalies.length} flagged passage${rb.anomalies.length > 1 ? "s" : ""} (${jumpCount} GPS jump${jumpCount > 1 ? "s" : ""}) — review them before choosing to export. Score: ${rb.score} → ${ra.score}/100, D+: ${Math.round(rb.dPlus)} m → ${Math.round(ra.dPlus)} m.`
        : `Exemple synthétique analysé avec le même moteur local (aucun appel externe d’altitude). ${rb.anomalies.length} passage${rb.anomalies.length > 1 ? "s" : ""} à vérifier (${jumpCount} saut${jumpCount > 1 ? "s" : ""} GPS) — contrôlez la carte avant de télécharger une copie. Score : ${rb.score} → ${ra.score}/100, D+ : ${Math.round(rb.dPlus)} m → ${Math.round(ra.dPlus)} m.`;
    } else if (state.demUsed) {
      verdictEl.textContent = en
        ? `Terrain comparison applied via Open-Elevation. D+ estimate: ${Math.round(rb.dPlus)} m → ${Math.round(ra.dPlus)} m, Alt min: ${rb.altMin.toFixed(1)} m → ${ra.altMin.toFixed(1)} m, Score: ${rb.score} → ${ra.score}/100${corrText}. Review the chart before downloading a copy.`
        : `Comparaison au terrain appliquée via Open-Elevation. Estimation D+ : ${Math.round(rb.dPlus)} m → ${Math.round(ra.dPlus)} m, Alt min : ${rb.altMin.toFixed(1)} m → ${ra.altMin.toFixed(1)} m, Score : ${rb.score} → ${ra.score}/100${corrText}. Vérifiez le profil avant de télécharger une copie.`;
    } else if (rb.anomalies.length === 0) {
      verdictEl.textContent = en
        ? "No issue detected. Keep your original file."
        : "Aucun écart détecté. Gardez votre fichier original.";
    } else if (rb.ptsBelow0 > 0) {
      verdictEl.textContent = en
        ? `${rb.anomalies.length} flagged passage${rb.anomalies.length > 1 ? "s" : ""}, including ${rb.ptsBelow0} points below 0 m. Review them on the map before downloading a copy, or optionally compare elevation against terrain.`
        : `${rb.anomalies.length} passage${rb.anomalies.length > 1 ? "s" : ""} à vérifier, dont ${rb.ptsBelow0} points sous 0 m. Vérifiez-les sur la carte avant de télécharger une copie, ou comparez l’altitude au terrain (sur confirmation).`;
    } else {
      verdictEl.textContent = en
        ? `${rb.anomalies.length} flagged passage${rb.anomalies.length > 1 ? "s" : ""} (${jumpCount > 0 ? `${jumpCount} GPS jump${jumpCount > 1 ? "s" : ""}` : "timing or slope"}). Review these sections before downloading a copy. Your FIT file stays in your browser (map tiles load from OpenStreetMap).`
        : `${rb.anomalies.length} passage${rb.anomalies.length > 1 ? "s" : ""} à vérifier${jumpCount > 0 ? ` (${jumpCount} saut${jumpCount > 1 ? "s" : ""} GPS)` : ""}. Vérifiez ces passages avant de télécharger une copie. Votre fichier FIT reste dans votre navigateur (les tuiles de carte sont chargées depuis OpenStreetMap).`;
    }
  }

  const tbody = document.getElementById("anomaly-tbody");
  if (tbody) {
    tbody.innerHTML = "";
    if (!rb.anomalies.length) {
      const msg = insufficient
        ? en
          ? "Insufficient GPS positions — track anomalies cannot be evaluated."
          : "Positions GPS insuffisantes — les écarts de trace ne peuvent pas être évalués."
        : en
          ? "No issue detected. Keep your original file."
          : "Aucun écart détecté. Gardez votre fichier original.";
      tbody.innerHTML = `<tr><td colspan="4" style="color:#a1a1aa;">${msg}</td></tr>`;
    } else {
      for (const a of rb.anomalies) {
        const tr = document.createElement("tr");
        const tdKind = document.createElement("td");
        const code = document.createElement("code");
        code.textContent = formatAnomalyKind(a.kind, en);
        tdKind.appendChild(code);
        const tdSeg = document.createElement("td");
        tdSeg.textContent = `#${a.start}–${a.end}`;
        const tdSev = document.createElement("td");
        tdSev.textContent = `${Math.round(a.severity * 100)}%`;
        const tdMsg = document.createElement("td");
        tdMsg.textContent = formatAnomalyMessage(a, en);
        tr.appendChild(tdKind);
        tr.appendChild(tdSeg);
        tr.appendChild(tdSev);
        tr.appendChild(tdMsg);
        tbody.appendChild(tr);
      }
    }
  }

  renderMap(state.records, state.fixed, rb.anomalies);
  drawElevationChart(state.records, state.fixed);

  if (titleEl && typeof titleEl.focus === "function") {
    try {
      titleEl.focus({ preventScroll: true });
    } catch {
      titleEl.focus();
    }
  }
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const MESG_KEY_TO_NUM = (() => {
  const map = new Map();
  for (const [snake, num] of Object.entries(Profile.MesgNum || {})) {
    const camel = snake
      .toLowerCase()
      .replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
    map.set(`${camel}Mesgs`, num);
  }
  return map;
})();

const HANDLED_MESG_KEYS = new Set([
  "fileIdMesgs",
  "recordMesgs",
  "lapMesgs",
  "sessionMesgs",
  "activityMesgs",
]);

function alignRecordsToLaps(laps, recPoints) {
  if (!Array.isArray(laps) || !laps.length || !recPoints.length) return [];
  const lapBounds = laps.map((lap) => ({
    startMs: lap.startTime instanceof Date ? lap.startTime.getTime() : null,
    endMs: lap.timestamp instanceof Date ? lap.timestamp.getTime() : null,
  }));
  const allLapsTimed = lapBounds.every((b) => b.startMs != null && b.endMs != null);
  const allRecsTimed = recPoints.every((p) => p.tsMs != null);

  if (allLapsTimed && allRecsTimed) {
    const groups = laps.map(() => []);
    for (let i = 0; i < recPoints.length; i++) {
      const t = recPoints[i].tsMs;
      for (let j = 0; j < lapBounds.length; j++) {
        if (lapBounds[j].startMs <= t && t <= lapBounds[j].endMs) {
          // Include exact boundary timestamps in every lap they bound so
          // each lap's distance is dist(lapEnd) - dist(lapStart).
          groups[j].push(i);
        }
      }
    }
    if (groups.some((g) => g.length > 0)) return groups;
  }

  // Fallback: proportional split when timestamps are unavailable
  const groups = laps.map(() => []);
  for (let i = 0; i < recPoints.length; i++) {
    const j = Math.min(laps.length - 1, Math.floor((i * laps.length) / recPoints.length));
    groups[j].push(i);
  }
  return groups;
}

function getEventTsMs(ev) {
  return ev && ev.timestamp instanceof Date ? ev.timestamp.getTime() : null;
}

function isStopEvent(ev) {
  if (!ev) return false;
  const type = String(ev.eventType || "").toLowerCase();
  return type === "stop" || type === "stopall" || type === "stop_all" || type === "stopdisable" || type === "stopdisableall";
}

function isStartEvent(ev) {
  if (!ev) return false;
  return String(ev.eventType || "").toLowerCase() === "start";
}

function sortEventsByTimestamp(events) {
  if (!Array.isArray(events) || !events.length) return [];
  return events
    .map((ev, idx) => ({ ev, idx, ts: getEventTsMs(ev) }))
    .sort((a, b) => {
      if (a.ts == null && b.ts == null) return a.idx - b.idx;
      if (a.ts == null) return 1;
      if (b.ts == null) return -1;
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.idx - b.idx;
    })
    .map((x) => x.ev);
}

function extractPauseIntervals(events) {
  const sorted = sortEventsByTimestamp(events);
  const pauses = [];
  let stopStart = null;
  for (const ev of sorted) {
    if (String(ev.event || "").toLowerCase() !== "timer") continue;
    const ts = getEventTsMs(ev);
    if (ts == null) continue;
    if (isStopEvent(ev)) {
      if (stopStart == null) stopStart = ts;
    } else if (isStartEvent(ev)) {
      if (stopStart != null && ts > stopStart) {
        pauses.push([stopStart, ts]);
      }
      stopStart = null;
    }
  }
  return pauses;
}

function pausedOverlapMs(t0, t1, pauseIntervals) {
  if (!pauseIntervals || !pauseIntervals.length || t1 <= t0) return 0;
  let paused = 0;
  for (const [p0, p1] of pauseIntervals) {
    const start = Math.max(t0, p0);
    const end = Math.min(t1, p1);
    if (end > start) paused += end - start;
  }
  return paused;
}

function computeActiveDurationSeconds(points, startIdx, endIdx, pauseIntervals) {
  if (!points || endIdx <= startIdx) return 0;
  let activeMs = 0;
  for (let i = startIdx + 1; i <= endIdx; i++) {
    const t0 = points[i - 1].tsMs;
    const t1 = points[i].tsMs;
    if (t0 == null || t1 == null || t1 <= t0) continue;
    const paused = pausedOverlapMs(t0, t1, pauseIntervals);
    activeMs += Math.max(0, t1 - t0 - paused);
  }
  return activeMs / 1000;
}

function isSpanPaused(t0, t1, pauseIntervals) {
  if (t0 == null || t1 == null || t1 <= t0) return false;
  return pausedOverlapMs(t0, t1, pauseIntervals) >= (t1 - t0);
}

function detectStaleTotals(messages, recPoints) {
  if (!recPoints.length) return false;
  const hasRecDist = recPoints.every((p) => Number.isFinite(p.distance));
  if (!hasRecDist) return false;
  const recTotalDist = Math.max(
    0,
    recPoints[recPoints.length - 1].distance - recPoints[0].distance
  );
  const tol = Math.max(5, recTotalDist * 0.05);

  const session = messages.sessionMesgs && messages.sessionMesgs[0];
  if (session && typeof session.totalDistance === "number" && Number.isFinite(session.totalDistance)) {
    if (Math.abs(session.totalDistance - recTotalDist) > tol) return true;
  }

  const laps = Array.isArray(messages.lapMesgs) ? messages.lapMesgs : [];
  if (laps.length > 0 && laps.every((l) => typeof l.totalDistance === "number" && Number.isFinite(l.totalDistance))) {
    const sumLaps = laps.reduce((s, l) => s + l.totalDistance, 0);
    if (Math.abs(sumLaps - recTotalDist) > tol) return true;
  }
  return false;
}

function validateExportableMessages(messages, fixed, options = {}) {
  const { decodeErrors = [] } = options;
  const en = isEn();
  if (Array.isArray(decodeErrors) && decodeErrors.length > 0) {
    throw new Error(
      en
        ? `Export blocked: truncated or partially decoded FIT file (${decodeErrors[0]}).`
        : `Export refusé : fichier FIT tronqué ou partiellement décodé (${decodeErrors[0]}).`
    );
  }
  if (!messages || typeof messages !== "object") {
    throw new Error(
      en ? "Export blocked: no decoded FIT data." : "Export refusé : aucune donnée FIT décodée."
    );
  }
  if (!Array.isArray(messages.recordMesgs) || !messages.recordMesgs.length) {
    throw new Error(
      en ? "Export blocked: no record messages found." : "Export refusé : aucun message record trouvé."
    );
  }
  if (!Array.isArray(fixed) || fixed.length !== messages.recordMesgs.length) {
    throw new Error(
      en
        ? "Export blocked: repaired record count does not match the original file."
        : "Export refusé : le nombre de records réparés ne correspond pas au fichier original."
    );
  }
  if (Array.isArray(messages.sessionMesgs) && messages.sessionMesgs.length > 1) {
    throw new Error(
      en
        ? `Export blocked: multisport file not supported (${messages.sessionMesgs.length} sessions detected).`
        : `Export refusé : fichier multisport non pris en charge (${messages.sessionMesgs.length} sessions détectées).`
    );
  }
  if (
    Array.isArray(messages.activityMesgs) &&
    messages.activityMesgs.some((a) => typeof a.numSessions === "number" && a.numSessions > 1)
  ) {
    throw new Error(
      en
        ? "Export blocked: multisport activity (num_sessions > 1) not supported."
        : "Export refusé : activité multisport (num_sessions > 1) non prise en charge."
    );
  }
  for (const [key, list] of Object.entries(messages)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    if (key === "developerDataIdMesgs" || key === "fieldDescriptionMesgs") {
      throw new Error(
        en
          ? `Export blocked: file contains developer fields (${key}) that would be lost on rewrite.`
          : `Export refusé : le fichier contient des champs développeur (${key}) qui seraient perdus lors de la réécriture.`
      );
    }
    if (!MESG_KEY_TO_NUM.has(key)) {
      throw new Error(
        en
          ? `Export blocked: unsupported FIT message type (${key}) — rewrite stopped to prevent data loss.`
          : `Export refusé : type de message FIT non pris en charge (${key}) — réécriture bloquée pour éviter toute perte de données.`
      );
    }
    if (list.some((m) => m && m.developerFields && Object.keys(m.developerFields).length > 0)) {
      throw new Error(
        en
          ? `Export blocked: developer fields detected in ${key} — rewrite stopped to prevent data loss.`
          : `Export refusé : champs développeur détectés dans ${key} — réécriture bloquée pour éviter toute perte de données.`
      );
    }
  }
}

function buildFixedFitBytes(messages, records, fixed, options = {}) {
  const {
    anomalies = [],
    demUsed = false,
    decodeErrors = [],
  } = options;

  validateExportableMessages(messages, fixed, { decodeErrors });

  const encoder = new Encoder();
  const fileIds =
    Array.isArray(messages.fileIdMesgs) && messages.fileIdMesgs.length
      ? messages.fileIdMesgs
      : [{ type: "activity", manufacturer: "garmin", timeCreated: new Date() }];
  for (const fid of fileIds) {
    encoder.writeMesg({ mesgNum: Profile.MesgNum.FILE_ID, ...fid });
  }

  // Preserve non-event metadata messages before records
  const beforeRecordKeys = [];
  for (const [key, list] of Object.entries(messages)) {
    if (!Array.isArray(list) || list.length === 0 || HANDLED_MESG_KEYS.has(key)) continue;
    if (key === "eventMesgs") continue;
    beforeRecordKeys.push([key, list]);
  }
  for (const [key, list] of beforeRecordKeys) {
    const mesgNum = MESG_KEY_TO_NUM.get(key);
    for (const item of list) {
      encoder.writeMesg({ ...item, mesgNum });
    }
  }

  const eventMesgNum = MESG_KEY_TO_NUM.get("eventMesgs");
  const sortedEvents = sortEventsByTimestamp(messages.eventMesgs || []);
  const pauseIntervals = extractPauseIntervals(sortedEvents);
  let nextEventIdx = 0;
  const writeEvent = (ev) => {
    encoder.writeMesg({ ...ev, mesgNum: eventMesgNum });
  };

  const hasGps = records.some((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  const repairedJump = anomalies.some((a) => a.kind === "gps_jump");
  const hasAltAnomaly = anomalies.some(
    (a) => a.kind === "altitude_slope" || a.kind === "altitude_drift"
  );
  const altModified = demUsed || hasAltAnomaly;

  const writtenPoints = new Array(fixed.length);
  const writtenAlts = [];
  const writtenSpeeds = [];
  let lastWrittenDistance = null;

  for (let i = 0; i < fixed.length; i++) {
    const f = fixed[i];
    const orig = messages.recordMesgs[i] || {};
    const msg = { ...orig, mesgNum: Profile.MesgNum.RECORD };

    if (hasGps && repairedJump && Number.isFinite(f.lat)) {
      msg.positionLat = Math.round(f.lat * DEG_TO_SEMICIRCLES);
    }
    if (hasGps && repairedJump && Number.isFinite(f.lon)) {
      msg.positionLong = Math.round(f.lon * DEG_TO_SEMICIRCLES);
    }
    if (altModified && Number.isFinite(f.alt)) {
      const clampedAlt = Math.max(-500, Math.min(9000, f.alt));
      if (typeof orig.enhancedAltitude === "number" || typeof orig.altitude !== "number") {
        msg.enhancedAltitude = clampedAlt;
      }
      if (typeof orig.altitude === "number") {
        msg.altitude = clampedAlt;
      }
    }
    if (hasGps && repairedJump && Number.isFinite(f.distance)) {
      msg.distance = Math.max(0, f.distance);
    }
    if (hasGps && repairedJump && Number.isFinite(f.speed)) {
      const clampedSpd = Math.max(0, Math.min(100, f.speed));
      if (typeof orig.enhancedSpeed === "number" || typeof orig.speed !== "number") {
        msg.enhancedSpeed = clampedSpd;
      }
      if (typeof orig.speed === "number") {
        msg.speed = clampedSpd;
      }
    }

    const ptTs = orig.timestamp instanceof Date ? orig.timestamp.getTime() : f.tsMs ?? null;
    const ptAlt =
      typeof msg.enhancedAltitude === "number"
        ? msg.enhancedAltitude
        : typeof msg.altitude === "number"
          ? msg.altitude
          : NaN;
    const ptSpd =
      typeof msg.enhancedSpeed === "number"
        ? msg.enhancedSpeed
        : typeof msg.speed === "number"
          ? msg.speed
          : NaN;
    const ptDist = typeof msg.distance === "number" ? msg.distance : NaN;

    writtenPoints[i] = { tsMs: ptTs, alt: ptAlt, speed: ptSpd, distance: ptDist };
    if (Number.isFinite(ptAlt)) writtenAlts.push(ptAlt);
    if (Number.isFinite(ptSpd)) writtenSpeeds.push(ptSpd);
    if (Number.isFinite(ptDist)) lastWrittenDistance = ptDist;

    // Emit chronological events due before this record (non-stop events at
    // equal timestamp precede the record; stop events follow it).
    if (ptTs != null) {
      while (nextEventIdx < sortedEvents.length) {
        const ev = sortedEvents[nextEventIdx];
        const evTs = getEventTsMs(ev);
        if (evTs == null) break;
        if (evTs < ptTs || (evTs === ptTs && !isStopEvent(ev))) {
          writeEvent(ev);
          nextEventIdx++;
        } else {
          break;
        }
      }
    }

    encoder.writeMesg(msg);

    if (ptTs != null) {
      while (nextEventIdx < sortedEvents.length) {
        const ev = sortedEvents[nextEventIdx];
        const evTs = getEventTsMs(ev);
        if (evTs != null && evTs <= ptTs) {
          writeEvent(ev);
          nextEventIdx++;
        } else {
          break;
        }
      }
    }
  }

  // Flush any events after the last record (or without timestamps) before laps
  while (nextEventIdx < sortedEvents.length) {
    writeEvent(sortedEvents[nextEventIdx++]);
  }

  const staleTotals = detectStaleTotals(messages, writtenPoints);
  const recomputeDistSpeed = (hasGps && repairedJump) || staleTotals;
  const recomputeElevation = altModified || staleTotals;

  const laps = Array.isArray(messages.lapMesgs) ? messages.lapMesgs : [];
  if (laps.length) {
    const groups = alignRecordsToLaps(laps, writtenPoints);
    let prevLapEndIdx = null;
    for (let j = 0; j < laps.length; j++) {
      const lapOut = { ...laps[j], mesgNum: Profile.MesgNum.LAP };
      const indices = groups[j] || [];
      if (indices.length) {
        const first = indices[0];
        const last = indices[indices.length - 1];
        // When adjacent laps share a boundary timestamp, first === prevLapEndIdx.
        // When a file uses disjoint consecutive splits (e.g. 0..19, 20..39) without
        // a pause between them, anchor baseline to prevLapEndIdx so no interval is lost.
        const bridgeGap =
          j > 0 &&
          prevLapEndIdx != null &&
          prevLapEndIdx < first &&
          !isSpanPaused(writtenPoints[prevLapEndIdx].tsMs, writtenPoints[first].tsMs, pauseIntervals);
        const baseline = bridgeGap ? prevLapEndIdx : first;
        prevLapEndIdx = last;

        if (recomputeDistSpeed) {
          const dEnd = writtenPoints[last].distance;
          const dStart = writtenPoints[baseline].distance;
          if (Number.isFinite(dEnd) && Number.isFinite(dStart)) {
            lapOut.totalDistance = Math.max(0, dEnd - dStart);
          }

          const lapSpeeds = [];
          for (const idx of indices) {
            if (Number.isFinite(writtenPoints[idx].speed)) lapSpeeds.push(writtenPoints[idx].speed);
          }
          const activeS = computeActiveDurationSeconds(writtenPoints, baseline, last, pauseIntervals);
          if (lapSpeeds.length || (activeS > 0 && Number.isFinite(lapOut.totalDistance))) {
            const avg =
              activeS > 0 && Number.isFinite(lapOut.totalDistance)
                ? lapOut.totalDistance / activeS
                : lapSpeeds.reduce((s, v) => s + v, 0) / lapSpeeds.length;
            const max = lapSpeeds.length ? Math.max(...lapSpeeds) : avg;
            if (typeof lapOut.enhancedAvgSpeed === "number") lapOut.enhancedAvgSpeed = avg;
            if (typeof lapOut.avgSpeed === "number") lapOut.avgSpeed = avg;
            if (typeof lapOut.enhancedMaxSpeed === "number") lapOut.enhancedMaxSpeed = max;
            if (typeof lapOut.maxSpeed === "number") lapOut.maxSpeed = max;
          }
        }

        if (recomputeElevation) {
          const lapAlts = [];
          for (let idx = baseline; idx <= last; idx++) {
            if (Number.isFinite(writtenPoints[idx].alt)) lapAlts.push(writtenPoints[idx].alt);
          }
          if (lapAlts.length >= 2) {
            const { dPlus, dMinus } = elevationChange(lapAlts, 3);
            lapOut.totalAscent = Math.round(dPlus);
            lapOut.totalDescent = Math.round(dMinus);
          }
        }
      }
      encoder.writeMesg(lapOut);
    }
  }

  const origSession = (messages.sessionMesgs && messages.sessionMesgs[0]) || {};
  const sessionOut = { ...origSession, mesgNum: Profile.MesgNum.SESSION };
  if (recomputeDistSpeed) {
    if (lastWrittenDistance != null) {
      sessionOut.totalDistance = lastWrittenDistance;
    }
    const sessActiveS = computeActiveDurationSeconds(
      writtenPoints,
      0,
      writtenPoints.length - 1,
      pauseIntervals
    );
    if (writtenSpeeds.length || (sessActiveS > 0 && Number.isFinite(sessionOut.totalDistance))) {
      const avg =
        sessActiveS > 0 && Number.isFinite(sessionOut.totalDistance)
          ? sessionOut.totalDistance / sessActiveS
          : writtenSpeeds.reduce((s, v) => s + v, 0) / writtenSpeeds.length;
      const max = writtenSpeeds.length ? Math.max(...writtenSpeeds) : avg;
      if (typeof sessionOut.enhancedAvgSpeed === "number") sessionOut.enhancedAvgSpeed = avg;
      if (typeof sessionOut.avgSpeed === "number") sessionOut.avgSpeed = avg;
      if (typeof sessionOut.enhancedMaxSpeed === "number") sessionOut.enhancedMaxSpeed = max;
      if (typeof sessionOut.maxSpeed === "number") sessionOut.maxSpeed = max;
    }
  }
  if (recomputeElevation && writtenAlts.length >= 2) {
    const { dPlus, dMinus } = elevationChange(writtenAlts, 3);
    sessionOut.totalAscent = Math.round(dPlus);
    sessionOut.totalDescent = Math.round(dMinus);
  }
  encoder.writeMesg(sessionOut);

  if (Array.isArray(messages.activityMesgs)) {
    for (const activity of messages.activityMesgs) {
      encoder.writeMesg({ ...activity, mesgNum: Profile.MesgNum.ACTIVITY });
    }
  }

  return encoder.close();
}

function exportFixedFit() {
  if (!state.messages || !state.fixed.length) return;
  const status = typeof document !== "undefined" ? document.getElementById("upload-status") : null;
  try {
    const outBytes = buildFixedFitBytes(state.messages, state.records, state.fixed, {
      anomalies: state.reportBefore ? state.reportBefore.anomalies : [],
      demUsed: state.demUsed,
      decodeErrors: state.decodeErrors || [],
    });
    const outName = state.fileName.replace(/\.fit$/i, "") + ".retraceit.fit";
    downloadBlob(new Blob([outBytes], { type: "application/octet-stream" }), outName);
  } catch (err) {
    if (status) status.textContent = err.message;
    else console.error(err.message);
  }
}

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildGpx(fixed, fileName = "activity.fit") {
  const safeName = escapeXml(fileName);
  const trkpts = (Array.isArray(fixed) ? fixed : [])
    .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon))
    .map((r) => {
      const ele = Number.isFinite(r.alt) ? `<ele>${r.alt.toFixed(1)}</ele>` : "";
      const time = r.tsMs ? `<time>${new Date(r.tsMs).toISOString()}</time>` : "";
      return `<trkpt lat="${r.lat.toFixed(6)}" lon="${r.lon.toFixed(6)}">${ele}${time}</trkpt>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="RetraceIt" xmlns="http://www.topografix.com/GPX/1/1"><metadata><name>${safeName}</name></metadata><trk><name>${safeName}</name><trkseg>${trkpts}</trkseg></trk></gpx>`;
}

function exportGpx() {
  if (!state.fixed.length || (state.reportBefore && state.reportBefore.gpsInsufficient)) return null;
  const gpsPts = state.fixed.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  if (gpsPts.length < 2) return null;
  const gpx = buildGpx(state.fixed, state.fileName);
  const outName = state.fileName.replace(/\.fit$/i, "") + ".retraceit.gpx";
  downloadBlob(new Blob([gpx], { type: "application/gpx+xml" }), outName);
  return gpx;
}

function decodeFitBytes(buf) {
  const en = typeof document === "undefined" ? true : isEn();
  const stream = Stream.fromByteArray(buf);
  const decoder = new Decoder(stream);
  if (!decoder.isFIT()) {
    throw new Error(en ? "Not a valid FIT file." : "Ce fichier n’est pas un fichier FIT valide.");
  }
  const integrityOk = decoder.checkIntegrity();
  const { messages, errors } = decoder.read({
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
  });
  if (!integrityOk) {
    throw new Error(
      en
        ? "FIT file integrity check failed (file may be truncated or corrupted)."
        : "Contrôle d’intégrité FIT échoué (fichier tronqué ou corrompu)."
    );
  }
  if (errors.length) {
    throw new Error(
      en ? `FIT decode error: ${errors[0]}` : `Erreur de lecture FIT : ${errors[0]}`
    );
  }
  const rawRecs = messages.recordMesgs || [];
  if (!rawRecs.length) {
    throw new Error(
      en
        ? "No record messages found in this FIT file."
        : "Aucun point d’activité trouvé dans ce fichier FIT."
    );
  }

  const records = rawRecs.map((m) => ({
    tsMs: m.timestamp instanceof Date ? m.timestamp.getTime() : null,
    lat: typeof m.positionLat === "number" ? m.positionLat * SEMICIRCLES_TO_DEG : NaN,
    lon: typeof m.positionLong === "number" ? m.positionLong * SEMICIRCLES_TO_DEG : NaN,
    alt:
      typeof m.enhancedAltitude === "number"
        ? m.enhancedAltitude
        : typeof m.altitude === "number"
          ? m.altitude
          : NaN,
    speed:
      typeof m.enhancedSpeed === "number"
        ? m.enhancedSpeed
        : typeof m.speed === "number"
          ? m.speed
          : NaN,
    distance: typeof m.distance === "number" ? m.distance : 0,
    hr: typeof m.heartRate === "number" ? m.heartRate : null,
  }));

  const sport = String(
    (messages.sessionMesgs && messages.sessionMesgs[0] && messages.sessionMesgs[0].sport) ||
      "running"
  ).toLowerCase();

  return { messages, errors, records, sport };
}

async function handleFile(file) {
  const status = typeof document !== "undefined" ? document.getElementById("upload-status") : null;
  if (!file) {
    resetAnalysisState("idle");
    if (status) status.textContent = "";
    return;
  }

  // Immediately invalidate and abort any in-flight DEM request before awaiting file bytes
  const { analysisRunId, fileToken } = nextRunIdentity(file.name, 0);
  state = {
    ...state,
    analysisRunId,
    fileToken,
    isDemo: false,
    demUsed: false,
    baroDemCorr: null,
  };

  if (status) {
    status.textContent = isEn()
      ? `Parsing ${file.name} locally…`
      : `Analyse locale de ${file.name}…`;
  }
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (!isActiveRun(analysisRunId, fileToken)) return;

    const { messages, errors, records: recs, sport } = decodeFitBytes(buf);
    const reportBefore = detectAnomalies(recs, sport);
    const { fixed } = repairRecords(recs, reportBefore.anomalies, null);
    const reportAfter = detectAnomalies(fixed, sport);
    const statusKind = computeStatusKind(reportBefore);
    const nextFileToken = `${analysisRunId}:${String(file.name)}:${recs.length}`;

    destroyMap();
    state = {
      ...state,
      analysisRunId,
      fileToken: nextFileToken,
      isDemo: false,
      statusKind,
      fileName: file.name,
      rawBytes: buf,
      messages,
      records: recs,
      fixed,
      anomalies: reportBefore.anomalies,
      reportBefore,
      reportAfter,
      demUsed: false,
      baroDemCorr: null,
      sport,
      decodeErrors: errors,
    };
    if (status) {
      status.textContent = isEn()
        ? `Analyzed ${file.name} (${recs.length} points) — 100% locally in your browser.`
        : `${file.name} analysé (${recs.length} points) — 100 % localement dans votre navigateur.`;
    }
    renderResults();
  } catch (err) {
    if (!isActiveRun(analysisRunId, fileToken)) return;
    resetAnalysisState("error");
    if (status) {
      status.textContent = isEn() ? `Error: ${err.message}` : `Erreur : ${err.message}`;
    }
  }
}

function buildDemoSyntheticData() {
  const startMs = Date.UTC(2026, 11, 31, 9, 0, 0);
  const n = 180;
  const recs = [];
  const rawMesgs = [];
  let cumDist = 0;
  let prevLat = null;
  let prevLon = null;

  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const baseLat = 43.552 + 0.012 * t + 0.0014 * Math.sin(t * Math.PI * 3);
    const baseLon = 7.018 + 0.018 * t;
    const trueAlt = 4 + 14 * Math.sin(t * Math.PI * 2);
    // Inject synthetic barometric drift (-26 m) and spike
    let rawAlt = trueAlt;
    if (i >= 40 && i <= 75) rawAlt -= 26;
    if (i === 110) rawAlt += 42;
    // Inject 2 synthetic GPS jumps
    let rawLat = baseLat;
    let rawLon = baseLon;
    if (i === 65) {
      rawLat += 0.0045;
      rawLon -= 0.003;
    }
    if (i === 130) {
      rawLat -= 0.0038;
      rawLon += 0.0025;
    }
    if (i > 0) {
      cumDist += haversineMeters(prevLat, prevLon, baseLat, baseLon);
    }
    prevLat = baseLat;
    prevLon = baseLon;
    const tsMs = startMs + i * 2000;
    const hr = Math.round(145 + 16 * Math.sin(t * Math.PI));
    recs.push({ tsMs, lat: rawLat, lon: rawLon, alt: rawAlt, speed: 3.1, distance: cumDist, hr });
    rawMesgs.push({
      timestamp: new Date(tsMs),
      positionLat: Math.round(rawLat * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(rawLon * DEG_TO_SEMICIRCLES),
      enhancedAltitude: rawAlt,
      enhancedSpeed: 3.1,
      distance: cumDist,
      heartRate: hr,
    });
  }

  return { startMs, recs, rawMesgs, cumDist };
}

function loadDemoActivity() {
  const status = typeof document !== "undefined" ? document.getElementById("upload-status") : null;
  const { startMs, recs, rawMesgs, cumDist } = buildDemoSyntheticData();
  const fileName = "demo-seaside-run.fit";
  const { analysisRunId, fileToken } = nextRunIdentity(fileName, recs.length);

  // Use the exact same analysis & repair pipeline as uploaded files (no hardcoded DEM or correlation)
  const reportBefore = detectAnomalies(recs, "running");
  const { fixed } = repairRecords(recs, reportBefore.anomalies, null);
  const reportAfter = detectAnomalies(fixed, "running");
  const statusKind = computeStatusKind(reportBefore);

  destroyMap();
  state = {
    ...state,
    analysisRunId,
    fileToken,
    isDemo: true,
    statusKind,
    fileName,
    rawBytes: new Uint8Array(),
    messages: {
      fileIdMesgs: [{ type: "activity", manufacturer: "garmin", timeCreated: new Date(startMs) }],
      recordMesgs: rawMesgs,
      lapMesgs: [{ startTime: new Date(startMs), totalElapsedTime: 360, totalDistance: cumDist }],
      sessionMesgs: [{ sport: "running", totalDistance: cumDist, totalAscent: Math.round(reportBefore.dPlus) }],
    },
    records: recs,
    fixed,
    anomalies: reportBefore.anomalies,
    reportBefore,
    reportAfter,
    demUsed: false,
    baroDemCorr: null,
    sport: "running",
    decodeErrors: [],
  };
  if (status) {
    status.textContent = isEn()
      ? "Interactive synthetic demo loaded (same local engine, no external call)."
      : "Exemple synthétique chargé (même moteur local, aucun appel externe).";
  }
  renderResults();
  const resEl = typeof document !== "undefined" ? document.getElementById("results") : null;
  if (resEl && resEl.scrollIntoView) resEl.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function runDemRecalibration() {
  if (
    !state.records.length ||
    state.isDemo ||
    (state.reportBefore && state.reportBefore.gpsInsufficient)
  ) {
    return;
  }

  const runId = state.analysisRunId;
  const fileToken = state.fileToken;
  const recordsSnapshot = state.records;
  const anomaliesSnapshot = state.reportBefore ? state.reportBefore.anomalies : [];
  const sportSnapshot = state.sport || "running";

  abortInFlightDem();
  const controller = new AbortController();
  demAbortController = controller;

  const demBtn = typeof document !== "undefined" ? document.getElementById("btn-dem") : null;
  const setDemBtnIdle = () => {
    if (!demBtn || !isActiveRun(runId, fileToken)) return;
    demBtn.disabled = false;
    demBtn.textContent = isEn()
      ? "Compare elevation to terrain (Open-Elevation)"
      : "Comparer l’altitude au terrain (Open-Elevation)";
  };

  if (demBtn) {
    demBtn.disabled = true;
    demBtn.textContent = isEn() ? "Querying Open-Elevation…" : "Interrogation d’Open-Elevation…";
  }

  try {
    if (!isActiveRun(runId, fileToken, controller.signal)) return;
    const demElevs = await fetchOpenElevation(recordsSnapshot, { signal: controller.signal });
    // Strict post-await identity check: discard stale responses completely
    if (!isActiveRun(runId, fileToken, controller.signal)) return;
    const { fixed, corr } = repairRecords(recordsSnapshot, anomaliesSnapshot, demElevs);
    if (!isActiveRun(runId, fileToken, controller.signal)) return;
    state.fixed = fixed;
    state.baroDemCorr = corr;
    state.demUsed = true;
    state.reportAfter = detectAnomalies(fixed, sportSnapshot);
    renderResults();
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (!isActiveRun(runId, fileToken, controller.signal)) return;
    const errMsg = isEn()
      ? `Open-Elevation comparison failed: ${err.message}`
      : `La comparaison Open-Elevation a échoué : ${err.message}`;
    const status = typeof document !== "undefined" ? document.getElementById("upload-status") : null;
    if (status) {
      status.textContent = errMsg;
    } else if (typeof alert === "function") {
      alert(errMsg);
    }
  } finally {
    if (demAbortController === controller) {
      demAbortController = null;
    }
    setDemBtnIdle();
  }
}

if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", () => {
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("fit-input");
  const demBtn = document.getElementById("btn-dem");
  const demDialog = document.getElementById("dem-consent-dialog");
  const demCancel = document.getElementById("btn-dem-cancel");
  const demConfirm = document.getElementById("btn-dem-confirm");
  const dlFit = document.getElementById("btn-dl-fit");
  const dlGpx = document.getElementById("btn-dl-gpx");
  const demoBtn = document.getElementById("btn-demo");
  const ctaAnalyze = document.getElementById("btn-cta-analyze");

  if (demoBtn) demoBtn.addEventListener("click", loadDemoActivity);
  if (ctaAnalyze) ctaAnalyze.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleFile(file);
    fileInput.value = "";
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("drag");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("drag");
    handleFile(e.dataTransfer.files[0]);
  });

  if (demBtn) demBtn.addEventListener("click", openDemConsentDialog);
  if (demCancel) demCancel.addEventListener("click", closeDemConsentDialog);
  if (demConfirm) {
    demConfirm.addEventListener("click", () => {
      closeDemConsentDialog();
      runDemRecalibration();
    });
  }
  if (demDialog) {
    demDialog.addEventListener("click", (e) => {
      if (e.target === demDialog) closeDemConsentDialog();
    });
    demDialog.addEventListener("cancel", () => {
      // Escape closes the dialog without sending any network request
      if (demBtn && !demBtn.disabled && typeof demBtn.focus === "function") demBtn.focus();
    });
  }
  dlFit.addEventListener("click", exportFixedFit);
  dlGpx.addEventListener("click", exportGpx);
});

export {
  decodeFitBytes,
  detectAnomalies,
  repairRecords,
  alignRecordsToLaps,
  detectStaleTotals,
  validateExportableMessages,
  buildFixedFitBytes,
  escapeXml,
  buildGpx,
  buildDemoSyntheticData,
  fetchOpenElevation,
  openDemConsentDialog,
  closeDemConsentDialog,
  runDemRecalibration,
  handleFile,
  loadDemoActivity,
  resetAnalysisState,
  exportFixedFit,
  exportGpx,
  getState,
};
