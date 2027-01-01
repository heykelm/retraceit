import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicSiteDir = path.resolve(__dirname, "..");
const fitsdkPath = path.join(publicSiteDir, "vendor", "fit-codec.js");
const analyzerPath = path.join(publicSiteDir, "analyzer.js");
const fitsdkUrl = pathToFileURL(fitsdkPath).href;
const analyzerUrl = pathToFileURL(analyzerPath).href;

const DEG_TO_SEMICIRCLES = 2 ** 31 / 180;
const BASE_TS_MS = Date.UTC(2020, 0, 1, 0, 0, 0);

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

const analyzer = await import(analyzerUrl);
const { Encoder, Profile } = await import(fitsdkUrl);

// --- Lightweight DOM + Leaflet + Blob/URL harness for exercising analyzer.js in Node ---

function makeElement(tag = "div", id = "") {
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    className: "",
    width: 900,
    height: 220,
    style: {},
    children,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "class") el.className = String(v);
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    remove() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    click() {
      el.dispatchEvent("click", {});
    },
    scrollIntoView() {},
    getContext() {
      return {
        clearRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fillText() {},
        save() {},
        restore() {},
        setLineDash() {},
        strokeStyle: "",
        fillStyle: "",
        lineWidth: 1,
        font: "",
      };
    },
  };
  return el;
}

function installDomEnv({ lang = "fr" } = {}) {
  const elements = new Map();
  const ids = [
    "upload-status",
    "results",
    "res-file-title",
    "score-before",
    "score-after",
    "verdict-text",
    "btn-dem",
    "btn-dl-fit",
    "btn-dl-gpx",
    "btn-demo",
    "btn-cta-analyze",
    "map",
    "compare-bars",
    "elevation-chart",
    "anomaly-tbody",
    "dropzone",
    "fit-input",
  ];
  for (const id of ids) elements.set(id, makeElement("div", id));
  elements.get("results").hidden = true;

  const mapInstances = [];
  let activeLayers = [];
  const fakeLeaflet = {
    map(container) {
      const inst = {
        container,
        removed: false,
        layers: [],
        fitBoundsCalled: 0,
        invalidateSizeCalled: 0,
        fitBounds() {
          inst.fitBoundsCalled++;
        },
        invalidateSize() {
          inst.invalidateSizeCalled++;
        },
        remove() {
          inst.removed = true;
        },
      };
      mapInstances.push(inst);
      return inst;
    },
    tileLayer() {
      return { addTo: () => ({}) };
    },
    layerGroup() {
      const lg = {
        addTo() {
          return lg;
        },
        clearLayers() {
          activeLayers = [];
        },
      };
      return lg;
    },
    polyline(coords, opts) {
      const line = {
        kind: "polyline",
        coords,
        opts,
        getBounds: () => ({ coords }),
        addTo() {
          activeLayers.push(line);
          return line;
        },
      };
      return line;
    },
    circleMarker(coord, opts) {
      const cm = {
        kind: "circleMarker",
        coord,
        opts,
        bindPopup() {
          return cm;
        },
        addTo() {
          activeLayers.push(cm);
          return cm;
        },
      };
      return cm;
    },
  };

  const downloads = [];
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;

  globalThis.document = {
    documentElement: { lang },
    body: makeElement("body"),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener() {},
  };
  globalThis.window = {
    L: fakeLeaflet,
  };
  URL.createObjectURL = (blob) => {
    downloads.push(blob);
    return `blob:test-${downloads.length}`;
  };
  URL.revokeObjectURL = () => {};

  return {
    elements,
    mapInstances,
    getActiveLayers: () => activeLayers,
    downloads,
    restore() {
      globalThis.document = origDoc;
      globalThis.window = origWin;
      URL.createObjectURL = origCreateObj;
      URL.revokeObjectURL = origRevokeObj;
    },
  };
}

function encodeFitMessages(list) {
  const enc = new Encoder();
  for (const m of list) enc.writeMesg(m);
  return enc.close();
}

function buildTrackFit({ withJumps = false, count = 501, altBase = 50, altAmp = 2 } = {}) {
  const baseLat = 43.55;
  const baseLon = 7.01;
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
  for (let i = 0; i < count; i++) {
    const lapPos = i % 100;
    const leg = lapPos <= 50 ? lapPos : 100 - lapPos;
    let lat = baseLat + leg * 4.04 * dLatPerMeter;
    const lon = baseLon;
    if (withJumps && (i === 150 || i === 350)) {
      lat += 0.0014;
    }
    const alt = altBase + altAmp * Math.sin((i / 50) * Math.PI);
    msgs.push({
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: new Date(BASE_TS_MS + i * 1000),
      positionLat: Math.round(lat * DEG_TO_SEMICIRCLES),
      positionLong: Math.round(lon * DEG_TO_SEMICIRCLES),
      enhancedAltitude: alt,
      altitude: alt,
      heartRate: 150 + (i % 5),
      cadence: 85 + (i % 3),
      distance: i * 4.04,
      enhancedSpeed: 4.04,
      speed: 4.04,
    });
  }
  msgs.push({
    mesgNum: Profile.MesgNum.SESSION,
    messageIndex: 0,
    startTime: new Date(BASE_TS_MS),
    timestamp: new Date(BASE_TS_MS + (count - 1) * 1000),
    sport: "running",
    totalElapsedTime: count - 1,
    totalTimerTime: count - 1,
    totalDistance: (count - 1) * 4.04,
    enhancedAvgSpeed: 4.04,
    avgSpeed: 4.04,
  });
  msgs.push({
    mesgNum: Profile.MesgNum.ACTIVITY,
    timestamp: new Date(BASE_TS_MS + (count - 1) * 1000),
    totalTimerTime: count - 1,
    numSessions: 1,
  });
  return encodeFitMessages(msgs);
}

function buildTreadmillFit() {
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

function makeFakeFile(name, bytes) {
  return {
    name,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSentinelResponse(length, sentinelAlt = 654) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { results: Array.from({ length }, () => ({ elevation: sentinelAlt })) };
    },
  };
}

// Strict, standalone XML well-formedness checker for GPX exports
function assertValidGpxXml(xml) {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), "must start with XML declaration");
  assert.ok(xml.includes('xmlns="http://www.topografix.com/GPX/1/1"'), "must declare GPX 1.1 namespace");
  assert.ok(xml.includes('version="1.1"'), "must declare GPX version 1.1");

  // No bare unescaped ampersands outside valid entities
  const badAmp = xml.match(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/);
  assert.equal(badAmp, null, `unescaped '&' found in GPX XML near: ${badAmp ? xml.slice(Math.max(0, badAmp.index - 20), badAmp.index + 30) : ""}`);

  // Basic stack-based tag matching
  const withoutDecl = xml.replace(/<\?xml[^>]*\?>/, "");
  const tagRe = /<\/?([a-zA-Z_][\w:.-]*)(?:\s[^<>]*)?\/?>/g;
  const stack = [];
  let match;
  let pos = 0;
  while ((match = tagRe.exec(withoutDecl)) !== null) {
    const textBetween = withoutDecl.slice(pos, match.index);
    assert.ok(!textBetween.includes("<") && !textBetween.includes(">"), `unescaped < or > in text node: ${textBetween}`);
    const full = match[0];
    const name = match[1];
    if (full.startsWith("</")) {
      const top = stack.pop();
      assert.equal(top, name, `mismatched closing tag </${name}> (expected </${top}>)`);
    } else if (!full.endsWith("/>")) {
      stack.push(name);
    }
    pos = match.index + full.length;
  }
  assert.deepEqual(stack, [], `unclosed XML tags: ${stack.join(", ")}`);
}

// --- Step 1: Blocking regression tests for RT03 & RT04 ---

test("RT03 BLOCKING: stale Open-Elevation response (same length 501 pts) MUST NOT overwrite second activity", async () => {
  const env = installDomEnv({ lang: "fr" });
  const origFetch = globalThis.fetch;
  const deferred = createDeferred();
  let capturedSignal = null;
  let fetchCalls = 0;

  globalThis.fetch = async (url, init = {}) => {
    fetchCalls++;
    capturedSignal = init.signal || null;
    const body = JSON.parse(init.body || "{}");
    const n = (body.locations || []).length;
    await deferred.promise;
    return makeSentinelResponse(n, 654);
  };

  try {
    assert.equal(typeof analyzer.handleFile, "function", "analyzer must export handleFile");
    assert.equal(typeof analyzer.runDemRecalibration, "function", "analyzer must export runDemRecalibration");
    assert.equal(typeof analyzer.getState, "function", "analyzer must export getState");

    const jumpsBytes = buildTrackFit({ withJumps: true, count: 501, altBase: 50, altAmp: 2 });
    const healthyBytes = buildTrackFit({ withJumps: false, count: 501, altBase: 50, altAmp: 2 });

    await analyzer.handleFile(makeFakeFile("piste-sauts.fit", jumpsBytes));
    const demPromise = analyzer.runDemRecalibration();
    assert.equal(fetchCalls, 1, "DEM fetch should start for first activity");

    // Load second activity of EXACT SAME LENGTH (501 pts, altitudes 48–52 m)
    await analyzer.handleFile(makeFakeFile("piste.fit", healthyBytes));
    assert.equal(capturedSignal?.aborted, true, "in-flight DEM request must be aborted on new file load");

    const stateBeforeStale = analyzer.getState();
    const fitBefore = analyzer.buildFixedFitBytes(
      stateBeforeStale.messages,
      stateBeforeStale.records,
      stateBeforeStale.fixed,
      { anomalies: stateBeforeStale.reportBefore.anomalies, demUsed: stateBeforeStale.demUsed, decodeErrors: stateBeforeStale.decodeErrors }
    );
    const gpxBefore = analyzer.buildGpx(stateBeforeStale.fixed, stateBeforeStale.fileName);
    const statusBefore = env.elements.get("upload-status").textContent;
    const verdictBefore = env.elements.get("verdict-text").textContent;
    const btnDisabledBefore = env.elements.get("btn-dem").disabled;

    // Resolve stale DEM response with sentinel 654 m
    deferred.resolve();
    await demPromise;

    const stateAfterStale = analyzer.getState();
    assert.equal(stateAfterStale.fileName, "piste.fit");
    assert.equal(stateAfterStale.demUsed, false, "stale DEM response must NOT flip demUsed");
    assert.equal(stateAfterStale.baroDemCorr, null, "stale DEM response must NOT write baroDemCorr");

    // All 501 altitudes must remain in [48, 52], NEVER 654
    for (const r of stateAfterStale.fixed) {
      assert.ok(r.alt >= 47.9 && r.alt <= 52.1, `stale altitude leaked into second activity: ${r.alt}`);
    }

    const fitAfter = analyzer.buildFixedFitBytes(
      stateAfterStale.messages,
      stateAfterStale.records,
      stateAfterStale.fixed,
      { anomalies: stateAfterStale.reportBefore.anomalies, demUsed: stateAfterStale.demUsed, decodeErrors: stateAfterStale.decodeErrors }
    );
    const gpxAfter = analyzer.buildGpx(stateAfterStale.fixed, stateAfterStale.fileName);
    assert.deepEqual(fitAfter, fitBefore, "exported FIT bytes must be identical after stale DEM response");
    assert.equal(gpxAfter, gpxBefore, "exported GPX must be identical after stale DEM response");
    assert.equal(env.elements.get("upload-status").textContent, statusBefore);
    assert.equal(env.elements.get("verdict-text").textContent, verdictBefore);
    assert.equal(env.elements.get("btn-dem").disabled, btnDisabledBefore);
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("RT03: stale Open-Elevation response ignored after different-length file, demo load, and invalid import", async () => {
  const env = installDomEnv({ lang: "fr" });
  const origFetch = globalThis.fetch;

  try {
    // Variant A: different-length file (120 pts vs 501 pts)
    let def = createDeferred();
    globalThis.fetch = async (url, init = {}) => {
      const n = (JSON.parse(init.body || "{}").locations || []).length;
      await def.promise;
      return makeSentinelResponse(n, 777);
    };
    await analyzer.handleFile(makeFakeFile("a-501.fit", buildTrackFit({ withJumps: true, count: 501 })));
    let p = analyzer.runDemRecalibration();
    await analyzer.handleFile(makeFakeFile("b-120.fit", buildTrackFit({ withJumps: false, count: 120, altBase: 20, altAmp: 1 })));
    def.resolve();
    await p;
    assert.equal(analyzer.getState().fileName, "b-120.fit");
    assert.equal(analyzer.getState().demUsed, false);
    assert.ok(analyzer.getState().fixed.every((r) => r.alt < 30));

    // Variant B: demo loaded mid-flight
    def = createDeferred();
    await analyzer.handleFile(makeFakeFile("a-501.fit", buildTrackFit({ withJumps: true, count: 501 })));
    p = analyzer.runDemRecalibration();
    analyzer.loadDemoActivity();
    def.resolve();
    await p;
    assert.equal(analyzer.getState().isDemo, true);
    assert.equal(analyzer.getState().demUsed, false);
    assert.ok(analyzer.getState().fixed.every((r) => r.alt < 100));

    // Variant C: invalid file import mid-flight
    def = createDeferred();
    await analyzer.handleFile(makeFakeFile("a-501.fit", buildTrackFit({ withJumps: true, count: 501 })));
    p = analyzer.runDemRecalibration();
    await analyzer.handleFile(makeFakeFile("broken.fit", new Uint8Array([1, 2, 3, 4])));
    def.resolve();
    await p;
    assert.equal(analyzer.getState().statusKind, "error");
    assert.equal(analyzer.getState().records.length, 0);
    assert.equal(env.elements.get("results").hidden, true);
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("RT03: treadmill (no GPS) is NOT scored 100/100, preserves 300 m, and disables GPX & DEM", async () => {
  const env = installDomEnv({ lang: "fr" });
  try {
    await analyzer.handleFile(makeFakeFile("tapis.fit", buildTreadmillFit()));
    const st = analyzer.getState();
    assert.equal(st.reportBefore.gpsInsufficient, true);
    assert.equal(st.reportBefore.score, null, "no-GPS activity must have score=null, never 100");
    assert.equal(st.statusKind, "insufficient_gps");
    assert.equal(st.records.at(-1).distance, 300);

    const scoreBeforeText = env.elements.get("score-before").textContent;
    const scoreAfterText = env.elements.get("score-after").textContent;
    assert.ok(!scoreBeforeText.includes("100"), `score-before must not show 100: ${scoreBeforeText}`);
    assert.ok(!scoreAfterText.includes("100"), `score-after must not show 100: ${scoreAfterText}`);
    assert.equal(env.elements.get("btn-dl-gpx").disabled, true);
    assert.equal(env.elements.get("btn-dl-gpx").hidden, true);
    assert.equal(env.elements.get("btn-dem").disabled, true);
    assert.equal(env.elements.get("btn-dem").hidden, true);
    assert.equal(env.elements.get("btn-dl-fit").disabled, false);

    // exportGpx must not produce an empty GPX file
    const beforeDownloads = env.downloads.length;
    analyzer.exportGpx();
    assert.equal(env.downloads.length, beforeDownloads, "exportGpx must not download empty GPX for treadmill");
  } finally {
    env.restore();
  }
});

test("RT03: GPX XML validity escapes special characters including 'piste & course.fit' (501 trkpt)", () => {
  const decoded = analyzer.decodeFitBytes(buildTrackFit({ withJumps: false, count: 501 }));
  const report = analyzer.detectAnomalies(decoded.records, decoded.sport);
  const { fixed } = analyzer.repairRecords(decoded.records, report.anomalies, null);

  assert.equal(typeof analyzer.escapeXml, "function", "analyzer must export escapeXml");
  assert.equal(typeof analyzer.buildGpx, "function", "analyzer must export buildGpx");
  assert.equal(
    analyzer.escapeXml(`a & b < c > d " e ' f`),
    `a &amp; b &lt; c &gt; d &quot; e &apos; f`
  );

  const gpx = analyzer.buildGpx(fixed, `piste & course <test> "1" '2'.fit`);
  assertValidGpxXml(gpx);
  assert.ok(gpx.includes("piste &amp; course &lt;test&gt; &quot;1&quot; &apos;2&apos;.fit"));
  const trkpts = gpx.match(/<trkpt /g) || [];
  const times = gpx.match(/<time>/g) || [];
  assert.equal(trkpts.length, 501);
  assert.equal(times.length, 501);
});

test("RT03: state reset across GPS -> tapis -> GPS restores map, controls, and status cleanly", async () => {
  const env = installDomEnv({ lang: "fr" });
  try {
    const gpsBytes = buildTrackFit({ withJumps: false, count: 501 });
    const tapisBytes = buildTreadmillFit();

    await analyzer.handleFile(makeFakeFile("piste1.fit", gpsBytes));
    assert.equal(analyzer.getState().statusKind, "healthy");
    assert.equal(env.mapInstances.length, 1);
    assert.equal(env.elements.get("btn-dl-gpx").disabled, false);
    assert.equal(env.elements.get("btn-dem").disabled, false);

    await analyzer.handleFile(makeFakeFile("tapis.fit", tapisBytes));
    assert.equal(analyzer.getState().statusKind, "insufficient_gps");
    assert.equal(env.mapInstances[0].removed, true, "Leaflet map must be destroyed when switching to no-GPS");
    assert.equal(env.elements.get("btn-dl-gpx").disabled, true);
    assert.equal(env.elements.get("btn-dem").disabled, true);

    await analyzer.handleFile(makeFakeFile("piste2.fit", gpsBytes));
    assert.equal(analyzer.getState().statusKind, "healthy");
    assert.equal(env.mapInstances.length, 2, "Leaflet map must be freshly re-created on return to GPS");
    assert.equal(env.mapInstances[1].removed, false);
    assert.ok(env.mapInstances[1].fitBoundsCalled >= 1);
    assert.equal(env.elements.get("btn-dl-gpx").disabled, false);
    assert.equal(env.elements.get("btn-dl-gpx").hidden, false);
    assert.equal(env.elements.get("btn-dem").disabled, false);
    assert.equal(env.elements.get("btn-dem").hidden, false);
  } finally {
    env.restore();
  }
});

test("RT03: importing the exact same file twice succeeds cleanly", async () => {
  const env = installDomEnv({ lang: "fr" });
  try {
    const bytes = buildTrackFit({ withJumps: true, count: 501 });
    await analyzer.handleFile(makeFakeFile("same.fit", bytes));
    const firstRunId = analyzer.getState().analysisRunId;
    const firstScore = analyzer.getState().reportBefore.score;

    await analyzer.handleFile(makeFakeFile("same.fit", bytes));
    const secondRunId = analyzer.getState().analysisRunId;
    const secondScore = analyzer.getState().reportBefore.score;

    assert.ok(secondRunId > firstRunId, "analysisRunId must increment on double import");
    assert.equal(secondScore, firstScore);
    assert.equal(analyzer.getState().records.length, 501);
  } finally {
    env.restore();
  }
});

test("RT04: demo uses exact same detectAnomalies + repairRecords pipeline (no hardcoded demUsed/0.42, no fetch)", async () => {
  const env = installDomEnv({ lang: "fr" });
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("fetch must NEVER be called in demo mode");
  };

  try {
    analyzer.loadDemoActivity();
    const st = analyzer.getState();

    assert.equal(st.isDemo, true);
    assert.equal(st.demUsed, false, "demo must NOT hardcode demUsed: true");
    assert.equal(st.baroDemCorr, null, "demo must NOT hardcode baroDemCorr: 0.42");

    // Re-run the exact real pipeline on the demo's raw records and verify 100% parity
    const expectedBefore = analyzer.detectAnomalies(st.records, "running");
    const { fixed: expectedFixed } = analyzer.repairRecords(st.records, expectedBefore.anomalies, null);
    const expectedAfter = analyzer.detectAnomalies(expectedFixed, "running");

    assert.deepEqual(st.reportBefore, expectedBefore);
    assert.deepEqual(st.fixed, expectedFixed);
    assert.deepEqual(st.reportAfter, expectedAfter);

    // DEM button disabled & hidden on demo; calling runDemRecalibration is a no-op
    assert.equal(env.elements.get("btn-dem").disabled, true);
    assert.equal(env.elements.get("btn-dem").hidden, true);
    await analyzer.runDemRecalibration();
    assert.equal(fetchCalled, false, "Open-Elevation fetch must never fire on demo");

    // Clear synthetic demo label
    const title = env.elements.get("res-file-title").textContent;
    assert.ok(/exemple|demo|démo/i.test(title), `demo title must clearly label synthetic demo: ${title}`);
    assert.equal(env.elements.get("btn-cta-analyze").disabled, false);
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

// --- RT06: Full FR/EN localization, verdict-first UX, consent dialog, and jargon-free copy ---

test("RT06: Open-Elevation consent dialog opens without sending fetch; cancel sends 0 requests", async () => {
  const env = installDomEnv({ lang: "fr" });
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("fetch must NOT be called before explicit consent");
  };

  // Add mock <dialog>
  const dialog = makeElement("dialog", "dem-consent-dialog");
  dialog.open = false;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const cancelBtn = makeElement("button", "btn-dem-cancel");
  cancelBtn.focus = () => {};
  const origGetById = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => {
    if (id === "dem-consent-dialog") return dialog;
    if (id === "btn-dem-cancel") return cancelBtn;
    return origGetById(id);
  };

  try {
    await analyzer.handleFile(makeFakeFile("piste-sauts.fit", buildTrackFit({ withJumps: true, count: 501 })));
    analyzer.openDemConsentDialog();
    assert.equal(dialog.open, true, "consent dialog must open on request");
    assert.equal(fetchCalls, 0, "opening consent dialog must send 0 network requests");

    analyzer.closeDemConsentDialog();
    assert.equal(dialog.open, false, "cancel must close consent dialog");
    assert.equal(fetchCalls, 0, "canceling consent dialog must send 0 network requests");
    assert.equal(analyzer.getState().demUsed, false);
    assert.ok(analyzer.getState().fixed.length === 501, "local analysis must remain usable after cancel");

    // On demo mode, consent dialog must NOT open
    analyzer.loadDemoActivity();
    analyzer.openDemConsentDialog();
    assert.equal(dialog.open, false, "consent dialog must not open on synthetic demo");
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    env.restore();
  }
});

test("RT06: FR and EN verdicts, healthy/insufficient messages, and conditional below-0 m block", async () => {
  // FR checks
  let env = installDomEnv({ lang: "fr" });
  const frSummary = makeElement("div", "verdict-summary");
  const origGetFr = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === "verdict-summary" ? frSummary : origGetFr(id));
  try {
    await analyzer.handleFile(makeFakeFile("saine.fit", buildTrackFit({ withJumps: false, count: 501 })));
    assert.equal(env.elements.get("verdict-text").textContent, "Aucun écart détecté. Gardez votre fichier original.");
    assert.ok(!env.elements.get("compare-bars").innerHTML.includes("Points sous 0 m"), "do not show below-0 block when ptsBelow0 === 0");
    assert.ok(env.elements.get("compare-bars").innerHTML.includes("Distance montre vs estimation GPS"));

    await analyzer.handleFile(makeFakeFile("tapis.fit", buildTreadmillFit()));
    assert.ok(env.elements.get("score-before").textContent.includes("N/A — GPS insuffisant"));
    assert.ok(env.elements.get("verdict-text").textContent.includes("Cette séance ne contient pas assez de positions pour vérifier le GPS."));

    await analyzer.handleFile(makeFakeFile("sauts.fit", buildTrackFit({ withJumps: true, count: 501 })));
    assert.ok(env.elements.get("anomaly-tbody").innerHTML !== undefined);
    assert.equal(frSummary.hidden, false);
    assert.ok(frSummary.innerHTML.includes("Écart de distance"));
  } finally {
    env.restore();
  }

  // EN checks
  env = installDomEnv({ lang: "en" });
  const enSummary = makeElement("div", "verdict-summary");
  const origGetEn = globalThis.document.getElementById;
  globalThis.document.getElementById = (id) => (id === "verdict-summary" ? enSummary : origGetEn(id));
  try {
    await analyzer.handleFile(makeFakeFile("healthy.fit", buildTrackFit({ withJumps: false, count: 501 })));
    assert.equal(env.elements.get("verdict-text").textContent, "No issue detected. Keep your original file.");
    assert.ok(env.elements.get("compare-bars").innerHTML.includes("Watch distance vs GPS estimate"));

    await analyzer.handleFile(makeFakeFile("treadmill.fit", buildTreadmillFit()));
    assert.ok(env.elements.get("score-before").textContent.includes("N/A — Insufficient GPS"));
    assert.ok(env.elements.get("verdict-text").textContent.includes("This activity does not contain enough positions to verify GPS."));
  } finally {
    env.restore();
  }
});

test("RT06: index.html, en/index.html, and site.css satisfy consent wording, jargon-free copy, and scroll margin", () => {
  const frHtml = fs.readFileSync(path.join(publicSiteDir, "index.html"), "utf8");
  const enHtml = fs.readFileSync(path.join(publicSiteDir, "en", "index.html"), "utf8");
  const css = fs.readFileSync(path.join(publicSiteDir, "site.css"), "utf8");

  // Exact consent wording FR
  assert.ok(frHtml.includes('id="dem-consent-dialog"'));
  assert.ok(frHtml.includes("Pour comparer l’altitude au terrain, RetraceIt enverra jusqu’à 150 positions du parcours à Open-Elevation."));
  assert.ok(frHtml.includes("Envoyer et comparer"));
  assert.ok(frHtml.includes("Rester en local"));

  // Exact consent wording EN
  assert.ok(enHtml.includes('id="dem-consent-dialog"'));
  assert.ok(enHtml.includes("To compare elevation against terrain, RetraceIt will send up to 150 track positions to Open-Elevation."));
  assert.ok(enHtml.includes("Send and compare"));
  assert.ok(enHtml.includes("Stay local"));

  // Jargon-free Garmin copy FR & EN
  for (const jargon of ["OAuth 2.0", "Starter", "Activity Details"]) {
    assert.ok(!frHtml.includes(jargon), `FR index.html must not contain jargon: ${jargon}`);
    assert.ok(!enHtml.includes(jargon), `EN index.html must not contain jargon: ${jargon}`);
  }
  assert.ok(frHtml.includes("Pour les prochaines sorties, vous pouvez connecter Garmin. Pour une sortie passée, choisissez son fichier FIT."));
  assert.ok(enHtml.includes("Connect Garmin to check future activities. For a past workout, choose its FIT file."));

  // Privacy summary disclosures
  assert.ok(frHtml.includes("OpenStreetMap") && frHtml.includes("Open-Elevation") && frHtml.includes("Garmin"));
  assert.ok(enHtml.includes("OpenStreetMap") && enHtml.includes("Open-Elevation") && enHtml.includes("Garmin"));

  // Sticky bar scroll margin >= 80px
  const match = css.match(/scroll-margin-top:\s*(\d+)px/);
  assert.ok(match && Number(match[1]) >= 80, "site.css must set scroll-margin-top >= 80px on #results/#res-file-title");
});
