const express = require("express");
const { Pool } = require("pg");

const router = express.Router();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

router.get("/api/orders", async (req, res) => {
  const email = String(req.query.email || "").trim();
  if (!email) {
    return res.status(400).json({ error: "Email is required" });
  }

  try {
    const sql = "SELECT id, total, status, created_at FROM orders WHERE customer_email = $1 ORDER BY created_at DESC LIMIT 20";
    const result = await pool.query(sql, [email]);
    return res.json({ orders: result.rows });
  } catch (err) {
    return res.status(500).json({ error: "Database query failed" });
  }
});

module.exports = router;
