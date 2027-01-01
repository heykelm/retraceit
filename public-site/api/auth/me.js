const { verifySession, verifySessionPayload } = require("../_lib/db");

module.exports = (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "private, max-age=30");
  const data = verifySessionPayload ? verifySessionPayload(req) : null;
  if (!data) {
    const uid = verifySession(req);
    if (!uid) {
      res.statusCode = 200;
      res.end(JSON.stringify({ connected: false }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ connected: true, uid: uid.slice(0, 8), name: null }));
    return;
  }
  res.statusCode = 200;
  res.end(
    JSON.stringify({
      connected: true,
      uid: String(data.uid).slice(0, 8),
      name: data.name || null,
    })
  );
};
