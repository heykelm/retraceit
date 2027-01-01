const { getSql, ensureSchema, encryptToken, signSession, parseCookies, upsertGarminUser } = require("../../_lib/db");

const GARMIN_TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token";
const GARMIN_USER_ID_URL = "https://apis.garmin.com/wellness-api/rest/user/id";
const DEFAULT_REDIRECT_URI = "https://retraceit.smartsolutionz.fr/auth/garmin/callback";

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderError(title, message) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)} — RetraceIt</title>
    <style>
      body { background:#09090b; color:#fafafa; font-family:ui-sans-serif,system-ui,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:1.25rem; }
      .card { background:#111113; border:1px solid #27272a; border-radius:12px; padding:2rem; max-width:500px; width:100%; }
      h1 { font-size:1.3rem; margin:0 0 .75rem; color:#fb7185; }
      p { color:#d4d4d8; font-size:.94rem; line-height:1.6; }
      .btn { display:inline-block; margin-top:1rem; background:#fafafa; color:#09090b; padding:.55rem 1rem; border-radius:8px; font-weight:600; font-size:.9rem; text-decoration:none; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
      <a class="btn" href="/">← Back to RetraceIt</a>
    </div>
  </body>
</html>`;
}

module.exports = async (req, res) => {
  const clearAttrs = "HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";
  const url = new URL(req.url, `https://${req.headers.host || "retraceit.smartsolutionz.fr"}`);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oauthError = url.searchParams.get("error");

  if (oauthError) {
    res.setHeader("Set-Cookie", [
      `rt_pkce_verifier=; ${clearAttrs}`,
      `rt_oauth_state=; ${clearAttrs}`,
    ]);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.statusCode = 400;
    res.end(renderError("Garmin authorization cancelled", `Garmin returned: ${oauthError}`));
    return;
  }

  const cookies = parseCookies(req.headers.cookie);
  const expectedState = cookies.rt_oauth_state;
  const codeVerifier = cookies.rt_pkce_verifier;

  if (!code || !state || !expectedState || state !== expectedState || !codeVerifier) {
    res.setHeader("Set-Cookie", [
      `rt_pkce_verifier=; ${clearAttrs}`,
      `rt_oauth_state=; ${clearAttrs}`,
    ]);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.statusCode = 400;
    res.end(
      renderError("OAuth session expired", "Please restart the Garmin connection from the home page.")
    );
    return;
  }

  const clientId = process.env.GARMIN_CLIENT_ID;
  const clientSecret = process.env.GARMIN_CLIENT_SECRET;
  const redirectUri = process.env.GARMIN_REDIRECT_URI || DEFAULT_REDIRECT_URI;

  if (!clientId || !clientSecret) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.statusCode = 500;
    res.end(renderError("Configuration error", "GARMIN_CLIENT_ID or GARMIN_CLIENT_SECRET is missing."));
    return;
  }

  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    });

    const tokenRes = await fetch(GARMIN_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!tokenRes.ok) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.statusCode = 502;
      res.end(renderError("Token exchange failed", `Garmin returned HTTP ${tokenRes.status}.`));
      return;
    }

    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token || null;
    const expiresIn = Number(tokenData.expires_in || 86400);
    const scope = tokenData.scope ? String(tokenData.scope) : "Activity API, Health API";

    let garminUserId = null;
    try {
      const uidRes = await fetch(GARMIN_USER_ID_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (uidRes.ok) {
        const uidData = await uidRes.json();
        if (uidData && uidData.userId) garminUserId = String(uidData.userId);
      }
    } catch {
      // Fallback below if user/id endpoint is temporarily unavailable
    }

    if (!garminUserId) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.statusCode = 502;
      res.end(renderError("Unable to retrieve Garmin userId", "Please try connecting again."));
      return;
    }

    const sql = getSql();
    await ensureSchema(sql);
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    await upsertGarminUser(sql, {
      garminUserId,
      accessTokenEnc: encryptToken(accessToken),
      refreshTokenEnc: encryptToken(refreshToken),
      scope,
      expiresAt,
    });

    const sessionToken = signSession(garminUserId);
    res.setHeader("Set-Cookie", [
      `rt_pkce_verifier=; ${clearAttrs}`,
      `rt_oauth_state=; ${clearAttrs}`,
      `rt_session=${encodeURIComponent(sessionToken)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`,
    ]);
    res.statusCode = 302;
    res.setHeader("Location", "/dashboard");
    res.end();
  } catch (err) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.statusCode = 500;
    res.end(renderError("Connection error", "Error while saving your Garmin OAuth session."));
  }
};
