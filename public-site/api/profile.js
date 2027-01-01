const { getSql, ensureSchema, verifySession, signSession } = require("./_lib/db");

module.exports = async (req, res) => {
  const uid = verifySession(req);
  if (!uid) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const displayName = String(body.display_name || "").trim().slice(0, 60) || null;
    const primarySport = String(body.primary_sport || "").trim().slice(0, 40) || null;
    const homeCity = String(body.home_city || "").trim().slice(0, 60) || null;
    const rawGoal = body.weekly_goal_km;
    const weeklyGoal =
      rawGoal !== "" && rawGoal != null && Number.isFinite(Number(rawGoal)) && Number(rawGoal) >= 0
        ? Math.min(500, Number(rawGoal))
        : null;
    const preferredLang = body.preferred_lang === "en" ? "en" : body.preferred_lang === "fr" ? "fr" : null;

    const sql = getSql();
    await ensureSchema(sql);
    await sql`
      UPDATE garmin_users
      SET display_name = ${displayName},
          primary_sport = ${primarySport},
          home_city = ${homeCity},
          weekly_goal_km = ${weeklyGoal},
          preferred_lang = COALESCE(${preferredLang}, preferred_lang),
          updated_at = NOW()
      WHERE garmin_user_id = ${uid}
    `;

    const refreshed = signSession(uid, displayName);
    res.setHeader(
      "Set-Cookie",
      `rt_session=${encodeURIComponent(refreshed)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`
    );
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        profile: {
          display_name: displayName,
          primary_sport: primarySport,
          home_city: homeCity,
          weekly_goal_km: weeklyGoal,
          preferred_lang: preferredLang,
        },
      })
    );
  } catch {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "invalid_payload" }));
  }
};
