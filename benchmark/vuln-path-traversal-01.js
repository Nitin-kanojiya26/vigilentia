const express = require("express");
const path = require("node:path");

const router = express.Router();
const INVOICES_DIR = path.resolve(process.cwd(), "storage", "invoices");

router.get("/api/invoices/download", (req, res) => {
  const fileName = String(req.query.file || "").trim();
  if (!fileName) {
    return res.status(400).json({ error: "File parameter is required" });
  }

  const targetPath = path.join(INVOICES_DIR, fileName);
  return res.sendFile(targetPath, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: "Invoice not found" });
    }
  });
});

module.exports = router;
