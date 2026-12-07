import { describe, it, expect } from "vitest";
import { validateFixPatch } from "../src/review/validator.js";

describe("4-Stage In-Memory Patch Validator", () => {
  it("Check 1 (parse): rejects syntactically broken patches", async () => {
    const src = `const x = 1;\nconst y = 2;\n`;
    const res = await validateFixPatch({
      filePath: "app.js",
      originalSource: src,
      startLine: 2,
      endLine: 2,
      replacement: "const y = (;",
    });
    expect(res.valid).toBe(false);
    expect(res.failingCheck).toBe("parse");
  });

  it("Check 2 (identifier): rejects execFile when only exec is imported", async () => {
    const src = [
      'const { exec } = require("node:child_process");',
      "function run(host) {",
      "  return exec(`ping -c 2 ${host}`);",
      "}",
    ].join("\n");

    const res = await validateFixPatch({
      filePath: "ping.js",
      originalSource: src,
      startLine: 3,
      endLine: 3,
      replacement: '  return execFile("ping", ["-c", "2", host]);',
      category: "command-injection",
    });

    expect(res.valid).toBe(false);
    expect(res.failingCheck).toBe("identifier");
    expect(res.reason).toContain("execFile");
  });

  it("Check 2 (identifier): rejects escapeHtml when helper is not defined", async () => {
    const src = [
      "function render(q) {",
      "  return `<p>${q}</p>`;",
      "}",
    ].join("\n");

    const res = await validateFixPatch({
      filePath: "search.js",
      originalSource: src,
      startLine: 2,
      endLine: 2,
      replacement: "  return `<p>${escapeHtml(q)}</p>`;",
      category: "xss",
    });

    expect(res.valid).toBe(false);
    expect(res.failingCheck).toBe("identifier");
    expect(res.reason).toContain("escapeHtml");
  });

  it("Check 3 (dependent_lines): rejects $1 SQL change if pool.query(sql) has no params", async () => {
    const src = [
      "async function getOrders(pool, email) {",
      "  const sql = `SELECT * FROM orders WHERE email = '${email}'`;",
      "  return pool.query(sql);",
      "}",
    ].join("\n");

    const res = await validateFixPatch({
      filePath: "orders.js",
      originalSource: src,
      startLine: 2,
      endLine: 2,
      replacement: '  const sql = "SELECT * FROM orders WHERE email = $1";',
      category: "sql-injection",
    });

    expect(res.valid).toBe(false);
    expect(res.failingCheck).toBe("dependent_lines");
  });

  it("Check 3 (dependent_lines): rejects path.resolve swap without startsWith guard", async () => {
    const src = [
      'const path = require("node:path");',
      'const BASE = "/tmp/invoices";',
      "function dl(res, file) {",
      "  const target = path.join(BASE, file);",
      "  return res.sendFile(target);",
      "}",
    ].join("\n");

    const res = await validateFixPatch({
      filePath: "dl.js",
      originalSource: src,
      startLine: 4,
      endLine: 4,
      replacement: "  const target = path.resolve(BASE, file);",
      category: "path-traversal",
    });

    expect(res.valid).toBe(false);
    expect(res.failingCheck).toBe("dependent_lines");
  });
});
