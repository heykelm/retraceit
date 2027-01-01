const { getSql, ensureSchema, compactPayload, verifyWebhook, getActiveSyncState, deleteUserData } = require("../../_lib/db");

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", webhook: "garmin-health" }));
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

    const buckets = [
      ["daily", Array.isArray(payload.dailies) ? payload.dailies : []],
      ["sleep", Array.isArray(payload.sleeps) ? payload.sleeps : []],
      ["hrv", Array.isArray(payload.hrv) ? payload.hrv : []],
      ["stress", Array.isArray(payload.stressDetails) ? payload.stressDetails : []],
    ];

    // Gate all health ingestion on (sync_enabled = TRUE AND sync_epoch = expectedEpoch)
    // checked atomically inside the INSERT statement so delayed tasks from a
    // previous OAuth link can never write after unlink or reconnect.
    for (const [kind, list] of buckets) {
      for (const item of list) {
        const uid = String(item.userId || "");
        const date = String(item.calendarDate || "");
        if (!uid || !date) continue;
        const syncState = await getActiveSyncState(sql, uid);
        if (!syncState || !syncState.enabled) continue;
        const rows = await sql`
          INSERT INTO garmin_health_daily (
            garmin_user_id, calendar_date, kind, steps, rhr_bpm, hrv_avg_ms,
            sleep_seconds, stress_avg, bb_charged, bb_drained, raw_json
          )
          SELECT
            ${uid}, ${date}, ${kind},
            ${item.steps ?? null},
            ${item.restingHeartRateInBeatsPerMinute ?? null},
            ${item.lastNightAvg ?? item.weeklyAvg ?? null},
            ${kind === "sleep" ? (item.durationInSeconds ?? null) : null},
            ${item.averageStressLevel ?? null},
            ${item.bodyBatteryChargedValue ?? null},
            ${item.bodyBatteryDrainedValue ?? null},
            ${JSON.stringify(compactPayload(item))}::jsonb
          WHERE EXISTS (
            SELECT 1
            FROM garmin_users
            WHERE garmin_user_id = ${uid}
              AND sync_enabled = TRUE
              AND sync_epoch = ${syncState.epoch}
          )
          ON CONFLICT (garmin_user_id, calendar_date, kind) DO UPDATE SET
            steps = COALESCE(EXCLUDED.steps, garmin_health_daily.steps),
            rhr_bpm = COALESCE(EXCLUDED.rhr_bpm, garmin_health_daily.rhr_bpm),
            hrv_avg_ms = COALESCE(EXCLUDED.hrv_avg_ms, garmin_health_daily.hrv_avg_ms),
            sleep_seconds = COALESCE(EXCLUDED.sleep_seconds, garmin_health_daily.sleep_seconds),
            stress_avg = COALESCE(EXCLUDED.stress_avg, garmin_health_daily.stress_avg),
            bb_charged = COALESCE(EXCLUDED.bb_charged, garmin_health_daily.bb_charged),
            bb_drained = COALESCE(EXCLUDED.bb_drained, garmin_health_daily.bb_drained),
            raw_json = EXCLUDED.raw_json,
            received_at = NOW()
          RETURNING garmin_user_id
        `;
        if (Array.isArray(rows) && rows.length > 0) received++;
      }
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
