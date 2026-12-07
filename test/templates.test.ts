import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { generateTemplateFix } from "../src/review/templates.js";
import { validateFixPatch, detectSecurityFindings } from "../src/review/validator.js";

describe("Deterministic Security Fix Templates", () => {
  it("fixes all 6 benchmark vulnerable files and passes 4-stage validation", async () => {
    const cases: Array<{ file: string; category: any; line: number }> = [
      { file: "vuln-sql-injection-01.js", category: "sql-injection", line: 14 },
      { file: "vuln-xss-01.js", category: "xss", line: 15 },
      { file: "vuln-path-traversal-01.js", category: "path-traversal", line: 13 },
      { file: "vuln-command-injection-01.js", category: "command-injection", line: 12 },
      { file: "vuln-hardcoded-secret-01.js", category: "hardcoded-secret", line: 5 },
      { file: "vuln-weak-crypto-01.js", category: "weak-crypto", line: 14 },
    ];

    for (const c of cases) {
      const fullPath = path.join(process.cwd(), "benchmark", c.file);
      const source = fs.readFileSync(fullPath, "utf8");

      const fix = generateTemplateFix(c.category, source, c.line);
      expect(fix, `Expected template fix for ${c.file}`).not.toBeNull();

      const validation = await validateFixPatch({
        filePath: c.file,
        originalSource: source,
        startLine: fix!.startLine,
        endLine: fix!.endLine,
        replacement: fix!.replacement,
        extraPatch: fix!.extraPatch,
        category: c.category,
      });

      expect(validation.valid, `${c.file} failed validation: ${validation.reason}`).toBe(true);
    }
  });

  it("includes rotation warning for hardcoded-secret template", () => {
    const src = `const SIGNING_SECRET = "signing_secret_9f8a7b6c5d4e3f2a1b0c9d8e";`;
    const fix = generateTemplateFix("hardcoded-secret", src, 1);
    expect(fix?.replacement).toBe("const SIGNING_SECRET = process.env.SIGNING_SECRET;");
    expect(fix?.explanationNote).toContain("Rotate this secret; it is exposed in git history.");
  });

  it("detects vulnerabilities on all 6 vuln-* files and 0 on all 6 safe-* files", () => {
    const labels = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "benchmark", "labels.json"), "utf8")
    );

    for (const [filename, entry] of Object.entries<any>(labels)) {
      const source = fs.readFileSync(path.join(process.cwd(), "benchmark", filename), "utf8");
      const findings = detectSecurityFindings(filename, source);

      if (entry.expected.length === 0) {
        expect(findings, `False positive in ${filename}`).toEqual([]);
      } else {
        expect(findings.length, `Missed vulnerability in ${filename}`).toBeGreaterThanOrEqual(1);
        expect(findings[0].category).toBe(entry.expected[0].category);
        expect(findings[0].line).toBe(entry.expected[0].line);
      }
    }
  });
});
