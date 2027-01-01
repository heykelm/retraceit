const { getSql, ensureSchema, verifySession, unlinkGarminTokens } = require("../../_lib/db");
const { getAccessToken, deleteGarminRegistration } = require("../../_lib/garmin");

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  if (req.body == null || req.body === "") return {};
  if (typeof req.body === "string") return JSON.parse(req.body);
  if (typeof req.body === "object") return req.body;
  return {};
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }

  let uid = null;
  try {
    uid = verifySession(req);
  } catch {
    uid = null;
  }
  if (!uid) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  let body;
  try {
    body = parseBody(req);
  } catch {
    sendJson(res, 400, { error: "invalid_payload" });
    return;
  }

  if (body.confirm !== true) {
    sendJson(res, 400, { error: "confirmation_required" });
    return;
  }

  let sql;
  try {
    sql = getSql();
    await ensureSchema(sql);
  } catch {
    sendJson(res, 500, {
      ok: false,
      action: "unlink",
      partial: false,
      garmin_status: "skipped",
      garmin_revoked: false,
      tokens_cleared: false,
      data_deleted: false,
      session_cleared: false,
      error: "db_unavailable",
    });
    return;
  }

  let garminStatus = "no_token";
  let garminRevoked = false;
  let garminError = null;
  try {
    const token = await getAccessToken(sql, uid);
    if (token) {
      const revoked = await deleteGarminRegistration(token);
      if (revoked) {
        garminStatus = "revoked";
        garminRevoked = true;
      } else {
        garminStatus = "failed";
        garminError = "garmin_revoke_failed";
      }
    }
  } catch {
    garminStatus = "failed";
    garminError = "garmin_revoke_error";
  }

  let tokensCleared = false;
  let dbError = null;
  try {
    await unlinkGarminTokens(sql, uid);
    tokensCleared = true;
  } catch {
    dbError = "db_unlink_failed";
  }

  const garminNote =
    "Data inside your Garmin Connect account is not modified or deleted. Future webhook ingestion is stopped immediately and your RetraceIt history remains stored unless Garmin sends an external deregistration notification or you request deletion.";

  if (tokensCleared && garminStatus !== "failed") {
    sendJson(res, 200, {
      ok: true,
      action: "unlink",
      partial: false,
      garmin_status: garminStatus,
      garmin_revoked: garminRevoked,
      tokens_cleared: true,
      sync_enabled: false,
      data_deleted: false,
      session_cleared: false,
      garmin_note: garminNote,
    });
    return;
  }

  if (tokensCleared && garminStatus === "failed") {
    sendJson(res, 207, {
      ok: false,
      action: "unlink",
      partial: true,
      garmin_status: garminStatus,
      garmin_revoked: false,
      tokens_cleared: true,
      sync_enabled: false,
      data_deleted: false,
      session_cleared: false,
      warning: garminError,
      garmin_note: garminNote,
    });
    return;
  }

  sendJson(res, garminRevoked ? 502 : 500, {
    ok: false,
    action: "unlink",
    partial: garminRevoked,
    garmin_status: garminStatus,
    garmin_revoked: garminRevoked,
    tokens_cleared: false,
    data_deleted: false,
    session_cleared: false,
    error: dbError || garminError || "unlink_failed",
    ...(garminError && dbError ? { warning: garminError } : {}),
    garmin_note: garminNote,
  });
};
