const crypto = require("crypto");
const { neon } = require("@neondatabase/serverless");

let _schemaReady = false;

function getSql() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new Error("Missing DATABASE_URL / POSTGRES_URL environment variable.");
  return neon(url);
}

async function ensureSchema(sql) {
  if (_schemaReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS garmin_users (
      garmin_user_id TEXT PRIMARY KEY,
      access_token_enc TEXT,
      refresh_token_enc TEXT,
      scope TEXT,
      token_expires_at TIMESTAMPTZ,
      display_name TEXT,
      primary_sport TEXT,
      home_city TEXT,
      weekly_goal_km DOUBLE PRECISION,
      preferred_lang TEXT,
      sync_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      sync_epoch BIGINT NOT NULL DEFAULT 1,
      garmin_unlinked_at TIMESTAMPTZ,
      connected_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS display_name TEXT`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS primary_sport TEXT`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS home_city TEXT`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS weekly_goal_km DOUBLE PRECISION`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS preferred_lang TEXT`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS sync_enabled BOOLEAN NOT NULL DEFAULT TRUE`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS sync_epoch BIGINT NOT NULL DEFAULT 1`;
  await sql`ALTER TABLE garmin_users ADD COLUMN IF NOT EXISTS garmin_unlinked_at TIMESTAMPTZ`;
  await sql`
    CREATE TABLE IF NOT EXISTS garmin_activities (
      id TEXT PRIMARY KEY,
      garmin_user_id TEXT NOT NULL,
      name TEXT,
      sport TEXT,
      start_time_seconds BIGINT,
      duration_seconds INTEGER,
      distance_meters DOUBLE PRECISION,
      elevation_gain_meters DOUBLE PRECISION,
      avg_hr INTEGER,
      max_hr INTEGER,
      raw_json JSONB,
      track_json JSONB,
      received_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE garmin_activities ADD COLUMN IF NOT EXISTS track_json JSONB`;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_garmin_acts_uid_time
    ON garmin_activities (garmin_user_id, start_time_seconds DESC NULLS LAST)
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS garmin_health_daily (
      garmin_user_id TEXT NOT NULL,
      calendar_date TEXT NOT NULL,
      kind TEXT NOT NULL,
      steps INTEGER,
      rhr_bpm INTEGER,
      hrv_avg_ms DOUBLE PRECISION,
      sleep_seconds INTEGER,
      stress_avg INTEGER,
      bb_charged INTEGER,
      bb_drained INTEGER,
      raw_json JSONB,
      received_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (garmin_user_id, calendar_date, kind)
    )
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_garmin_health_uid_date
    ON garmin_health_daily (garmin_user_id, calendar_date DESC)
  `;
  _schemaReady = true;
}

function compactPayload(obj) {
  if (!obj || typeof obj !== "object") return {};
  const DROP_KEYS = new Set([
    "samples",
    "lapDTOs",
    "metricDescriptors",
    "timeOffsetHeartRateSamples",
    "timeOffsetStressLevelValues",
    "timeOffsetBodyBatteryValues",
    "timeOffsetEpochToSpo2",
    "sleepLevelsMap",
    "hrvValues",
    "movementLevels",
  ]);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (DROP_KEYS.has(k)) continue;
    if (Array.isArray(v) && v.length > 20) continue;
    out[k] = v;
  }
  return out;
}

function getKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("Missing SESSION_SECRET environment variable.");
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptToken(plaintext) {
  if (!plaintext) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

function decryptToken(payload) {
  if (!payload) return null;
  const [ivB64, tagB64, encB64] = String(payload).split(".");
  if (!ivB64 || !tagB64 || !encB64) return null;
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encB64, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function signSession(garminUserId, displayName = null) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: String(garminUserId),
      name: displayName ? String(displayName).trim().slice(0, 40) : null,
      exp: Date.now() + 7 * 24 * 3600 * 1000,
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", getKey()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function verifySessionPayload(req) {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies.rt_session;
  if (!raw || !raw.includes(".")) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return null;
  try {
    const expected = crypto.createHmac("sha256", getKey()).update(payload).digest("base64url");
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data || !data.uid || typeof data.exp !== "number" || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function verifySession(req) {
  const data = verifySessionPayload(req);
  return data ? String(data.uid) : null;
}

function webhookTokenFromReq(req) {
  const header = req.headers["x-retraceit-webhook-token"];
  if (header) return String(header);
  try {
    const url = new URL(req.url, `https://${req.headers.host || "retraceit.smartsolutionz.fr"}`);
    return url.searchParams.get("token") || "";
  } catch {
    return "";
  }
}

function verifyWebhook(req) {
  const expected = process.env.GARMIN_WEBHOOK_SECRET;
  if (!expected) return false;
  const got = webhookTokenFromReq(req);
  if (!got || got.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  } catch {
    return false;
  }
}

async function userExists(sql, garminUserId) {
  const rows = await sql`
    SELECT garmin_user_id FROM garmin_users WHERE garmin_user_id = ${garminUserId} LIMIT 1
  `;
  return rows.length > 0;
}

async function isUserSyncEnabled(sql, garminUserId) {
  const rows = await sql`
    SELECT 1
    FROM garmin_users
    WHERE garmin_user_id = ${garminUserId}
      AND sync_enabled = TRUE
    LIMIT 1
  `;
  return rows.length > 0;
}

async function getActiveSyncState(sql, garminUserId) {
  const rows = await sql`
    SELECT sync_epoch
    FROM garmin_users
    WHERE garmin_user_id = ${garminUserId}
      AND sync_enabled = TRUE
    LIMIT 1
  `;
  if (!rows || rows.length === 0) return null;
  const epoch = Number(rows[0].sync_epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 1) return null;
  return { enabled: true, epoch };
}

async function upsertGarminUser(sql, { garminUserId, accessTokenEnc, refreshTokenEnc, scope, expiresAt }) {
  await sql`
    INSERT INTO garmin_users (
      garmin_user_id, access_token_enc, refresh_token_enc, scope, token_expires_at,
      sync_enabled, sync_epoch, garmin_unlinked_at, updated_at
    )
    VALUES (
      ${garminUserId}, ${accessTokenEnc}, ${refreshTokenEnc}, ${scope}, ${expiresAt},
      TRUE, 1, NULL, NOW()
    )
    ON CONFLICT (garmin_user_id) DO UPDATE SET
      access_token_enc = EXCLUDED.access_token_enc,
      refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, garmin_users.refresh_token_enc),
      scope = EXCLUDED.scope,
      token_expires_at = EXCLUDED.token_expires_at,
      sync_enabled = TRUE,
      sync_epoch = garmin_users.sync_epoch + 1,
      garmin_unlinked_at = NULL,
      updated_at = NOW()
  `;
}

async function unlinkGarminTokens(sql, garminUserId) {
  await sql`
    UPDATE garmin_users
    SET access_token_enc = NULL,
        refresh_token_enc = NULL,
        scope = NULL,
        token_expires_at = NULL,
        sync_enabled = FALSE,
        sync_epoch = sync_epoch + 1,
        garmin_unlinked_at = NOW(),
        updated_at = NOW()
    WHERE garmin_user_id = ${garminUserId}
  `;
}

async function deleteUserData(sql, garminUserId) {
  // Single data-modifying CTE executes all three deletes atomically inside
  // one PostgreSQL transaction (compatible with Neon HTTP serverless driver,
  // which does not keep stateful client connections for BEGIN/COMMIT).
  // Idempotent and safe to replay if rows were already removed.
  await sql`
    WITH del_activities AS (
      DELETE FROM garmin_activities WHERE garmin_user_id = ${garminUserId}
    ),
    del_health AS (
      DELETE FROM garmin_health_daily WHERE garmin_user_id = ${garminUserId}
    )
    DELETE FROM garmin_users WHERE garmin_user_id = ${garminUserId}
  `;
}

module.exports = {
  getSql,
  ensureSchema,
  compactPayload,
  encryptToken,
  decryptToken,
  signSession,
  verifySession,
  verifySessionPayload,
  parseCookies,
  verifyWebhook,
  userExists,
  isUserSyncEnabled,
  getActiveSyncState,
  upsertGarminUser,
  unlinkGarminTokens,
  deleteUserData,
};
