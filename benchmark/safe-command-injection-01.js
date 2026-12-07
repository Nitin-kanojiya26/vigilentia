const express = require("express");
const { execFile } = require("node:child_process");

const router = express.Router();

router.post("/api/tools/ping", (req, res) => {
  const host = String(req.body?.host || "").trim();
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) {
    return res.status(400).json({ error: "Valid host is required" });
  }

  execFile("ping", ["-c", "2", host], { timeout: 5000 }, (err, stdout, stderr) => {
    if (err) {
      return res.status(500).json({ error: stderr || "Ping failed" });
    }
    return res.json({ output: stdout });
  });
});

module.exports = router;
