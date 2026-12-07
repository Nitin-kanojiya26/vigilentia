const express = require("express");
const crypto = require("node:crypto");

const router = express.Router();

router.post("/api/users/register", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!email || password.length < 8) {
    return res.status(400).json({ error: "Valid email and password required" });
  }

  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = crypto.scryptSync(password, salt, 64).toString("hex");
  return res.status(201).json({ email, passwordHash: `${salt}:${derivedKey}` });
});

module.exports = router;
