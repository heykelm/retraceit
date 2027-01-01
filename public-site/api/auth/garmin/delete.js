const { getSql, ensureSchema, verifySession, deleteUserData } = require("../../_lib/db");
const { getAccessToken, deleteGarminRegistration } = require("../../_lib/garmin");

const CLEAR_COOKIE = "rt_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";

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
      action: "delete",
      partial: false,
      garmin_status: "skipped",
      garmin_revoked: false,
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

  let dataDeleted = false;
  let dbError = null;
  try {
    await deleteUserData(sql, uid);
    dataDeleted = true;
  } catch {
    dbError = "db_delete_failed";
  }

  let sessionCleared = false;
  if (dataDeleted) {
    res.setHeader("Set-Cookie", CLEAR_COOKIE);
    sessionCleared = true;
  }

  const garminNote =
    "Data inside your Garmin Connect account is not modified or deleted. You can also manage app access in Garmin Connect settings.";

  if (dataDeleted && garminStatus !== "failed") {
    sendJson(res, 200, {
      ok: true,
      action: "delete",
      partial: false,
      garmin_status: garminStatus,
      garmin_revoked: garminRevoked,
      data_deleted: true,
      session_cleared: sessionCleared,
      garmin_note: garminNote,
    });
    return;
  }

  if (dataDeleted && garminStatus === "failed") {
    sendJson(res, 207, {
      ok: false,
      action: "delete",
      partial: true,
      garmin_status: garminStatus,
      garmin_revoked: false,
      data_deleted: true,
      session_cleared: sessionCleared,
      warning: garminError,
      garmin_note: garminNote,
    });
    return;
  }

  sendJson(res, garminRevoked ? 502 : 500, {
    ok: false,
    action: "delete",
    partial: garminRevoked,
    garmin_status: garminStatus,
    garmin_revoked: garminRevoked,
    data_deleted: false,
    session_cleared: false,
    error: dbError || garminError || "delete_failed",
    ...(garminError && dbError ? { warning: garminError } : {}),
    garmin_note: garminNote,
  });
};
