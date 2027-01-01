import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(__dirname, "../api");
const DB_PATH = require.resolve(path.join(API_DIR, "_lib/db.js"));
const GARMIN_PATH = require.resolve(path.join(API_DIR, "_lib/garmin.js"));
const LOGOUT_PATH = require.resolve(path.join(API_DIR, "auth/garmin/logout.js"));
const UNLINK_PATH = require.resolve(path.join(API_DIR, "auth/garmin/unlink.js"));
const DELETE_PATH = require.resolve(path.join(API_DIR, "auth/garmin/delete.js"));
const ACTIVITIES_WEBHOOK_PATH = require.resolve(path.join(API_DIR, "webhooks/garmin/activities.js"));
const HEALTH_WEBHOOK_PATH = require.resolve(path.join(API_DIR, "webhooks/garmin/health.js"));
const AUDIT_PATH = require.resolve(path.join(API_DIR, "_lib/audit.js"));

function makeRes() {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[k.toLowerCase()];
    },
    end(chunk = "") {
      body += String(chunk);
    },
    getBody() {
      return body;
    },
    getJson() {
      return JSON.parse(body);
    },
  };
}

function loadWithMocks(targetPath, { dbMock, garminMock }) {
  delete require.cache[DB_PATH];
  delete require.cache[GARMIN_PATH];
  delete require.cache[targetPath];

  require.cache[DB_PATH] = { id: DB_PATH, filename: DB_PATH, loaded: true, exports: dbMock };
  require.cache[GARMIN_PATH] = { id: GARMIN_PATH, filename: GARMIN_PATH, loaded: true, exports: garminMock };
  return require(targetPath);
}

function createFakeStore({ hasToken = true, hasData = true } = {}) {
  const calls = [];
  const state = {
    hasUser: hasData,
    hasActivities: hasData,
    hasHealth: hasData,
    accessToken: hasToken ? "mock-garmin-token" : null,
    refreshToken: hasToken ? "mock-refresh-token" : null,
  };
  return { state, calls };
}

describe("RT01 — Separate session logout, Garmin unlink, and data deletion", () => {
  let store;
  let dbMock;
  let garminMock;

  beforeEach(() => {
    store = createFakeStore({ hasToken: true, hasData: true });
    dbMock = {
      getSql: () => {
        store.calls.push("getSql");
        return async () => [];
      },
      ensureSchema: async () => {
        store.calls.push("ensureSchema");
      },
      verifySession: (req) => (req.headers?.cookie?.includes("rt_session=valid") ? "user-123" : null),
      unlinkGarminTokens: async () => {
        store.calls.push("unlinkGarminTokens");
        store.state.accessToken = null;
        store.state.refreshToken = null;
      },
      deleteUserData: async () => {
        store.calls.push("deleteUserData");
        store.state.hasUser = false;
        store.state.hasActivities = false;
        store.state.hasHealth = false;
        store.state.accessToken = null;
        store.state.refreshToken = null;
      },
    };
    garminMock = {
      getAccessToken: async () => {
        store.calls.push("getAccessToken");
        return store.state.accessToken;
      },
      deleteGarminRegistration: async (token) => {
        store.calls.push(`deleteGarminRegistration:${token}`);
        return true;
      },
    };
  });

  it("logout (GET) clears session cookie only and preserves profile, activities, health, and Garmin token", async () => {
    const logout = loadWithMocks(LOGOUT_PATH, { dbMock, garminMock });
    const res = makeRes();
    await logout({ method: "GET", headers: { cookie: "rt_session=valid" } }, res);

    assert.equal(res.statusCode, 302);
    assert.equal(res.getHeader("location"), "/");
    assert.match(String(res.getHeader("set-cookie")), /rt_session=;.*Max-Age=0/);
    assert.deepEqual(store.calls, []);
    assert.equal(store.state.hasUser, true);
    assert.equal(store.state.hasActivities, true);
    assert.equal(store.state.hasHealth, true);
    assert.equal(store.state.accessToken, "mock-garmin-token");
  });

  it("logout (POST JSON) returns explicit non-destructive status", async () => {
    const logout = loadWithMocks(LOGOUT_PATH, { dbMock, garminMock });
    const res = makeRes();
    await logout({ method: "POST", headers: { cookie: "rt_session=valid", accept: "application/json" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.getJson(), {
      ok: true,
      action: "logout",
      session_cleared: true,
      garmin_revoked: false,
      data_deleted: false,
    });
    assert.deepEqual(store.calls, []);
  });

  it("GET on unlink and delete returns 405 and never mutates state", async () => {
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });

    const r1 = makeRes();
    await unlink({ method: "GET", headers: { cookie: "rt_session=valid" } }, r1);
    assert.equal(r1.statusCode, 405);
    assert.equal(r1.getHeader("allow"), "POST");
    assert.deepEqual(r1.getJson(), { error: "method_not_allowed" });

    const r2 = makeRes();
    await del({ method: "GET", headers: { cookie: "rt_session=valid" } }, r2);
    assert.equal(r2.statusCode, 405);
    assert.equal(r2.getHeader("allow"), "POST");
    assert.deepEqual(r2.getJson(), { error: "method_not_allowed" });

    assert.deepEqual(store.calls, []);
    assert.equal(store.state.hasUser, true);
    assert.equal(store.state.accessToken, "mock-garmin-token");
  });

  it("unauthenticated POST on unlink and delete returns 401 and never mutates state", async () => {
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });

    const r1 = makeRes();
    await unlink({ method: "POST", headers: {}, body: { confirm: true } }, r1);
    assert.equal(r1.statusCode, 401);
    assert.deepEqual(r1.getJson(), { error: "unauthorized" });

    const r2 = makeRes();
    await del({ method: "POST", headers: {}, body: { confirm: true } }, r2);
    assert.equal(r2.statusCode, 401);
    assert.deepEqual(r2.getJson(), { error: "unauthorized" });

    assert.deepEqual(store.calls, []);
  });

  it("missing or false confirmation on unlink and delete returns 400 and does nothing", async () => {
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });

    for (const badBody of [{}, { confirm: false }, { confirm: "true" }, undefined]) {
      const r1 = makeRes();
      await unlink({ method: "POST", headers: { cookie: "rt_session=valid" }, body: badBody }, r1);
      assert.equal(r1.statusCode, 400);
      assert.deepEqual(r1.getJson(), { error: "confirmation_required" });

      const r2 = makeRes();
      await del({ method: "POST", headers: { cookie: "rt_session=valid" }, body: badBody }, r2);
      assert.equal(r2.statusCode, 400);
      assert.deepEqual(r2.getJson(), { error: "confirmation_required" });
    }

    assert.deepEqual(store.calls, []);
    assert.equal(store.state.hasUser, true);
    assert.equal(store.state.accessToken, "mock-garmin-token");
  });

  it("unlink happy path revokes Garmin, clears tokens only, preserves hosted history, and keeps session cookie", async () => {
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const res = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res);

    assert.equal(res.statusCode, 200);
    const json = res.getJson();
    assert.equal(json.ok, true);
    assert.equal(json.partial, false);
    assert.equal(json.garmin_status, "revoked");
    assert.equal(json.garmin_revoked, true);
    assert.equal(json.tokens_cleared, true);
    assert.equal(json.data_deleted, false);
    assert.equal(json.session_cleared, false);
    assert.equal(res.getHeader("set-cookie"), undefined);
    assert.equal(store.state.accessToken, null);
    assert.equal(store.state.hasUser, true);
    assert.equal(store.state.hasActivities, true);
    assert.equal(store.state.hasHealth, true);

    // Idempotent replay when tokens are already cleared
    const res2 = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res2);
    assert.equal(res2.statusCode, 200);
    const json2 = res2.getJson();
    assert.equal(json2.ok, true);
    assert.equal(json2.garmin_status, "no_token");
    assert.equal(json2.garmin_revoked, false);
    assert.equal(json2.tokens_cleared, true);
    assert.equal(json2.data_deleted, false);
  });

  it("unlink partial failure: Garmin revoke fails while DB token clear succeeds", async () => {
    garminMock.deleteGarminRegistration = async () => false;
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const res = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res);

    assert.equal(res.statusCode, 207);
    const json = res.getJson();
    assert.equal(json.ok, false);
    assert.equal(json.partial, true);
    assert.equal(json.garmin_status, "failed");
    assert.equal(json.garmin_revoked, false);
    assert.equal(json.tokens_cleared, true);
    assert.equal(json.data_deleted, false);
    assert.equal(store.state.hasUser, true);
  });

  it("unlink partial failure: Garmin revoke succeeds while DB token clear fails", async () => {
    dbMock.unlinkGarminTokens = async () => {
      throw new Error("db down");
    };
    const unlink = loadWithMocks(UNLINK_PATH, { dbMock, garminMock });
    const res = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res);

    assert.equal(res.statusCode, 502);
    const json = res.getJson();
    assert.equal(json.ok, false);
    assert.equal(json.partial, true);
    assert.equal(json.garmin_status, "revoked");
    assert.equal(json.garmin_revoked, true);
    assert.equal(json.tokens_cleared, false);
    assert.equal(json.data_deleted, false);
  });

  it("delete happy path revokes Garmin, deletes hosted user data, clears cookie, and supports idempotent replay", async () => {
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });
    const res = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=valid" }, body: JSON.stringify({ confirm: true }) }, res);

    assert.equal(res.statusCode, 200);
    const json = res.getJson();
    assert.equal(json.ok, true);
    assert.equal(json.partial, false);
    assert.equal(json.garmin_status, "revoked");
    assert.equal(json.garmin_revoked, true);
    assert.equal(json.data_deleted, true);
    assert.equal(json.session_cleared, true);
    assert.match(String(res.getHeader("set-cookie")), /rt_session=;.*Max-Age=0/);
    assert.equal(store.state.hasUser, false);
    assert.equal(store.state.hasActivities, false);
    assert.equal(store.state.hasHealth, false);

    // Idempotent replay with no token and no remaining rows
    const res2 = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res2);
    assert.equal(res2.statusCode, 200);
    const json2 = res2.getJson();
    assert.equal(json2.ok, true);
    assert.equal(json2.garmin_status, "no_token");
    assert.equal(json2.garmin_revoked, false);
    assert.equal(json2.data_deleted, true);
    assert.equal(json2.session_cleared, true);
  });

  it("delete partial failure: Garmin revoke throws while DB deletion succeeds", async () => {
    garminMock.deleteGarminRegistration = async () => {
      throw new Error("network error");
    };
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });
    const res = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res);

    assert.equal(res.statusCode, 207);
    const json = res.getJson();
    assert.equal(json.ok, false);
    assert.equal(json.partial, true);
    assert.equal(json.garmin_status, "failed");
    assert.equal(json.garmin_revoked, false);
    assert.equal(json.data_deleted, true);
    assert.equal(json.session_cleared, true);
    assert.match(String(res.getHeader("set-cookie")), /rt_session=;.*Max-Age=0/);
  });

  it("delete partial failure: Garmin revoke succeeds while DB deletion fails (keeps session cookie for retry)", async () => {
    dbMock.deleteUserData = async () => {
      throw new Error("db error");
    };
    const del = loadWithMocks(DELETE_PATH, { dbMock, garminMock });
    const res = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=valid" }, body: { confirm: true } }, res);

    assert.equal(res.statusCode, 502);
    const json = res.getJson();
    assert.equal(json.ok, false);
    assert.equal(json.partial, true);
    assert.equal(json.garmin_status, "revoked");
    assert.equal(json.garmin_revoked, true);
    assert.equal(json.data_deleted, false);
    assert.equal(json.session_cleared, false);
    assert.equal(res.getHeader("set-cookie"), undefined);
  });

  it("db helpers: unlinkGarminTokens disables sync_enabled; upsertGarminUser re-enables it; isUserSyncEnabled checks flag; deleteUserData is a single atomic CTE", async () => {
    delete require.cache[DB_PATH];
    const realDb = require(DB_PATH);
    const queries = [];
    const fakeSql = async (strings) => {
      queries.push(strings.join("?").replace(/\s+/g, " ").trim());
      return [{ "?column?": 1 }];
    };

    await realDb.unlinkGarminTokens(fakeSql, "user-123");
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^UPDATE garmin_users SET access_token_enc = NULL/);
    assert.match(queries[0], /sync_enabled = FALSE/);
    assert.match(queries[0], /garmin_unlinked_at = NOW\(\)/);
    assert.doesNotMatch(queries[0], /DELETE/i);

    queries.length = 0;
    await realDb.upsertGarminUser(fakeSql, {
      garminUserId: "user-123",
      accessTokenEnc: "enc-a",
      refreshTokenEnc: "enc-r",
      scope: "Activity API",
      expiresAt: "2027-01-02T00:00:00.000Z",
    });
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^INSERT INTO garmin_users/);
    assert.match(queries[0], /sync_enabled = TRUE/);
    assert.match(queries[0], /garmin_unlinked_at = NULL/);

    queries.length = 0;
    const enabled = await realDb.isUserSyncEnabled(fakeSql, "user-123");
    assert.equal(enabled, true);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /sync_enabled = TRUE/);

    queries.length = 0;
    await realDb.deleteUserData(fakeSql, "user-123");
    assert.equal(queries.length, 1, "must execute all 3 deletes in ONE atomic SQL statement (CTE)");
    assert.match(queries[0], /WITH del_activities AS \( DELETE FROM garmin_activities/);
    assert.match(queries[0], /del_health AS \( DELETE FROM garmin_health_daily/);
    assert.match(queries[0], /DELETE FROM garmin_users WHERE garmin_user_id = \?/);
  });
});

function createMultiUserMemoryDb() {
  const users = new Map();
  const activities = new Map();
  const health = new Map();
  let failDeleteOnce = false;
  let failDeleteAlways = false;

  function seedUser(uid, { token = `tok-${uid}`, syncEnabled = true, syncEpoch = 1 } = {}) {
    users.set(uid, {
      garmin_user_id: uid,
      access_token_enc: token,
      refresh_token_enc: token ? `ref-${uid}` : null,
      scope: token ? "Activity API, Health API" : null,
      token_expires_at: token ? "2027-01-02T00:00:00.000Z" : null,
      sync_enabled: syncEnabled,
      sync_epoch: syncEpoch,
      garmin_unlinked_at: syncEnabled ? null : "2027-01-01T00:00:00.000Z",
    });
    activities.set(`act-${uid}-seed`, { id: `act-${uid}-seed`, garmin_user_id: uid, name: `Seed ${uid}` });
    health.set(`${uid}|2027-01-01|daily`, { garmin_user_id: uid, calendar_date: "2027-01-01", kind: "daily", steps: 5000 });
  }

  function snapshot() {
    return {
      users: structuredClone(users),
      activities: structuredClone(activities),
      health: structuredClone(health),
    };
  }

  function restore(snap) {
    users.clear();
    for (const [k, v] of snap.users) users.set(k, v);
    activities.clear();
    for (const [k, v] of snap.activities) activities.set(k, v);
    health.clear();
    for (const [k, v] of snap.health) health.set(k, v);
  }

  let activityWriteCount = 0;
  let healthWriteCount = 0;
  let onBeforeWrite = null;

  const sql = async (strings, ...values) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    if (q.startsWith("INSERT INTO garmin_activities")) {
      const [id, uid, name] = values;
      if (onBeforeWrite) await onBeforeWrite({ table: "garmin_activities", uid: String(uid), id: String(id) });
      const hasEpochGuard = /WHERE EXISTS\s*\(\s*SELECT 1 FROM garmin_users/i.test(q) && /sync_enabled\s*=\s*TRUE/i.test(q) && /sync_epoch\s*=\s*\?/i.test(q);
      if (hasEpochGuard) {
        const expectedEpoch = Number(values[values.length - 1]);
        const u = users.get(String(uid));
        if (!u || u.sync_enabled !== true || Number(u.sync_epoch) !== expectedEpoch) {
          return [];
        }
      }
      activities.set(String(id), { id: String(id), garmin_user_id: String(uid), name });
      activityWriteCount++;
      return [{ id: String(id) }];
    }
    if (q.startsWith("INSERT INTO garmin_health_daily")) {
      const [uid, date, kind, steps] = values;
      if (onBeforeWrite) await onBeforeWrite({ table: "garmin_health_daily", uid: String(uid), date: String(date), kind: String(kind) });
      const hasEpochGuard = /WHERE EXISTS\s*\(\s*SELECT 1 FROM garmin_users/i.test(q) && /sync_enabled\s*=\s*TRUE/i.test(q) && /sync_epoch\s*=\s*\?/i.test(q);
      if (hasEpochGuard) {
        const expectedEpoch = Number(values[values.length - 1]);
        const u = users.get(String(uid));
        if (!u || u.sync_enabled !== true || Number(u.sync_epoch) !== expectedEpoch) {
          return [];
        }
      }
      health.set(`${uid}|${date}|${kind}`, { garmin_user_id: String(uid), calendar_date: String(date), kind: String(kind), steps });
      healthWriteCount++;
      return [{ garmin_user_id: String(uid) }];
    }
    return [];
  };

  const dbMock = {
    getSql: () => sql,
    ensureSchema: async () => {},
    verifySession: (req) => {
      const m = String(req.headers?.cookie || "").match(/rt_session=([^;]+)/);
      return m ? m[1] : null;
    },
    verifyWebhook: (req) => req.headers?.["x-retraceit-webhook-token"] === "wh-secret",
    compactPayload: (x) => x,
    userExists: async (_sql, uid) => users.has(String(uid)),
    isUserSyncEnabled: async (_sql, uid) => {
      const u = users.get(String(uid));
      return Boolean(u && u.sync_enabled === true);
    },
    getActiveSyncState: async (_sql, uid) => {
      const u = users.get(String(uid));
      if (!u || u.sync_enabled !== true) return null;
      return { enabled: true, epoch: Number(u.sync_epoch) };
    },
    upsertGarminUser: async (_sql, { garminUserId, accessTokenEnc, refreshTokenEnc, scope, expiresAt }) => {
      const existing = users.get(String(garminUserId));
      users.set(String(garminUserId), {
        ...(existing || {}),
        garmin_user_id: String(garminUserId),
        access_token_enc: accessTokenEnc,
        refresh_token_enc: refreshTokenEnc ?? existing?.refresh_token_enc ?? null,
        scope,
        token_expires_at: expiresAt,
        sync_enabled: true,
        sync_epoch: existing ? Number(existing.sync_epoch) + 1 : 1,
        garmin_unlinked_at: null,
      });
    },
    unlinkGarminTokens: async (_sql, uid) => {
      const u = users.get(String(uid));
      if (!u) return;
      u.access_token_enc = null;
      u.refresh_token_enc = null;
      u.scope = null;
      u.token_expires_at = null;
      u.sync_enabled = false;
      u.sync_epoch = Number(u.sync_epoch) + 1;
      u.garmin_unlinked_at = new Date().toISOString();
    },
    deleteUserData: async (_sql, uid) => {
      // Simulate PostgreSQL atomic CTE: either all three deletes commit, or none do.
      const snap = snapshot();
      try {
        for (const [k, v] of activities) {
          if (v.garmin_user_id === String(uid)) activities.delete(k);
        }
        if (failDeleteAlways || failDeleteOnce) {
          failDeleteOnce = false;
          throw new Error("simulated_mid_delete_failure");
        }
        for (const [k, v] of health) {
          if (v.garmin_user_id === String(uid)) health.delete(k);
        }
        users.delete(String(uid));
      } catch (err) {
        restore(snap);
        throw err;
      }
    },
  };

  return {
    users,
    activities,
    health,
    dbMock,
    seedUser,
    setFailDeleteOnce: (v) => { failDeleteOnce = v; },
    setFailDeleteAlways: (v) => { failDeleteAlways = v; },
    setOnBeforeWrite: (fn) => { onBeforeWrite = fn; },
    getActivityWriteCount: () => activityWriteCount,
    getHealthWriteCount: () => healthWriteCount,
    resetWriteCounts: () => { activityWriteCount = 0; healthWriteCount = 0; },
    countActivitiesFor: (uid) => [...activities.values()].filter((a) => a.garmin_user_id === uid).length,
    countHealthFor: (uid) => [...health.values()].filter((h) => h.garmin_user_id === uid).length,
  };
}

function loadWebhook(targetPath, { dbMock, garminMock }) {
  delete require.cache[DB_PATH];
  delete require.cache[GARMIN_PATH];
  delete require.cache[AUDIT_PATH];
  delete require.cache[targetPath];

  require.cache[DB_PATH] = { id: DB_PATH, filename: DB_PATH, loaded: true, exports: dbMock };
  require.cache[GARMIN_PATH] = { id: GARMIN_PATH, filename: GARMIN_PATH, loaded: true, exports: garminMock };
  require.cache[AUDIT_PATH] = {
    id: AUDIT_PATH,
    filename: AUDIT_PATH,
    loaded: true,
    exports: {
      recordsFromSamples: () => [],
      recordsFromFit: async () => ({ records: [], sport: "running" }),
      buildTrackJson: () => null,
    },
  };
  return require(targetPath);
}

describe("RT01 — Multi-user end-to-end sync_enabled, webhooks, deregistrations, and atomic deletes", () => {
  const whHeaders = { "x-retraceit-webhook-token": "wh-secret" };

  it("unlink confirmed → late activity webhook (skipped) → late health webhook (skipped) → deregistrations deletes userA only", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => null,
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });
    const healthWebhook = loadWebhook(HEALTH_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    // 1. userA unlinks locally
    const rUnlink = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, rUnlink);
    assert.equal(rUnlink.statusCode, 200);
    assert.equal(rUnlink.getJson().sync_enabled, false);
    assert.equal(rUnlink.getJson().data_deleted, false);
    assert.equal(mem.users.get("userA").sync_enabled, false);
    assert.ok(mem.users.get("userA").garmin_unlinked_at);
    assert.equal(mem.countActivitiesFor("userA"), 1);
    assert.equal(mem.countHealthFor("userA"), 1);

    // 2. Late activity webhook for userA (must be skipped) + normal activity for userB (must succeed)
    const rAct = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        activities: [
          { userId: "userA", activityId: "late-a-1", activityName: "Late A" },
          { userId: "userB", activityId: "ok-b-1", activityName: "OK B" },
        ],
        activityDetails: [
          { userId: "userA", activityId: "late-a-detail", samples: [] },
        ],
        activityFiles: [
          { userId: "userA", activityId: "late-a-file", callbackURL: "https://apis.garmin.com/wellness-api/rest/activityFile" },
        ],
      },
    }, rAct);
    assert.equal(rAct.statusCode, 200);
    assert.equal(rAct.getJson().received, 1);
    assert.equal(mem.countActivitiesFor("userA"), 1, "no late activity written for userA");
    assert.equal(mem.countActivitiesFor("userB"), 2, "userB activity accepted");

    // 3. Late health webhook for userA (must be skipped) + normal health for userB (must succeed)
    const rHealth = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        dailies: [
          { userId: "userA", calendarDate: "2027-01-02", steps: 9999 },
          { userId: "userB", calendarDate: "2027-01-02", steps: 8888 },
        ],
        sleeps: [{ userId: "userA", calendarDate: "2027-01-02", durationInSeconds: 28000 }],
        hrv: [{ userId: "userA", calendarDate: "2027-01-02", lastNightAvg: 60 }],
        stressDetails: [{ userId: "userA", calendarDate: "2027-01-02", averageStressLevel: 22 }],
      },
    }, rHealth);
    assert.equal(rHealth.statusCode, 200);
    assert.equal(rHealth.getJson().received, 1);
    assert.equal(mem.countHealthFor("userA"), 1, "no late health written for userA");
    assert.equal(mem.countHealthFor("userB"), 2, "userB health accepted");

    // 4. External deregistrations webhook arrives for userA
    const rDereg = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { deregistrations: [{ userId: "userA" }] },
    }, rDereg);
    assert.equal(rDereg.statusCode, 200);
    assert.equal(mem.users.has("userA"), false);
    assert.equal(mem.countActivitiesFor("userA"), 0);
    assert.equal(mem.countHealthFor("userA"), 0);

    // userB completely untouched
    assert.equal(mem.users.has("userB"), true);
    assert.equal(mem.users.get("userB").sync_enabled, true);
    assert.equal(mem.countActivitiesFor("userB"), 2);
    assert.equal(mem.countHealthFor("userB"), 2);
  });

  it("reverse order: deregistrations first → repeated deregistrations (idempotent) → late webhooks rejected", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const garminMock = {
      getAccessToken: async () => null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => null,
    };

    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });
    const healthWebhook = loadWebhook(HEALTH_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    // 1. First deregistration on health webhook
    const rDereg1 = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: { deregistrations: [{ userId: "userA" }] },
    }, rDereg1);
    assert.equal(rDereg1.statusCode, 200);
    assert.equal(mem.users.has("userA"), false);
    assert.equal(mem.countActivitiesFor("userA"), 0);
    assert.equal(mem.countHealthFor("userA"), 0);

    // 2. Repeated deregistration on activities webhook (idempotent)
    const rDereg2 = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { deregistrations: [{ userId: "userA" }] },
    }, rDereg2);
    assert.equal(rDereg2.statusCode, 200);
    assert.equal(mem.users.has("userA"), false);

    // 3. Late activity + health webhooks after deregistration
    const rAct = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { activities: [{ userId: "userA", activityId: "ghost-1", activityName: "Ghost" }] },
    }, rAct);
    assert.equal(rAct.statusCode, 200);
    assert.equal(rAct.getJson().received, 0);
    assert.equal(mem.countActivitiesFor("userA"), 0);

    const rHealth = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: { dailies: [{ userId: "userA", calendarDate: "2027-01-03", steps: 1234 }] },
    }, rHealth);
    assert.equal(rHealth.statusCode, 200);
    assert.equal(rHealth.getJson().received, 0);
    assert.equal(mem.countHealthFor("userA"), 0);

    // userB completely intact
    assert.equal(mem.users.has("userB"), true);
    assert.equal(mem.countActivitiesFor("userB"), 1);
    assert.equal(mem.countHealthFor("userB"), 1);
  });

  it("re-login / reconnect after unlink re-enables sync_enabled and resumes webhook ingestion", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => null,
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });
    const healthWebhook = loadWebhook(HEALTH_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
    assert.equal(mem.users.get("userA").sync_enabled, false);

    // Late webhook while unlinked is ignored
    const rBlocked = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { activities: [{ userId: "userA", activityId: "blocked-1", activityName: "Blocked" }] },
    }, rBlocked);
    assert.equal(rBlocked.getJson().received, 0);

    // Reconnect via upsertGarminUser
    await mem.dbMock.upsertGarminUser(mem.dbMock.getSql(), {
      garminUserId: "userA",
      accessTokenEnc: "new-tok-a",
      refreshTokenEnc: "new-ref-a",
      scope: "Activity API, Health API",
      expiresAt: "2027-01-03T00:00:00.000Z",
    });
    assert.equal(mem.users.get("userA").sync_enabled, true);
    assert.equal(mem.users.get("userA").garmin_unlinked_at, null);

    // New webhooks are accepted again
    const rResumed = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { activities: [{ userId: "userA", activityId: "resumed-1", activityName: "Resumed" }] },
    }, rResumed);
    assert.equal(rResumed.getJson().received, 1);
    assert.equal(mem.countActivitiesFor("userA"), 2);

    const rHealthResumed = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: { dailies: [{ userId: "userA", calendarDate: "2027-01-04", steps: 7777 }] },
    }, rHealthResumed);
    assert.equal(rHealthResumed.getJson().received, 1);
    assert.equal(mem.countHealthFor("userA"), 2);

    // userB intact
    assert.equal(mem.countActivitiesFor("userB"), 1);
  });

  it("local unlink when remote Garmin revoke fails STILL disables sync_enabled and blocks late ingestion", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => false, // Remote Garmin fails!
      downloadActivityFile: async () => null,
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });
    const healthWebhook = loadWebhook(HEALTH_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    const rUnlink = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, rUnlink);
    assert.equal(rUnlink.statusCode, 207);
    assert.equal(rUnlink.getJson().partial, true);
    assert.equal(rUnlink.getJson().garmin_status, "failed");
    assert.equal(rUnlink.getJson().tokens_cleared, true);
    assert.equal(rUnlink.getJson().sync_enabled, false);
    assert.equal(mem.users.get("userA").sync_enabled, false);

    // Late activity + health must still be rejected
    const rAct = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { activities: [{ userId: "userA", activityId: "after-fail-1", activityName: "After Fail" }] },
    }, rAct);
    assert.equal(rAct.getJson().received, 0);
    assert.equal(mem.countActivitiesFor("userA"), 1);

    const rHealth = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: { dailies: [{ userId: "userA", calendarDate: "2027-01-05", steps: 4200 }] },
    }, rHealth);
    assert.equal(rHealth.getJson().received, 0);
    assert.equal(mem.countHealthFor("userA"), 1);

    // userB intact
    assert.equal(mem.users.get("userB").sync_enabled, true);
    assert.equal(mem.countActivitiesFor("userB"), 1);
    assert.equal(mem.countHealthFor("userB"), 1);
  });

  it("simulated failure between deletes rolls back atomically (no partial silent deletion) and replays cleanly", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");
    mem.setFailDeleteOnce(true);

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => null,
    };

    const del = loadWithMocks(DELETE_PATH, { dbMock: mem.dbMock, garminMock });

    // First attempt fails mid-delete: must roll back all three tables and keep session cookie
    const rFail = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, rFail);
    assert.equal(rFail.statusCode, 502);
    assert.equal(rFail.getJson().data_deleted, false);
    assert.equal(rFail.getJson().session_cleared, false);
    assert.equal(rFail.getHeader("set-cookie"), undefined);
    assert.equal(mem.users.has("userA"), true, "userA row preserved on atomic rollback");
    assert.equal(mem.countActivitiesFor("userA"), 1, "userA activities preserved on atomic rollback");
    assert.equal(mem.countHealthFor("userA"), 1, "userA health preserved on atomic rollback");

    // Replay succeeds cleanly and leaves userB intact
    const rRetry = makeRes();
    await del({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, rRetry);
    assert.equal(rRetry.statusCode, 200);
    assert.equal(rRetry.getJson().data_deleted, true);
    assert.equal(rRetry.getJson().session_cleared, true);
    assert.match(String(rRetry.getHeader("set-cookie")), /rt_session=;.*Max-Age=0/);
    assert.equal(mem.users.has("userA"), false);
    assert.equal(mem.countActivitiesFor("userA"), 0);
    assert.equal(mem.countHealthFor("userA"), 0);

    // userB completely intact
    assert.equal(mem.users.has("userB"), true);
    assert.equal(mem.countActivitiesFor("userB"), 1);
    assert.equal(mem.countHealthFor("userB"), 1);
  });
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("RT01 Priority Pass — Concurrency / sync_epoch / deregistrations after reconnect", () => {
  const whHeaders = { "x-retraceit-webhook-token": "wh-secret" };

  it("suspended activityFiles download → unlink executes → download resumes → persistence BLOCKED (writes=0, received=0), userB untouched", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const downloadStarted = deferred();
    const releaseDownload = deferred();

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => {
        downloadStarted.resolve();
        await releaseDownload.promise;
        return Buffer.from("fake-fit");
      },
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    const rWh = makeRes();
    const whPromise = actWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        activityFiles: [
          {
            userId: "userA",
            activityId: "inflight-file-a",
            callbackURL: "https://apis.garmin.com/wellness-api/rest/activityFile/inflight-file-a",
          },
        ],
      },
    }, rWh);

    await downloadStarted.promise;

    const rUnlink = makeRes();
    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, rUnlink);
    assert.equal(rUnlink.statusCode, 200);
    assert.equal(mem.users.get("userA").sync_enabled, false);
    assert.equal(mem.users.get("userA").sync_epoch, 2);

    releaseDownload.resolve();
    await whPromise;

    assert.equal(rWh.statusCode, 200);
    assert.equal(mem.getActivityWriteCount(), 0, "in-flight activityFiles write MUST be blocked after unlink");
    assert.equal(rWh.getJson().received, 0, "received counter must match real writes (0)");
    assert.equal(mem.countActivitiesFor("userA"), 1, "only seed activity remains for userA");
    assert.equal(mem.countActivitiesFor("userB"), 1, "userB untouched");
    assert.equal(mem.users.get("userB").sync_enabled, true);
  });

  it("suspended activityFiles download → unlink → reconnect (new OAuth link) → old download resumes → STILL blocked by sync_epoch", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const downloadStarted = deferred();
    const releaseDownload = deferred();

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => {
        downloadStarted.resolve();
        await releaseDownload.promise;
        return Buffer.from("stale-fit");
      },
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    const rWh = makeRes();
    const whPromise = actWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        activityFiles: [
          {
            userId: "userA",
            activityId: "stale-link-file-a",
            callbackURL: "https://apis.garmin.com/wellness-api/rest/activityFile/stale-link-file-a",
          },
        ],
      },
    }, rWh);

    await downloadStarted.promise;

    // Unlink (epoch 1 -> 2)
    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
    assert.equal(mem.users.get("userA").sync_epoch, 2);

    // Reconnect (epoch 2 -> 3)
    await mem.dbMock.upsertGarminUser(mem.dbMock.getSql(), {
      garminUserId: "userA",
      accessTokenEnc: "new-tok-a",
      refreshTokenEnc: "new-ref-a",
      scope: "Activity API, Health API",
      expiresAt: "2027-01-03T00:00:00.000Z",
    });
    assert.equal(mem.users.get("userA").sync_enabled, true);
    assert.equal(mem.users.get("userA").sync_epoch, 3);

    // Old in-flight download from epoch 1 resumes
    releaseDownload.resolve();
    await whPromise;

    assert.equal(rWh.statusCode, 200);
    assert.equal(mem.getActivityWriteCount(), 0, "stale epoch-1 task MUST NOT write after reconnect to epoch-3");
    assert.equal(rWh.getJson().received, 0);
    assert.equal(mem.countActivitiesFor("userA"), 1);

    // A fresh webhook on the new epoch (3) MUST succeed
    const rFresh = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        activities: [{ userId: "userA", activityId: "fresh-epoch3-a", activityName: "Fresh E3" }],
      },
    }, rFresh);
    assert.equal(rFresh.getJson().received, 1);
    assert.equal(mem.getActivityWriteCount(), 1);
    assert.equal(mem.countActivitiesFor("userA"), 2);
    assert.equal(mem.countActivitiesFor("userB"), 1);
  });

  it("concurrency guard covers activities and activityDetails families across unlink and reconnect", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const unlink = loadWithMocks(UNLINK_PATH, {
      dbMock: mem.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
        downloadActivityFile: async () => null,
      },
    });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, {
      dbMock: mem.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
        downloadActivityFile: async () => null,
      },
    });

    // Race right before INSERT on both activities and activityDetails
    let unlinkedOnce = false;
    mem.setOnBeforeWrite(async ({ uid, id }) => {
      if (uid === "userA" && !unlinkedOnce) {
        unlinkedOnce = true;
        await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
      } else if (uid === "userA" && id === "race-detail-a") {
        // Also reconnect before second write attempt completes
        await mem.dbMock.upsertGarminUser(mem.dbMock.getSql(), {
          garminUserId: "userA",
          accessTokenEnc: "reconnected-tok-a",
          refreshTokenEnc: "reconnected-ref-a",
          scope: "Activity API, Health API",
          expiresAt: "2027-01-04T00:00:00.000Z",
        });
      }
    });

    const rWh = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        activities: [
          { userId: "userA", activityId: "race-act-a", activityName: "Race Act A" },
          { userId: "userB", activityId: "ok-act-b", activityName: "OK Act B" },
        ],
        activityDetails: [
          { userId: "userA", activityId: "race-detail-a", samples: [] },
        ],
      },
    }, rWh);

    assert.equal(rWh.statusCode, 200);
    assert.equal(mem.getActivityWriteCount(), 1, "only userB write should succeed");
    assert.equal(rWh.getJson().received, 1, "received must equal real writes (1)");
    assert.equal(mem.countActivitiesFor("userA"), 1, "no race write for userA");
    assert.equal(mem.countActivitiesFor("userB"), 2, "userB write succeeded");
  });

  it("concurrency guard covers all health families (dailies, sleeps, hrv, stressDetails) across unlink and reconnect", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const unlink = loadWithMocks(UNLINK_PATH, {
      dbMock: mem.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
      },
    });
    const healthWebhook = loadWebhook(HEALTH_WEBHOOK_PATH, {
      dbMock: mem.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
      },
    });

    let raced = false;
    mem.setOnBeforeWrite(async ({ uid, kind }) => {
      if (uid === "userA" && kind === "daily" && !raced) {
        raced = true;
        // Unlink (epoch 1 -> 2) then reconnect (epoch 2 -> 3) right before INSERT
        await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
        await mem.dbMock.upsertGarminUser(mem.dbMock.getSql(), {
          garminUserId: "userA",
          accessTokenEnc: "reconnected-tok-a",
          refreshTokenEnc: "reconnected-ref-a",
          scope: "Health API",
          expiresAt: "2027-01-04T00:00:00.000Z",
        });
      }
    });

    const rWh = makeRes();
    await healthWebhook({
      method: "POST",
      headers: whHeaders,
      body: {
        dailies: [
          { userId: "userA", calendarDate: "2027-01-06", steps: 1111 },
          { userId: "userB", calendarDate: "2027-01-06", steps: 2222 },
        ],
        sleeps: [{ userId: "userA", calendarDate: "2027-01-06", durationInSeconds: 25000 }],
        hrv: [{ userId: "userA", calendarDate: "2027-01-06", lastNightAvg: 55 }],
        stressDetails: [{ userId: "userA", calendarDate: "2027-01-06", averageStressLevel: 30 }],
      },
    }, rWh);

    assert.equal(rWh.statusCode, 200);
    // For userA: daily raced on epoch 1 -> blocked (epoch is now 3).
    // Note: sleeps/hrv/stressDetails are processed AFTER reconnect, so they fetch epoch 3.
    assert.equal(mem.health.has("userA|2027-01-06|daily"), false, "raced daily from epoch 1 MUST be blocked");
    assert.equal(mem.health.has("userB|2027-01-06|daily"), true, "userB daily MUST succeed");

    // Now test unlink right before write for ALL 4 health families individually (no reconnect)
    const mem2 = createMultiUserMemoryDb();
    mem2.seedUser("userA");
    mem2.seedUser("userB");
    const unlink2 = loadWithMocks(UNLINK_PATH, {
      dbMock: mem2.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem2.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
      },
    });
    const healthWebhook2 = loadWebhook(HEALTH_WEBHOOK_PATH, {
      dbMock: mem2.dbMock,
      garminMock: {
        getAccessToken: async (_sql, uid) => mem2.users.get(uid)?.access_token_enc || null,
        deleteGarminRegistration: async () => true,
      },
    });

    for (const [key, item] of [
      ["dailies", { userId: "userA", calendarDate: "2027-01-07", steps: 1000 }],
      ["sleeps", { userId: "userA", calendarDate: "2027-01-07", durationInSeconds: 20000 }],
      ["hrv", { userId: "userA", calendarDate: "2027-01-07", lastNightAvg: 50 }],
      ["stressDetails", { userId: "userA", calendarDate: "2027-01-07", averageStressLevel: 25 }],
    ]) {
      mem2.users.get("userA").sync_enabled = true;
      mem2.resetWriteCounts();
      mem2.setOnBeforeWrite(async ({ uid }) => {
        if (uid === "userA") {
          await unlink2({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
        }
      });
      const r = makeRes();
      await healthWebhook2({ method: "POST", headers: whHeaders, body: { [key]: [item] } }, r);
      assert.equal(mem2.getHealthWriteCount(), 0, `${key}: in-flight write MUST be blocked after unlink`);
      assert.equal(r.getJson().received, 0, `${key}: received must equal real writes (0)`);
      assert.equal(mem2.countHealthFor("userA"), 1, `${key}: userA still has only seed row`);
      assert.equal(mem2.countHealthFor("userB"), 1, `${key}: userB untouched`);
    }
  });

  it("deregistrations arriving after reconnect (same garmin_user_id) MUST still delete userA because Garmin payload has no link-epoch ID", async () => {
    const mem = createMultiUserMemoryDb();
    mem.seedUser("userA");
    mem.seedUser("userB");

    const garminMock = {
      getAccessToken: async (_sql, uid) => mem.users.get(uid)?.access_token_enc || null,
      deleteGarminRegistration: async () => true,
      downloadActivityFile: async () => null,
    };

    const unlink = loadWithMocks(UNLINK_PATH, { dbMock: mem.dbMock, garminMock });
    const actWebhook = loadWebhook(ACTIVITIES_WEBHOOK_PATH, { dbMock: mem.dbMock, garminMock });

    // Unlink (epoch 1 -> 2) then reconnect (epoch 2 -> 3)
    await unlink({ method: "POST", headers: { cookie: "rt_session=userA" }, body: { confirm: true } }, makeRes());
    await mem.dbMock.upsertGarminUser(mem.dbMock.getSql(), {
      garminUserId: "userA",
      accessTokenEnc: "reconnected-tok-a",
      refreshTokenEnc: "reconnected-ref-a",
      scope: "Activity API, Health API",
      expiresAt: "2027-01-05T00:00:00.000Z",
    });
    assert.equal(mem.users.get("userA").sync_enabled, true);
    assert.equal(mem.users.get("userA").sync_epoch, 3);

    // Garmin Push deregistrations payloads contain only `{ userId }` (no link-epoch identifier).
    // We MUST NOT invent an identifier or swallow a valid deletion obligation.
    const rDereg = makeRes();
    await actWebhook({
      method: "POST",
      headers: whHeaders,
      body: { deregistrations: [{ userId: "userA" }] },
    }, rDereg);

    assert.equal(rDereg.statusCode, 200);
    assert.equal(mem.users.has("userA"), false, "deregistration must still honor deletion obligation");
    assert.equal(mem.countActivitiesFor("userA"), 0);
    assert.equal(mem.countHealthFor("userA"), 0);
    assert.equal(mem.users.has("userB"), true, "userB untouched");
    assert.equal(mem.countActivitiesFor("userB"), 1);
    assert.equal(mem.countHealthFor("userB"), 1);
  });

  it("db.js real SQL: ensureSchema creates sync_epoch; unlink/upsert bump sync_epoch; getActiveSyncState returns epoch", async () => {
    delete require.cache[DB_PATH];
    const realDb = require(DB_PATH);
    const queries = [];
    const fakeSql = async (strings) => {
      queries.push(strings.join("?").replace(/\s+/g, " ").trim());
      return [{ sync_epoch: "7" }];
    };

    await realDb.ensureSchema(fakeSql);
    assert.ok(
      queries.some((q) => /CREATE TABLE IF NOT EXISTS garmin_users/i.test(q) && /sync_epoch BIGINT NOT NULL DEFAULT 1/i.test(q)),
      "garmin_users DDL must define sync_epoch BIGINT NOT NULL DEFAULT 1"
    );
    assert.ok(
      queries.some((q) => /ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS sync_epoch BIGINT NOT NULL DEFAULT 1/i.test(q)),
      "idempotent ALTER TABLE migration for sync_epoch must exist"
    );

    queries.length = 0;
    await realDb.unlinkGarminTokens(fakeSql, "user-123");
    assert.match(queries[0], /sync_epoch = sync_epoch \+ 1/);

    queries.length = 0;
    await realDb.upsertGarminUser(fakeSql, {
      garminUserId: "user-123",
      accessTokenEnc: "enc-a",
      refreshTokenEnc: "enc-r",
      scope: "Activity API",
      expiresAt: "2027-01-02T00:00:00.000Z",
    });
    assert.match(queries[0], /sync_epoch = garmin_users\.sync_epoch \+ 1/);

    queries.length = 0;
    const state = await realDb.getActiveSyncState(fakeSql, "user-123");
    assert.deepEqual(state, { enabled: true, epoch: 7 });
    assert.match(queries[0], /SELECT sync_epoch FROM garmin_users/);
    assert.match(queries[0], /sync_enabled = TRUE/);
  });
});
