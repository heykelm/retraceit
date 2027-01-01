const crypto = require("crypto");

const GARMIN_AUTH_URL = "https://connect.garmin.com/oauth2Confirm";
const DEFAULT_REDIRECT_URI = "https://retraceit.smartsolutionz.fr/auth/garmin/callback";

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

module.exports = (req, res) => {
  // E03: Garmin new-account onboarding is gated off by default until B10/F03
  // are resolved. Existing accounts keep access to /dashboard, logout, unlink,
  // and delete endpoints. Set GARMIN_CONNECT_ENABLED=true to re-enable.
  if (process.env.GARMIN_CONNECT_ENABLED !== "true") {
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(
      JSON.stringify({
        ok: false,
        error: "garmin_connect_paused",
        message_fr:
          "Les nouvelles connexions Garmin sont temporairement désactivées pendant la validation fournisseur. L’analyse locale de fichiers .FIT reste 100 % disponible sans compte.",
        message_en:
          "New Garmin connections are temporarily disabled during provider review. Local .FIT analysis remains 100% available without an account.",
      })
    );
    return;
  }

  const clientId = process.env.GARMIN_CLIENT_ID;
  if (!clientId) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Missing GARMIN_CLIENT_ID environment variable.");
    return;
  }

  const redirectUri = process.env.GARMIN_REDIRECT_URI || DEFAULT_REDIRECT_URI;
  const codeVerifier = base64url(crypto.randomBytes(48));
  const codeChallenge = base64url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64url(crypto.randomBytes(24));

  const cookieAttrs = "HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600";
  res.setHeader("Set-Cookie", [
    `rt_pkce_verifier=${codeVerifier}; ${cookieAttrs}`,
    `rt_oauth_state=${state}; ${cookieAttrs}`,
  ]);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    state,
  });

  res.statusCode = 302;
  res.setHeader("Location", `${GARMIN_AUTH_URL}?${params.toString()}`);
  res.end();
};
