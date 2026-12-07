const express = require("express");
const crypto = require("node:crypto");

const router = express.Router();

router.post("/api/auth/token", (req, res) => {
  const signingSecret = process.env.TOKEN_SIGNING_SECRET;
  if (!signingSecret) {
    return res.status(500).json({ error: "Server signing secret is not configured" });
  }

  const userId = String(req.body?.userId || "").trim();
  if (!userId) {
    return res.status(400).json({ error: "userId is required" });
  }

  const payload = Buffer.from(JSON.stringify({ sub: userId, iat: Date.now() })).toString("base64url");
  const signature = crypto
    .createHmac("sha256", signingSecret)
    .update(payload)
    .digest("base64url");

  return res.json({ token: `${payload}.${signature}` });
});

module.exports = router;
