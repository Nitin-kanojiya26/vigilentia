const express = require("express");
const crypto = require("node:crypto");

const router = express.Router();

router.post("/api/users/register", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!email || password.length < 8) {
    return res.status(400).json({ error: "Valid email and password required" });
  }

  const passwordHash = crypto.createHash("md5").update(password).digest("hex");
  return res.status(201).json({ email, passwordHash });
});

module.exports = router;
