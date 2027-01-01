const { getSql, ensureSchema, compactPayload, verifyWebhook, getActiveSyncState, deleteUserData } = require("../../_lib/db");
const { getAccessToken, downloadActivityFile } = require("../../_lib/garmin");
const { recordsFromSamples, recordsFromFit, buildTrackJson } = require("../../_lib/audit");

function activityIdOf(item) {
  if (item.activityId != null && item.activityId !== "") return String(item.activityId);
  if (item.summary && item.summary.activityId != null) return String(item.summary.activityId);
  const summaryId = String(item.summaryId || "");
  return summaryId.replace(/-detail$/, "").replace(/-file$/, "");
}

async function upsertActivity(sql, uid, item, trackJson, expectedEpoch) {
  const id = activityIdOf(item);
  if (!id || !uid || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1) return false;
  const summary = item.summary && typeof item.summary === "object" ? item.summary : item;
  const rows = await sql`
    INSERT INTO garmin_activities (
      id, garmin_user_id, name, sport, start_time_seconds, duration_seconds,
      distance_meters, elevation_gain_meters, avg_hr, max_hr, raw_json, track_json
    )
    SELECT
      ${id}, ${uid}, ${summary.activityName || item.activityName || null},
      ${summary.activityType || item.activityType || null},
      ${summary.startTimeInSeconds ?? item.startTimeInSeconds ?? null},
      ${summary.durationInSeconds ?? item.durationInSeconds ?? null},
      ${summary.distanceInMeters ?? item.distanceInMeters ?? null},
      ${summary.totalElevationGainInMeters ?? item.totalElevationGainInMeters ?? null},
      ${summary.averageHeartRateInBeatsPerMinute ?? item.averageHeartRateInBeatsPerMinute ?? null},
      ${summary.maxHeartRateInBeatsPerMinute ?? item.maxHeartRateInBeatsPerMinute ?? null},
      ${JSON.stringify(compactPayload(item))}::jsonb,
      ${trackJson ? JSON.stringify(trackJson) : null}::jsonb
    WHERE EXISTS (
      SELECT 1
      FROM garmin_users
      WHERE garmin_user_id = ${uid}
        AND sync_enabled = TRUE
        AND sync_epoch = ${expectedEpoch}
    )
    ON CONFLICT (id) DO UPDATE SET
      name = COALESCE(EXCLUDED.name, garmin_activities.name),
      sport = COALESCE(EXCLUDED.sport, garmin_activities.sport),
      start_time_seconds = COALESCE(EXCLUDED.start_time_seconds, garmin_activities.start_time_seconds),
      duration_seconds = COALESCE(EXCLUDED.duration_seconds, garmin_activities.duration_seconds),
      distance_meters = COALESCE(EXCLUDED.distance_meters, garmin_activities.distance_meters),
      elevation_gain_meters = COALESCE(EXCLUDED.elevation_gain_meters, garmin_activities.elevation_gain_meters),
      avg_hr = COALESCE(EXCLUDED.avg_hr, garmin_activities.avg_hr),
      max_hr = COALESCE(EXCLUDED.max_hr, garmin_activities.max_hr),
      raw_json = EXCLUDED.raw_json,
      track_json = COALESCE(EXCLUDED.track_json, garmin_activities.track_json),
      garmin_user_id = EXCLUDED.garmin_user_id
    RETURNING id
  `;
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", webhook: "garmin-activities" }));
    return;
  }

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.end("Method Not Allowed");
    return;
  }

  if (!verifyWebhook(req)) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  try {
    const payload = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const sql = getSql();
    await ensureSchema(sql);
    let received = 0;

    // Garmin deregistrations signal an external revocation/deregistration on
    // the Garmin side (distinct from local logout/unlink). Because Garmin Push
    // deregistration payloads carry only `userId` (no link-epoch identifier),
    // we MUST NOT invent one or swallow a valid deletion obligation. Honor the
    // deletion obligation atomically for this user only; idempotent if replayed.
    if (Array.isArray(payload.deregistrations)) {
      for (const item of payload.deregistrations) {
        const uid = String(item.userId || "");
        if (!uid) continue;
        await deleteUserData(sql, uid);
        received++;
      }
    }

    // Gate all ingestion on (sync_enabled = TRUE AND sync_epoch = expectedEpoch)
    // checked atomically inside the INSERT statement so in-flight downloads or
    // delayed tasks from a previous OAuth link can never write after unlink or
    // reconnect, even if remote Garmin revocation failed.
    const summaries = Array.isArray(payload.activities) ? payload.activities : [];
    for (const item of summaries) {
      const uid = String(item.userId || "");
      if (!uid) continue;
      const syncState = await getActiveSyncState(sql, uid);
      if (!syncState || !syncState.enabled) continue;
      if (await upsertActivity(sql, uid, item, null, syncState.epoch)) received++;
    }

    const details = Array.isArray(payload.activityDetails) ? payload.activityDetails : [];
    for (const item of details) {
      const uid = String(item.userId || "");
      if (!uid) continue;
      const syncState = await getActiveSyncState(sql, uid);
      if (!syncState || !syncState.enabled) continue;
      const sport = (item.summary && item.summary.activityType) || item.activityType || "running";
      const track = buildTrackJson(recordsFromSamples(item.samples), sport);
      if (await upsertActivity(sql, uid, item, track, syncState.epoch)) received++;
    }

    const files = Array.isArray(payload.activityFiles) ? payload.activityFiles : [];
    for (const item of files) {
      const uid = String(item.userId || "");
      if (!uid) continue;
      const syncState = await getActiveSyncState(sql, uid);
      if (!syncState || !syncState.enabled) continue;
      let track = null;
      if (item.callbackURL) {
        const token = await getAccessToken(sql, uid);
        const fit = await downloadActivityFile(item.callbackURL, token);
        if (fit) {
          const parsed = await recordsFromFit(fit);
          track = buildTrackJson(parsed.records, parsed.sport || item.activityType || "running");
        }
      }
      if (await upsertActivity(sql, uid, item, track, syncState.epoch)) received++;
    }

    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ received }));
  } catch {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "webhook_processing_error" }));
  }
};
