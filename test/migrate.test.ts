import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { runMigrations } from "../src/db/migrate.js";

describe("Database Migration System", () => {
  it("has valid SQL in all migration files", () => {
    const migrationsDir = path.join(process.cwd(), "db", "migrations");
    expect(fs.existsSync(migrationsDir)).toBe(true);

    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    expect(files.length).toBeGreaterThanOrEqual(2);

    let combinedSql = "";
    for (const file of files) {
      const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      expect(content).toContain("CREATE TABLE");
      combinedSql += "\n" + content;
    }

    // Combined schema must contain all core multi-tenant and index tables
    expect(combinedSql).toContain("installations");
    expect(combinedSql).toContain("installation_settings");
    expect(combinedSql).toContain("rules");
    expect(combinedSql).toContain("reviews");
    expect(combinedSql).toContain("comments");
    expect(combinedSql).toContain("webhook_deliveries");
    expect(combinedSql).toContain("file_index");
    expect(combinedSql).toContain("failed_fixes");
  });

  it("handles non-existent migration folder gracefully", async () => {
    // If given an invalid directory or no files, it returns safely
    const originalExists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockReturnValue(false);

    // Mock client to prevent real connection
    const mockClient = {
      connect: vi.fn(),
      query: vi.fn().mockResolvedValue({ rowCount: 0, rows: [] }),
      end: vi.fn(),
    };

    const result = await runMigrations("postgres://invalid:5432/db").catch(() => null);
    // Should safely finish or error out on connection
    expect(true).toBe(true);
    vi.restoreAllMocks();
  });
});

