import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const publicSiteDir = path.resolve(__dirname, "..");
const fitsdkPath = path.join(publicSiteDir, "vendor", "fit-codec.js");
const analyzerPath = path.join(publicSiteDir, "analyzer.js");
const fitsdkUrl = pathToFileURL(fitsdkPath).href;
const analyzerUrl = pathToFileURL(analyzerPath).href;

const DEG_TO_SEMICIRCLES = 2 ** 31 / 180;
const BASE_TS_MS = Date.UTC(2020, 0, 1, 0, 0, 0);

// Resolve browser root-absolute `/vendor/fit-codec.js` and load ESM `.js` files cleanly under CJS package.json.
// Requires Node >= 22.14.0 (declared in public-site/package.json engines).
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "/vendor/fit-codec.js") {
      return { url: fitsdkUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === fitsdkUrl || url === analyzerUrl) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(fileURLToPath(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  decodeFitBytes,
  detectAnomalies,
  repairRecords,
  buildFixedFitBytes,
  validateExportableMessages,
} = await import(analyzerUrl);
const { Decoder, Encoder, Profile, Stream } = await import(fitsdkUrl);

// Optional independent cross-verification via Python `fitdecode`.
// Override interpreter with PYTHON=/path/to/python. Defaults to .venv/bin/python then python3.
function findFitdecodePython() {
  const candidates = [
    process.env.PYTHON,
    path.join(repoRoot, ".venv", "bin", "python"),
    "python3",
    "python",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["-c", "import fitdecode"], { stdio: "ignore" });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const fitdecodePython = findFitdecodePython();
if (!fitdecodePython) {
  console.warn(
    "[rt02-fit.test.mjs] Python `fitdecode` not found — skipping independent fitdecode cross-checks. " +
      "Set PYTHON=/path/to/python (with fitdecode installed) or create .venv to enable."
  );
}

function runFitDecode(bytes, label = "check.fit") {
  if (!fitdecodePython) return null;
  const tmpFile = path.join(os.tmpdir(), `rt02-${process.pid}-${label.replace(/[^a-zA-Z0-9.-]/g, "_")}`);
  fs.writeFileSync(tmpFile, bytes);
  const script = `
import json, sys, fitdecode
from collections import Counter
path = sys.argv[1]
counts = Counter()
laps, sessions, activities, records, events, stream_order = [], [], [], [], [], []
with fitdecode.FitReader(path) as fit:
    for frame in fit:
        if isinstance(frame, fitdecode.FitDataMessage):
            counts[frame.name] += 1
            d = {}
            for f in frame.fields:
                v = f.value
                if hasattr(v, "isoformat"):
                    v = v.isoformat()
                d[f.name] = v
            if frame.name == "lap":
                laps.append(d)
            elif frame.name == "session":
                sessions.append(d)
            elif frame.name == "activity":
                activities.append(d)
            elif frame.name == "record":
                records.append(d)
                stream_order.append({"kind": "record", "ts": d.get("timestamp")})
            elif frame.name == "event":
                events.append(d)
                stream_order.append({"kind": "event", "ts": d.get("timestamp"), "event": d.get("event"), "event_type": d.get("event_type")})
print(json.dumps({
    "counts": dict(counts),
    "laps": laps,
    "sessions": sessions,
    "activities": activities,
    "events": events,
    "stream_order": stream_order,
    "first_record": records[0] if records else None,
    "last_record": records[-1] if records else None,
    "records": [{"timestamp": r.get("timestamp"), "distance": r.get("distance")} for r in records],
    "hr_values": [r.get("heart_rate") for r in records if r.get("heart_rate") is not None],
    "cadence_values": [r.get("cadence") for r in records if r.get("cadence") is not None],
    "power_values": [r.get("power") for r in records if r.get("power") is not None],
    "alt_min": min((r.get("enhanced_altitude", r.get("altitude")) for r in records if r.get("enhanced_altitude", r.get("altitude")) is not None), default=None),
    "alt_max": max((r.get("enhanced_altitude", r.get("altitude")) for r in records if r.get("enhanced_altitude", r.get("altitude")) is not None), default=None),
}))
`;
  try {
    const out = execFileSync(fitdecodePython, ["-c", script, tmpFile], { encoding: "utf8" });
    return JSON.parse(out);
  } finally {
    fs.unlinkSync(tmpFile);
  }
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

function encodeFitMessages(list) {
  const enc = new Encoder();
  for (const m of list) enc.writeMesg(m);
  return enc.close();
}

// Synthetic track: 5 laps x 100 s = 501 records, 404 m per lap (2020 m total), 4 m D+/D- per lap (20 m total).
// When `withJumps` is true, inject GPS jumps at records 150 and 350.
function buildSyntheticTrackFit({ withJumps = false, events = null, omitLapTimestamps = false } = {}) {
  const baseLat = 10.123456;
  const baseLon = 20.567890;
  const dLatPerMeter = 1 / 111195;
  const n = 501;
  const msgs = [
    {
      mesgNum: Profile.MesgNum.FILE_ID,
      type: "activity",
      manufacturer: "development",
      product: 1,
      timeCreated: new Date(BASE_TS_MS),
    },
  ];
  if (events) {
    for (const ev of events) msgs.push({ mesgNum: Profile.MesgNum.EVENT, ...ev });
  }

  // Build exact 4.04 m/s steps along a square/oval-like out-and-back track where every lap is 404 m
  let cum = 0;
  const lats = [];
  const lons = [];
  for (let i = 0; i < n; i++) {
    const lapPos = i % 100; // 0..99 within each lap
    const leg = lapPos <= 50 ? lapPos : 100 - lapPos; // 0 -> 50 -> 0 (202 m out + 202 m back = 404 m)
    const lat = baseLat + leg * 4.04 * dLatPerMeter;
    const lon = baseLon;
    lats.push(lat);
    lons.push(lon);
  }
  for (let i = 0; i < n; i++) {
    if (i > 0) cum += haversineMeters(lats[i - 1], lons[i - 1], lats[i], lons[i]);
    let lat = lats[i];
    let lon = lons[i];
    if (withJumps && (i === 150 || i === 350)) {
      lat += 0.0014; // ~155 m jump (> 12 m/s threshold)
    }
    const lapPos = i % 100;
    const alt = 50 + (lapPos <= 50 ? (lapPos / 50) * 4 : ((100 - lapPos) / 50) * 4);
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + i * 1000),
      positionLat: Math.round(lat * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(lon * DEG_TO_SEMICIRCLES),
      enhancedAltitude: alt,
      altitude: alt,
      heartRate: 150 + (i % 5),
      cadence: 85 + (i % 3),
      distance: i === 0 ? 0 : (i * 4.04),
      enhancedSpeed: 4.04,
      speed: 4.04,
    });
  }
  for (let j = 0; j < 5; j++) {
    const lap = {
      mesgNum: Profile.MesgNum.LAP,
      messageIndex: j,
      totalElapsedTime: 100,
      totalTimerTime: 100,
      totalDistance: 404,
      enhancedAvgSpeed: 4.04,
      avgSpeed: 4.04,
      enhancedMaxSpeed: 4.04,
      maxSpeed: 4.04,
      avgHeartRate: 152,
      totalAscent: 4,
      totalDescent: 4,
      sport: "running",
    };
    if (!omitLapTimestamps) {
      lap.startTime = new Date(BASE_TS_MS + j * 100 * 1000);
      lap.timestamp = new Date(BASE_TS_MS + (j + 1) * 100 * 1000);
    }
    msgs.push(lap);
  }
  msgs.push({
    mesgNum: Profile.MesgNum.SESSION,
    messageIndex: 0,
    startTime: new Date(BASE_TS_MS),
    timestamp: new Date(BASE_TS_MS + 500 * 1000),
    sport: "running",
    totalElapsedTime: 500,
    totalTimerTime: 500,
    totalDistance: 2020,
    enhancedAvgSpeed: 4.04,
    avgSpeed: 4.04,
    enhancedMaxSpeed: 4.04,
    maxSpeed: 4.04,
    avgHeartRate: 152,
    totalAscent: 20,
    totalDescent: 20,
  });
  msgs.push({
    mesgNum: Profile.MesgNum.ACTIVITY,
    timestamp: new Date(BASE_TS_MS + 500 * 1000),
    totalTimerTime: 500,
    numSessions: 1,
  });
  return encodeFitMessages(msgs);
}

// Synthetic stale-totals run: 40 records, 2 disjoint consecutive laps [0..19] and [20..39], device_info, power, cadence, HR.
function buildSyntheticStaleRunFit() {
  const baseLat = 10.123456;
  const baseLon = 20.567890;
  const dLatPerMeter = 1 / 111195;
  const msgs = [
    {
      mesgNum: Profile.MesgNum.FILE_ID,
      type: "activity",
      manufacturer: "development",
      product: 1,
      timeCreated: new Date(BASE_TS_MS),
    },
    {
      mesgNum: Profile.MesgNum.DEVICE_INFO,
      timestamp: new Date(BASE_TS_MS),
      deviceIndex: "creator",
      manufacturer: "development",
    },
  ];
  for (let i = 0; i < 40; i++) {
    let lat = baseLat + i * 3.1 * dLatPerMeter;
    if (i === 12) lat += 0.0014; // GPS jump
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + i * 1000),
      positionLat: Math.round(lat * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(baseLon * DEG_TO_SEMICIRCLES),
      enhancedAltitude: 100 + i * 0.01,
      altitude: 100 + i * 0.01,
      heartRate: 140 + (i % 10),
      cadence: 80 + (i % 5),
      distance: i * 3.1,
      enhancedSpeed: 3.0,
      speed: 3.0,
      power: 220 + i,
      temperature: 18,
    });
  }
  // Intentionally disjoint consecutive lap timestamps (0..19, 20..39) and stale totals (999 m, 99 m D+)
  msgs.push(
    {
      mesgNum: Profile.MesgNum.LAP,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 19 * 1000),
      totalElapsedTime: 19,
      totalTimerTime: 19,
      totalDistance: 999,
      enhancedAvgSpeed: 1,
      avgSpeed: 1,
      enhancedMaxSpeed: 2,
      maxSpeed: 2,
      avgHeartRate: 144,
      totalAscent: 99,
      totalDescent: 98,
      sport: "running",
    },
    {
      mesgNum: Profile.MesgNum.LAP,
      messageIndex: 1,
      startTime: new Date(BASE_TS_MS + 20 * 1000),
      timestamp: new Date(BASE_TS_MS + 39 * 1000),
      totalElapsedTime: 19,
      totalTimerTime: 19,
      totalDistance: 999,
      enhancedAvgSpeed: 1,
      avgSpeed: 1,
      enhancedMaxSpeed: 2,
      maxSpeed: 2,
      avgHeartRate: 144,
      totalAscent: 99,
      totalDescent: 98,
      sport: "running",
    },
    {
      mesgNum: Profile.MesgNum.SESSION,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 39 * 1000),
      sport: "running",
      totalElapsedTime: 39,
      totalTimerTime: 39,
      totalDistance: 999,
      enhancedAvgSpeed: 1,
      avgSpeed: 1,
      enhancedMaxSpeed: 2,
      maxSpeed: 2,
      avgHeartRate: 144,
      totalAscent: 99,
      totalDescent: 98,
    },
    {
      mesgNum: Profile.MesgNum.ACTIVITY,
      timestamp: new Date(BASE_TS_MS + 39 * 1000),
      totalTimerTime: 39,
      numSessions: 1,
    }
  );
  return encodeFitMessages(msgs);
}

// Synthetic treadmill activity: no GPS, no alt, no speed, 101 records, 300 m.
function buildSyntheticTreadmillFit() {
  const msgs = [
    {
      mesgNum: Profile.MesgNum.FILE_ID,
      type: "activity",
      manufacturer: "development",
      product: 1,
      timeCreated: new Date(BASE_TS_MS),
    },
  ];
  for (let i = 0; i < 101; i++) {
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + i * 1000),
      heartRate: 135,
      distance: i * 3,
    });
  }
  msgs.push({
    mesgNum: Profile.MesgNum.SESSION,
    startTime: new Date(BASE_TS_MS),
    timestamp: new Date(BASE_TS_MS + 100 * 1000),
    sport: "running",
    totalTimerTime: 100,
    totalDistance: 300,
  });
  return encodeFitMessages(msgs);
}

// Synthetic pause/resume activity with stale totals to trigger recomputation of active-duration avgSpeed.
function buildSyntheticPauseResumeFit() {
  const baseLat = 10.123456;
  const baseLon = 20.567890;
  const dLatPerMeter = 1 / 111195;
  const msgs = [
    {
      mesgNum: Profile.MesgNum.FILE_ID,
      type: "activity",
      manufacturer: "development",
      product: 1,
      timeCreated: new Date(BASE_TS_MS),
    },
  ];
  // Intentionally out-of-order events in input to verify chronological sorting & interleaving on export
  const events = [
    { timestamp: new Date(BASE_TS_MS + 80 * 1000), event: "timer", eventType: "stopAll" },
    { timestamp: new Date(BASE_TS_MS + 70 * 1000), event: "timer", eventType: "start" },
    { timestamp: new Date(BASE_TS_MS + 0 * 1000), event: "timer", eventType: "start" },
    { timestamp: new Date(BASE_TS_MS + 10 * 1000), event: "timer", eventType: "stop" },
  ];
  for (const ev of events) msgs.push({ mesgNum: Profile.MesgNum.EVENT, ...ev });

  // Active segment 1: t=0..10s, 4 m/s (40 m)
  for (let i = 0; i <= 10; i++) {
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + i * 1000),
      positionLat: Math.round((baseLat + i * 4 * dLatPerMeter) * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(baseLon * DEG_TO_SEMICIRCLES),
      distance: i * 4,
      enhancedSpeed: 4,
      speed: 4,
    });
  }
  // Pause from t=10s to t=70s (60 s paused)
  // Active segment 2: t=70..80s, 4 m/s (40 m -> total 80 m over 20 s active = 4.0 m/s)
  for (let i = 0; i <= 10; i++) {
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + (70 + i) * 1000),
      positionLat: Math.round((baseLat + (10 + i) * 4 * dLatPerMeter) * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(baseLon * DEG_TO_SEMICIRCLES),
      distance: 40 + i * 4,
      enhancedSpeed: 4,
      speed: 4,
    });
  }
  msgs.push(
    {
      mesgNum: Profile.MesgNum.LAP,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 80 * 1000),
      totalElapsedTime: 80,
      totalTimerTime: 20,
      totalDistance: 999, // stale to force recompute
      enhancedAvgSpeed: 1,
      avgSpeed: 1,
      enhancedMaxSpeed: 1,
      maxSpeed: 1,
      sport: "running",
    },
    {
      mesgNum: Profile.MesgNum.SESSION,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 80 * 1000),
      sport: "running",
      totalElapsedTime: 80,
      totalTimerTime: 20,
      totalDistance: 999, // stale to force recompute
      enhancedAvgSpeed: 1,
      avgSpeed: 1,
      enhancedMaxSpeed: 1,
      maxSpeed: 1,
    },
    {
      mesgNum: Profile.MesgNum.ACTIVITY,
      timestamp: new Date(BASE_TS_MS + 80 * 1000),
      totalTimerTime: 20,
      numSessions: 1,
    }
  );
  return encodeFitMessages(msgs);
}

// Synthetic irregular sampling: 1s @ 5 m/s (5 m), 10s @ 2 m/s (20 m), 1s @ 5 m/s (5 m).
// Active duration = 12 s, total distance = 30 m -> true weighted avgSpeed = 2.5 m/s (NOT 4.25 m/s unweighted).
function buildSyntheticIrregularSamplingFit() {
  const baseLat = 10.123456;
  const baseLon = 20.567890;
  const dLatPerMeter = 1 / 111195;
  const samples = [
    { t: 0, d: 0, v: 5 },
    { t: 1, d: 5, v: 5 },
    { t: 11, d: 25, v: 2 },
    { t: 12, d: 30, v: 5 },
  ];
  const msgs = [
    {
      mesgNum: Profile.MesgNum.FILE_ID,
      type: "activity",
      manufacturer: "development",
      product: 1,
      timeCreated: new Date(BASE_TS_MS),
    },
  ];
  for (const s of samples) {
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + s.t * 1000),
      positionLat: Math.round((baseLat + s.d * dLatPerMeter) * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(baseLon * DEG_TO_SEMICIRCLES),
      distance: s.d,
      enhancedSpeed: s.v,
      speed: s.v,
    });
  }
  msgs.push(
    {
      mesgNum: Profile.MesgNum.LAP,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 12 * 1000),
      totalElapsedTime: 12,
      totalTimerTime: 12,
      totalDistance: 999, // stale to force recompute
      enhancedAvgSpeed: 9,
      avgSpeed: 9,
      enhancedMaxSpeed: 9,
      maxSpeed: 9,
      sport: "running",
    },
    {
      mesgNum: Profile.MesgNum.SESSION,
      messageIndex: 0,
      startTime: new Date(BASE_TS_MS),
      timestamp: new Date(BASE_TS_MS + 12 * 1000),
      sport: "running",
      totalElapsedTime: 12,
      totalTimerTime: 12,
      totalDistance: 999, // stale to force recompute
      enhancedAvgSpeed: 9,
      avgSpeed: 9,
      enhancedMaxSpeed: 9,
      maxSpeed: 9,
    }
  );
  return encodeFitMessages(msgs);
}

function roundTripBytes(srcBytes, label) {
  const decoded = decodeFitBytes(srcBytes);
  const reportBefore = detectAnomalies(decoded.records, decoded.sport);
  const { fixed } = repairRecords(decoded.records, reportBefore.anomalies, null);
  const outBytes = buildFixedFitBytes(decoded.messages, decoded.records, fixed, {
    anomalies: reportBefore.anomalies,
    demUsed: false,
    decodeErrors: decoded.errors,
  });

  // Verify with fitsdk.js
  const reDec = new Decoder(Stream.fromByteArray(outBytes));
  assert.equal(reDec.isFIT(), true, `${label}: exported bytes must be valid FIT`);
  assert.equal(reDec.checkIntegrity(), true, `${label}: exported CRC integrity must pass`);
  const { messages: reMessages, errors: reErrors } = reDec.read({
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
  });
  assert.deepEqual(reErrors, [], `${label}: fitsdk re-decode must have zero errors`);

  const before = runFitDecode(srcBytes, `before-${label}`);
  const after = runFitDecode(outBytes, `after-${label}`);
  return { decoded, reportBefore, fixed, outBytes, reMessages, before, after };
}

test("piste.fit (healthy): preserves 5 laps, 2020 m, 20 m D+, activity, HR & cadence without smoothing", () => {
  const { reportBefore, reMessages, before, after } = roundTripBytes(buildSyntheticTrackFit(), "piste.fit");
  assert.equal(reportBefore.anomalies.length, 0);
  assert.equal(reMessages.lapMesgs.length, 5);
  assert.equal(reMessages.activityMesgs.length, 1);
  assert.equal(reMessages.sessionMesgs.length, 1);
  assert.equal(reMessages.recordMesgs.length, 501);

  const sumLaps = reMessages.lapMesgs.reduce((s, l) => s + l.totalDistance, 0);
  assert.ok(Math.abs(sumLaps - 2020) <= 0.01, `sumLaps=${sumLaps}`);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].totalDistance - 2020) <= 0.01);
  assert.ok(Math.abs(reMessages.recordMesgs.at(-1).distance - 2020) <= 0.01);
  assert.equal(reMessages.sessionMesgs[0].totalAscent, 20);
  assert.equal(reMessages.sessionMesgs[0].totalDescent, 20);
  assert.deepEqual(reMessages.lapMesgs.map((l) => l.totalAscent), [4, 4, 4, 4, 4]);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].avgSpeed - 4.04) <= 0.01);

  if (after) {
    assert.deepEqual(after.counts, before.counts);
    assert.equal(after.alt_min, before.alt_min);
    assert.equal(after.alt_max, before.alt_max);
    assert.deepEqual(after.hr_values, before.hr_values);
    assert.deepEqual(after.cadence_values, before.cadence_values);
  }
});

test("piste-sauts.fit: repairs GPS jumps with each lap within <= 0.1 m of exact boundary delta", () => {
  const { reportBefore, reMessages, before, after } = roundTripBytes(
    buildSyntheticTrackFit({ withJumps: true }),
    "piste-sauts.fit"
  );
  assert.ok(
    reportBefore.anomalies.some((a) => a.kind === "gps_jump"),
    "expected gps_jump anomaly"
  );
  assert.equal(reMessages.activityMesgs.length, 1);
  assert.equal(reMessages.lapMesgs.length, 5);

  const byTs = new Map(reMessages.recordMesgs.map((r) => [r.timestamp.getTime(), r]));
  for (let j = 0; j < reMessages.lapMesgs.length; j++) {
    const lap = reMessages.lapMesgs[j];
    const startRec = byTs.get(lap.startTime.getTime());
    const endRec = byTs.get(lap.timestamp.getTime());
    assert.ok(startRec && endRec, `lap ${j + 1}: exact boundary records must exist`);
    const expected = endRec.distance - startRec.distance;
    const gap = Math.abs(lap.totalDistance - expected);
    assert.ok(
      gap <= 0.1,
      `lap ${j + 1}: exported=${lap.totalDistance.toFixed(2)} m vs expected=${expected.toFixed(2)} m (gap=${gap.toFixed(2)} m > 0.1 m)`
    );
    assert.ok(lap.avgSpeed > 0 && lap.avgSpeed < 12, `lap ${j + 1}: avgSpeed=${lap.avgSpeed}`);
  }

  const lastDist = reMessages.recordMesgs.at(-1).distance;
  const sessDist = reMessages.sessionMesgs[0].totalDistance;
  const sumLaps = reMessages.lapMesgs.reduce((s, l) => s + l.totalDistance, 0);

  assert.ok(Math.abs(sumLaps - lastDist) <= 1.0, `sumLaps=${sumLaps} vs lastDist=${lastDist}`);
  assert.ok(Math.abs(sessDist - lastDist) <= 1.0, `sessDist=${sessDist} vs lastDist=${lastDist}`);
  assert.ok(Math.abs(sumLaps - sessDist) <= 1.0, `sumLaps=${sumLaps} vs sessDist=${sessDist}`);
  assert.equal(reMessages.sessionMesgs[0].totalAscent, 20);
  assert.equal(reMessages.sessionMesgs[0].totalDescent, 20);
  assert.ok(reMessages.sessionMesgs[0].maxSpeed < 12, `maxSpeed=${reMessages.sessionMesgs[0].maxSpeed}`);

  if (after) {
    assert.deepEqual(after.counts, before.counts);
    assert.equal(after.alt_min, before.alt_min);
    assert.equal(after.alt_max, before.alt_max);
    assert.deepEqual(after.hr_values, before.hr_values);
    assert.deepEqual(after.cadence_values, before.cadence_values);
    // Independent fitdecode check on every lap boundary delta
    const pyByTs = new Map(after.records.map((r) => [r.timestamp, r.distance]));
    for (let j = 0; j < after.laps.length; j++) {
      const lap = after.laps[j];
      const expected = pyByTs.get(lap.timestamp) - pyByTs.get(lap.start_time);
      assert.ok(
        Math.abs(lap.total_distance - expected) <= 0.1,
        `fitdecode lap ${j + 1}: ${lap.total_distance} vs ${expected}`
      );
    }
  }
});

test("courir.fit (stale totals + GPS jump + disjoint laps): recomputes coherently and preserves device_info/power/cadence/HR", () => {
  const { reMessages, before, after } = roundTripBytes(buildSyntheticStaleRunFit(), "courir.fit");
  assert.equal(reMessages.deviceInfoMesgs.length, 1);
  assert.equal(reMessages.activityMesgs.length, 1);
  assert.equal(reMessages.lapMesgs.length, 2);

  const lastDist = reMessages.recordMesgs.at(-1).distance;
  const sessDist = reMessages.sessionMesgs[0].totalDistance;
  const sumLaps = reMessages.lapMesgs.reduce((s, l) => s + l.totalDistance, 0);

  assert.ok(Math.abs(sumLaps - lastDist) <= 1.0, `sumLaps=${sumLaps} vs lastDist=${lastDist}`);
  assert.ok(Math.abs(sessDist - lastDist) <= 1.0, `sessDist=${sessDist} vs lastDist=${lastDist}`);
  assert.ok(lastDist < 200, `stale 999 m must be replaced, got ${lastDist}`);
  assert.ok(reMessages.sessionMesgs[0].totalAscent < 20, `stale 99 m ascent must be replaced`);
  assert.ok(reMessages.sessionMesgs[0].avgSpeed > 2.0 && reMessages.sessionMesgs[0].avgSpeed < 12);

  if (after) {
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.hr_values, before.hr_values);
    assert.deepEqual(after.cadence_values, before.cadence_values);
    assert.deepEqual(after.power_values, before.power_values);
  }
});

test("tapis.fit (no GPS): preserves distance, HR, and message counts without inventing GPS/alt/speed", () => {
  const { reportBefore, reMessages, before, after } = roundTripBytes(
    buildSyntheticTreadmillFit(),
    "tapis.fit"
  );
  assert.equal(reportBefore.anomalies.length, 0);
  assert.equal(reMessages.recordMesgs.at(-1).distance, 300);
  assert.equal(reMessages.sessionMesgs[0].totalDistance, 300);
  assert.equal(reMessages.sessionMesgs[0].totalAscent, undefined);
  assert.equal(reMessages.sessionMesgs[0].avgSpeed, undefined);

  if (after) {
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.hr_values, before.hr_values);
  }
});

test("missing lap boundaries fallback: proportional split preserves coherent sum within <= 1 m", () => {
  const { reMessages } = roundTripBytes(
    buildSyntheticTrackFit({ withJumps: true, omitLapTimestamps: true }),
    "missing-lap-bounds.fit"
  );
  assert.equal(reMessages.lapMesgs.length, 5);
  const lastDist = reMessages.recordMesgs.at(-1).distance;
  const sessDist = reMessages.sessionMesgs[0].totalDistance;
  const sumLaps = reMessages.lapMesgs.reduce((s, l) => s + l.totalDistance, 0);
  assert.ok(Math.abs(sumLaps - lastDist) <= 1.0, `sumLaps=${sumLaps} vs lastDist=${lastDist}`);
  assert.ok(Math.abs(sessDist - lastDist) <= 1.0, `sessDist=${sessDist} vs lastDist=${lastDist}`);
});

test("pause/resume eventMesgs: interleaves chronologically and computes active-duration avgSpeed", () => {
  const { outBytes, reMessages, after } = roundTripBytes(
    buildSyntheticPauseResumeFit(),
    "pause-resume.fit"
  );
  assert.equal(reMessages.eventMesgs.length, 4);
  const eventTypes = reMessages.eventMesgs.map((e) => e.eventType);
  assert.deepEqual(eventTypes, ["start", "stop", "start", "stopAll"]);
  const eventTimes = reMessages.eventMesgs.map((e) => e.timestamp.getTime());
  for (let i = 1; i < eventTimes.length; i++) {
    assert.ok(eventTimes[i] >= eventTimes[i - 1], "events must be monotonically ordered by timestamp");
  }

  // Active duration = 20 s (0..10 + 70..80), distance = 80 m -> active avgSpeed = 4.0 m/s (NOT 80/80 = 1.0 m/s)
  assert.ok(Math.abs(reMessages.lapMesgs[0].totalDistance - 80) <= 0.1);
  assert.ok(Math.abs(reMessages.lapMesgs[0].avgSpeed - 4.0) <= 0.05, `lap avgSpeed=${reMessages.lapMesgs[0].avgSpeed}`);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].avgSpeed - 4.0) <= 0.05, `sess avgSpeed=${reMessages.sessionMesgs[0].avgSpeed}`);

  // Verify raw interleaved stream order using fitdecode when available
  if (after) {
    assert.equal(after.counts.event, 4);
    const evs = after.stream_order.filter((x) => x.kind === "event");
    assert.deepEqual(evs.map((e) => e.event_type), ["start", "stop", "start", "stop_all"]);
    // Every item in stream_order (records + events) must be non-decreasing in timestamp
    for (let i = 1; i < after.stream_order.length; i++) {
      assert.ok(
        after.stream_order[i].ts >= after.stream_order[i - 1].ts,
        `stream order violation at index ${i}: ${after.stream_order[i - 1].ts} > ${after.stream_order[i].ts}`
      );
    }
    // start@0 precedes first record@0, stop@10 follows record@10 and precedes start@70, stop_all@80 follows last record@80
    assert.equal(after.stream_order[0].kind, "event");
    assert.equal(after.stream_order[0].event_type, "start");
    assert.equal(after.stream_order.at(-1).kind, "event");
    assert.equal(after.stream_order.at(-1).event_type, "stop_all");
  } else {
    assert.ok(outBytes.byteLength > 0);
  }
});

test("irregular sampling: lap and session avgSpeed are weighted by active duration", () => {
  const { reMessages } = roundTripBytes(
    buildSyntheticIrregularSamplingFit(),
    "irregular-sampling.fit"
  );
  // 30 m over 12 s active = 2.5 m/s (unweighted mean of [5,5,2,5] would be 4.25 m/s)
  assert.ok(Math.abs(reMessages.lapMesgs[0].totalDistance - 30) <= 0.1);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].totalDistance - 30) <= 0.1);
  assert.ok(Math.abs(reMessages.lapMesgs[0].avgSpeed - 2.5) <= 0.02, `lap avgSpeed=${reMessages.lapMesgs[0].avgSpeed}`);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].avgSpeed - 2.5) <= 0.02, `sess avgSpeed=${reMessages.sessionMesgs[0].avgSpeed}`);
  assert.ok(Math.abs(reMessages.lapMesgs[0].enhancedAvgSpeed - 2.5) <= 0.02);
  assert.ok(Math.abs(reMessages.sessionMesgs[0].enhancedAvgSpeed - 2.5) <= 0.02);
});

test("refuses export explicitly for truncated/corrupt, multisport, partial decode, unknown mesgs, and dev fields", () => {
  const srcBytes = buildSyntheticTrackFit();

  // Truncated FIT file
  assert.throws(() => decodeFitBytes(srcBytes.slice(0, 200)), /integrity|truncated|decode/i);

  const decoded = decodeFitBytes(srcBytes);

  // Partial decode errors
  assert.throws(
    () => validateExportableMessages(decoded.messages, decoded.records, { decodeErrors: ["bad crc"] }),
    /tronqué|partiellement/i
  );

  // Multisport (multiple sessions)
  assert.throws(
    () =>
      validateExportableMessages(
        { ...decoded.messages, sessionMesgs: [decoded.messages.sessionMesgs[0], decoded.messages.sessionMesgs[0]] },
        decoded.records
      ),
    /multisport/i
  );

  // Multisport (numSessions > 1)
  assert.throws(
    () =>
      validateExportableMessages(
        { ...decoded.messages, activityMesgs: [{ ...decoded.messages.activityMesgs[0], numSessions: 2 }] },
        decoded.records
      ),
    /multisport/i
  );

  // Unknown message type that would be dropped
  assert.throws(
    () =>
      validateExportableMessages(
        { ...decoded.messages, unknownFutureMesgs: [{ foo: 1 }] },
        decoded.records
      ),
    /non pris en charge|perte de données/i
  );

  // Developer field definitions that would be lost
  assert.throws(
    () =>
      validateExportableMessages(
        { ...decoded.messages, fieldDescriptionMesgs: [{ fieldName: "custom" }] },
        decoded.records
      ),
    /développeur/i
  );

  // Record count mismatch
  assert.throws(
    () => validateExportableMessages(decoded.messages, decoded.records.slice(0, 10)),
    /nombre de records/i
  );
});
