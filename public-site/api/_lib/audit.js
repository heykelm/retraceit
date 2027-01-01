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
    if (idx <= prev + maxGap) prev = idx;
    else {
      groups.push([start, prev]);
      start = prev = idx;
    }
  }
  groups.push([start, prev]);
  return groups;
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

function detectAnomalies(recs, sport = "running") {
  const maxSpeed = String(sport).toLowerCase().includes("cycl") ? 28.0 : 12.0;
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
    if (Number.isFinite(p.lat) && Number.isFinite(p.lon) && Number.isFinite(r.lat) && Number.isFinite(r.lon)) {
      dists[i] = haversineMeters(p.lat, p.lon, r.lat, r.lon);
    }
    if (p.tsMs != null && r.tsMs != null && r.tsMs > p.tsMs) dts[i] = (r.tsMs - p.tsMs) / 1000;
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
  let ptsBelow0 = 0;
  const alts = [];
  for (let i = 0; i < recs.length; i++) {
    totalDist += dists[i];
    const a = recs[i].alt;
    if (Number.isFinite(a)) {
      if (a < 0) ptsBelow0++;
      alts.push(a);
    }
  }
  const { dPlus } = elevationChange(alts, 3);
  let penalty = 0;
  for (const a of anomalies) {
    const span = Math.max(1, a.end - a.start + 1);
    const weight = Math.min(1, span / Math.max(20, recs.length * 0.02));
    penalty += 4 + a.severity * 12 * (0.5 + weight);
  }
  const score = recs.length ? Math.max(0, Math.min(100, Math.round(100 - penalty))) : 0;
  return { anomalies, score, distanceKm: totalDist / 1000, dPlus, ptsBelow0 };
}

function smoothArray(arr, halfWindow = 4) {
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, i - halfWindow); k <= Math.min(arr.length - 1, i + halfWindow); k++) {
      if (Number.isFinite(arr[k])) {
        sum += arr[k];
        cnt++;
      }
    }
    out[i] = cnt ? sum / cnt : arr[i];
  }
  return out;
}

function repairRecords(recs, anomalies) {
  const fixed = recs.map((r) => ({ ...r }));
  const bad = new Uint8Array(fixed.length);
  for (const a of anomalies) {
    if (a.kind === "gps_jump") {
      for (let i = Math.max(0, a.start); i <= Math.min(fixed.length - 1, a.end); i++) bad[i] = 1;
    }
  }
  if (bad.some((v) => v === 1)) {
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
  const smoothed = smoothArray(fixed.map((r) => r.alt), 4);
  for (let i = 0; i < fixed.length; i++) {
    if (Number.isFinite(smoothed[i])) fixed[i].alt = smoothed[i];
  }
  return fixed;
}

function downsample(recs, maxPoints = 350) {
  if (recs.length <= maxPoints) return recs;
  const out = [];
  for (let i = 0; i < maxPoints; i++) {
    out.push(recs[Math.round((i * (recs.length - 1)) / (maxPoints - 1))]);
  }
  return out;
}

function recordsFromSamples(samples) {
  if (!Array.isArray(samples)) return [];
  return samples
    .map((s) => ({
      lat: Number(s.latitudeInDegree),
      lon: Number(s.longitudeInDegree),
      alt: Number(s.elevationInMeters),
      tsMs: s.startTimeInSeconds != null ? Number(s.startTimeInSeconds) * 1000 : null,
      dist: Number(s.totalDistanceInMeters),
    }))
    .filter((r) => Number.isFinite(r.lat) || Number.isFinite(r.alt) || r.tsMs != null);
}

async function recordsFromFit(buffer) {
  const sdk = await import("../../vendor/fit-codec.js");
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const stream = sdk.Stream.fromByteArray(bytes);
  const decoder = new sdk.Decoder(stream);
  if (!decoder.isFIT()) return { records: [], sport: "running" };
  const { messages } = decoder.read({
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
  });
  const semicirclesToDeg = 180 / 2 ** 31;
  const records = (messages.recordMesgs || []).map((m) => ({
    tsMs: m.timestamp instanceof Date ? m.timestamp.getTime() : null,
    lat: typeof m.positionLat === "number" ? m.positionLat * semicirclesToDeg : NaN,
    lon: typeof m.positionLong === "number" ? m.positionLong * semicirclesToDeg : NaN,
    alt:
      typeof m.enhancedAltitude === "number"
        ? m.enhancedAltitude
        : typeof m.altitude === "number"
          ? m.altitude
          : NaN,
    dist: typeof m.distance === "number" ? m.distance : NaN,
  }));
  const sport = String(
    (messages.sessionMesgs && messages.sessionMesgs[0] && messages.sessionMesgs[0].sport) || "running"
  ).toLowerCase();
  return { records, sport };
}

function buildTrackJson(records, sport) {
  if (!records.length) return null;
  const before = detectAnomalies(records, sport);
  const fixed = repairRecords(records, before.anomalies);
  const after = detectAnomalies(fixed, sport);
  const beforeDs = downsample(records);
  const afterDs = downsample(fixed);
  const cb = beforeDs.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon)).map((r) => [r.lat, r.lon]);
  const ca = afterDs.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon)).map((r) => [r.lat, r.lon]);
  let distKm = 0;
  const pb = [];
  const pa = [];
  for (let i = 0; i < beforeDs.length; i++) {
    if (i > 0 && Number.isFinite(beforeDs[i].lat) && Number.isFinite(beforeDs[i - 1].lat)) {
      distKm += haversineMeters(beforeDs[i - 1].lat, beforeDs[i - 1].lon, beforeDs[i].lat, beforeDs[i].lon) / 1000;
    } else if (Number.isFinite(beforeDs[i].dist)) {
      distKm = beforeDs[i].dist / 1000;
    }
    if (Number.isFinite(beforeDs[i].alt)) pb.push([Number(distKm.toFixed(3)), Number(beforeDs[i].alt.toFixed(1))]);
    if (Number.isFinite(afterDs[i] && afterDs[i].alt)) pa.push([Number(distKm.toFixed(3)), Number(afterDs[i].alt.toFixed(1))]);
  }
  return {
    sc_b: before.score,
    sc_a: after.score,
    dp_b: before.dPlus,
    dp_a: after.dPlus,
    neg_b: before.ptsBelow0,
    neg_a: after.ptsBelow0,
    an_b: before.anomalies.length,
    an_a: after.anomalies.length,
    dem: false,
    cb,
    ca,
    pb,
    pa,
    anoms: before.anomalies.slice(0, 40).map((a) => ({ k: a.kind, s: a.start, e: a.end, m: a.message })),
  };
}

module.exports = {
  recordsFromSamples,
  recordsFromFit,
  buildTrackJson,
  detectAnomalies,
};
