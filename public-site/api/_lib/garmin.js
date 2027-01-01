const { decryptToken, encryptToken } = require("./db");

const GARMIN_TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token";
const GARMIN_DELETE_REGISTRATION_URL = "https://apis.garmin.com/wellness-api/rest/user/registration";
const ACTIVITY_FILE_PATH = "/wellness-api/rest/activityFile";

async function refreshTokens(refreshToken) {
  const clientId = process.env.GARMIN_CLIENT_ID;
  const clientSecret = process.env.GARMIN_CLIENT_SECRET;
  if (!clientId || !clientSecret || !refreshToken) return null;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  });
  const res = await fetch(GARMIN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) return null;
  return res.json();
}

async function getAccessToken(sql, garminUserId) {
  const rows = await sql`
    SELECT access_token_enc, refresh_token_enc, token_expires_at
    FROM garmin_users
    WHERE garmin_user_id = ${garminUserId}
    LIMIT 1
  `;
  if (!rows.length) return null;
  const row = rows[0];
  const access = decryptToken(row.access_token_enc);
  const refresh = decryptToken(row.refresh_token_enc);
  const expiresAt = row.token_expires_at ? new Date(row.token_expires_at).getTime() : 0;
  if (access && expiresAt - Date.now() > 10 * 60 * 1000) return access;
  if (!refresh) return access;
  const refreshed = await refreshTokens(refresh);
  if (!refreshed || !refreshed.access_token) return access;
  const expiresIn = Number(refreshed.expires_in || 86400);
  const expiresIso = new Date(Date.now() + expiresIn * 1000).toISOString();
  await sql`
    UPDATE garmin_users
    SET access_token_enc = ${encryptToken(refreshed.access_token)},
        refresh_token_enc = ${encryptToken(refreshed.refresh_token || refresh)},
        token_expires_at = ${expiresIso},
        updated_at = NOW()
    WHERE garmin_user_id = ${garminUserId}
  `;
  return refreshed.access_token;
}

function isOfficialActivityFileUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "apis.garmin.com" && url.pathname === ACTIVITY_FILE_PATH;
  } catch {
    return false;
  }
}

async function downloadActivityFile(callbackUrl, accessToken) {
  if (!isOfficialActivityFileUrl(callbackUrl) || !accessToken) return null;
  const res = await fetch(callbackUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length ? buf : null;
}

async function deleteGarminRegistration(accessToken) {
  if (!accessToken) return false;
  const res = await fetch(GARMIN_DELETE_REGISTRATION_URL, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.ok || res.status === 204;
}

module.exports = {
  getAccessToken,
  downloadActivityFile,
  deleteGarminRegistration,
  isOfficialActivityFileUrl,
};
