const crypto = require("crypto");

function encryptToken(token) {
  const key = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY, "hex");
  if (key.length !== 32) throw new Error("Invalid encryption key");

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final()
  ]);

  return [
    iv.toString("hex"),
    cipher.getAuthTag().toString("hex"),
    encrypted.toString("hex")
  ].join(":");
}

module.exports = async (req, res) => {
  try {
    if (req.method !== "GET") {
      return res.status(405).send("Method Not Allowed");
    }

    const cookies = (req.headers.cookie || "")
      .split(";")
      .map(item => item.trim());

    const stateCookie = cookies.find(item =>
      item.startsWith("kayanor_oauth_state=")
    );

    const savedState = stateCookie
      ? stateCookie.split("=").slice(1).join("=")
      : "";

    const receivedState = req.query.state;

    res.setHeader("Set-Cookie",
      "kayanor_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/api/Auth; Max-Age=0"
    );

    if (!savedState || !receivedState ||
        savedState.length !== receivedState.length ||
        !crypto.timingSafeEqual(
          Buffer.from(savedState),
          Buffer.from(receivedState)
        )) {
      return res.status(400).send("Invalid OAuth state");
    }

    if (req.query.error) {
      return res.status(400).send("Google authorization was not completed.");
    }

    const {
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI,
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      TOKEN_ENCRYPTION_KEY
    } = process.env;

    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET ||
        !GOOGLE_REDIRECT_URI || !SUPABASE_URL ||
        !SUPABASE_SERVICE_ROLE_KEY || !TOKEN_ENCRYPTION_KEY) {
      return res.status(500).send("Server configuration is incomplete.");
    }

    const tokenResponse = await fetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          code: req.query.code,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: GOOGLE_REDIRECT_URI,
          grant_type: "authorization_code"
        })
      }
    );

    const tokens = await tokenResponse.json();

    if (!tokenResponse.ok || !tokens.access_token) {
      console.error("Google token exchange failed");
      return res.status(400).send("Google token exchange failed.");
    }

    const channelResponse = await fetch(
      "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
      {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`
        }
      }
    );

    const channelData = await channelResponse.json();

    if (!channelResponse.ok || !channelData.items?.length) {
      return res.status(400).send("No YouTube channel was found.");
    }

    const channel = channelData.items[0];

    const record = {
      channel_id: channel.id,
      channel_title: channel.snippet.title,
      access_token_encrypted: encryptToken(tokens.access_token),
      refresh_token_encrypted: tokens.refresh_token
        ? encryptToken(tokens.refresh_token)
        : null,
      token_expiry: new Date(
        Date.now() + tokens.expires_in * 1000
      ).toISOString(),
      updated_at: new Date().toISOString()
    };

    const dbResponse = await fetch(
      `${SUPABASE_URL}/rest/v1/youtube_connections?on_conflict=channel_id`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_SERVICE_ROLE_KEY,
          "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify(record)
      }
    );

    if (!dbResponse.ok) {
      console.error("Supabase save failed:", dbResponse.status);
      return res.status(500).send("Could not save the YouTube connection.");
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(
      `YouTube channel connected successfully: ${channel.snippet.title}`
    );

  } catch (error) {
    console.error("OAuth callback error:", error.message);
    return res.status(500).send("Connection failed. Please check server settings.");
  }
};
