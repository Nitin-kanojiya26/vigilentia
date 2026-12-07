const express = require("express");

const router = express.Router();

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

router.get("/search", (req, res) => {
  const query = String(req.query.q || "").trim();
  const page = Number(req.query.page || 1);

  const html = [
    "<!DOCTYPE html>",
    "<html>",
    "<head><title>Search</title></head>",
    "<body>",
    `<h1>Search Results (Page ${Number.isFinite(page) ? page : 1})</h1>`,
    `<p>Showing results for: ${escapeHtml(query)}</p>`,
    "</body>",
    "</html>",
  ].join("\n");

  return res.status(200).type("html").send(html);
});

module.exports = router;
