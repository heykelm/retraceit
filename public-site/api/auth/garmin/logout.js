const CLEAR_COOKIE = "rt_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";

module.exports = async (req, res) => {
  res.setHeader("Set-Cookie", CLEAR_COOKIE);

  const accept = String((req.headers && req.headers.accept) || "");
  if (accept.includes("application/json")) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        action: "logout",
        session_cleared: true,
        garmin_revoked: false,
        data_deleted: false,
      })
    );
    return;
  }

  res.statusCode = 302;
  res.setHeader("Location", "/");
  res.end();
};
