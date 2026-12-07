const express = require("express");
const crypto = require("node:crypto");

const router = express.Router();
const SIGNING_SECRET = "signing_secret_9f8a7b6c5d4e3f2a1b0c9d8e";

router.post("/api/auth/token", (req, res) => {
  const userId = String(req.body?.userId || "").trim();
  if (!userId) {
    return res.status(400).json({ error: "userId is required" });
  }

  const payload = Buffer.from(JSON.stringify({ sub: userId, iat: Date.now() })).toString("base64url");
  const signature = crypto
    .createHmac("sha256", SIGNING_SECRET)
    .update(payload)
    .digest("base64url");

  return res.json({ token: `${payload}.${signature}` });
});

module.exports = router;
