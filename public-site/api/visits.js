const { getSql } = require("./_lib/db");

let _statsTableReady = false;

async function ensureStatsTable(sql) {
  if (_statsTableReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS site_stats (
      key TEXT PRIMARY KEY,
      count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  _statsTableReady = true;
}

/**
 * Anonymous global visit counter stored in Neon Postgres.
 * Zero cookies, zero IP addresses, zero user-agent, zero personal data.
 *
 * GET  /api/visits -> returns current count (short CDN cache)
 * POST /api/visits -> atomically increments total_visits by +1 and returns count
 */
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
    return;
  }

  try {
    const sql = getSql();
    await ensureStatsTable(sql);

    if (req.method === "POST") {
      const rows = await sql`
        INSERT INTO site_stats (key, count, updated_at)
        VALUES ('total_visits', 1, NOW())
        ON CONFLICT (key) DO UPDATE SET
          count = site_stats.count + 1,
          updated_at = NOW()
        RETURNING count
      `;
      const count = rows && rows[0] ? Number(rows[0].count) : 0;
      res.setHeader("Cache-Control", "no-store");
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, count }));
      return;
    }

    const rows = await sql`
      SELECT count FROM site_stats WHERE key = 'total_visits'
    `;
    const count = rows && rows[0] ? Number(rows[0].count) : 0;
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=60");
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, count }));
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: "db_error" }));
  }
};
