import fs from "node:fs";
import path from "node:path";
import { detectSecurityFindings, validateFixPatch } from "../lib/review/validator.js";
import { generateTemplateFix } from "../lib/review/templates.js";

const BENCHMARK_DIR = path.join(process.cwd(), "benchmark");
const LABELS_PATH = path.join(BENCHMARK_DIR, "labels.json");

/**
 * Simulates the naive line-only "before" baseline described in the problem statement:
 * - execFile without importing execFile
 * - $1 without updating pool.query(sql)
 * - escapeHtml() without defining escapeHtml
 * - path.resolve without startsWith check
 */
function generateNaiveLineOnlyFix(category, source, line) {
  const lines = source.split(/\r?\n/);
  const target = lines[line - 1] || "";

  switch (category) {
    case "command-injection":
      return {
        startLine: line,
        endLine: line,
        replacement: target.replace(/exec\(`ping -c 2 \$\{host\}`/, 'execFile("ping", ["-c", "2", host]'),
      };
    case "sql-injection":
      return {
        startLine: line,
        endLine: line,
        replacement: target.replace(/'\$\{email\}'/, "$1").replace(/`/g, '"'),
      };
    case "xss":
      return {
        startLine: line,
        endLine: line,
        replacement: target.replace(/\$\{query\}/, "${escapeHtml(query)}"),
      };
    case "path-traversal":
      return {
        startLine: line,
        endLine: line,
        replacement: target.replace("path.join(", "path.resolve("),
      };
    case "hardcoded-secret":
      return {
        startLine: line,
        endLine: line,
        replacement: 'const SIGNING_SECRET = process.env.SIGNING_SECRET;',
      };
    case "weak-crypto":
      return {
        startLine: line,
        endLine: line,
        replacement: '  const passwordHash = crypto.scryptSync(password, "static-salt", 64).toString("hex");',
      };
    default:
      return null;
  }
}

async function runBenchmark() {
  const labels = JSON.parse(fs.readFileSync(LABELS_PATH, "utf8"));
  const files = Object.keys(labels);

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let totalVulns = 0;
  let beforeFixSuccess = 0;
  let afterFixSuccess = 0;

  console.log("=== Vigilentia Security Benchmark (12 Files: 6 Vulnerable, 6 Safe Twins) ===\n");

  for (const file of files) {
    const source = fs.readFileSync(path.join(BENCHMARK_DIR, file), "utf8");
    const expected = labels[file].expected || [];
    const findings = detectSecurityFindings(file, source);

    if (expected.length === 0) {
      if (findings.length > 0) {
        fp += findings.length;
        console.log(`[FALSE POSITIVE] ${file}: flagged ${findings.map((f) => f.category).join(", ")}`);
      } else {
        console.log(`[PASS - SAFE]    ${file}: 0 findings`);
      }
      continue;
    }

    totalVulns += expected.length;
    const exp = expected[0];
    const matched = findings.find(
      (f) => f.category === exp.category && Math.abs(f.line - exp.line) <= 2
    );

    if (matched) {
      tp++;
    } else {
      fn++;
      console.log(`[MISS]           ${file}: expected ${exp.category}@L${exp.line}`);
      continue;
    }

    // Before: naive line-only fix validated with our 4-stage checker
    const naiveFix = generateNaiveLineOnlyFix(exp.category, source, exp.line);
    let beforeValid = false;
    let beforeReason = "none";
    if (naiveFix) {
      const res = await validateFixPatch({
        filePath: file,
        originalSource: source,
        startLine: naiveFix.startLine,
        endLine: naiveFix.endLine,
        replacement: naiveFix.replacement,
        category: exp.category,
      });
      beforeValid = res.valid;
      beforeReason = res.valid ? "PASS" : `FAIL (${res.failingCheck})`;
    }
    if (beforeValid) beforeFixSuccess++;

    // After: deterministic template + full-file context + 4-stage validation
    const templateFix = generateTemplateFix(exp.category, source, exp.line);
    let afterValid = false;
    let afterReason = "none";
    if (templateFix) {
      const res = await validateFixPatch({
        filePath: file,
        originalSource: source,
        startLine: templateFix.startLine,
        endLine: templateFix.endLine,
        replacement: templateFix.replacement,
        extraPatch: templateFix.extraPatch,
        category: exp.category,
      });
      afterValid = res.valid;
      afterReason = res.valid ? "PASS" : `FAIL (${res.failingCheck}: ${res.reason})`;
    }
    if (afterValid) afterFixSuccess++;

    console.log(
      `[DETECTED]       ${file} (${exp.category}@L${exp.line}) | Before Fix: ${beforeReason} | After Fix: ${afterReason}`
    );
  }

  const precision = tp + fp > 0 ? ((tp / (tp + fp)) * 100).toFixed(1) : "0.0";
  const recall = tp + fn > 0 ? ((tp / (tp + fn)) * 100).toFixed(1) : "0.0";
  const beforeRate = totalVulns > 0 ? ((beforeFixSuccess / totalVulns) * 100).toFixed(1) : "0.0";
  const afterRate = totalVulns > 0 ? ((afterFixSuccess / totalVulns) * 100).toFixed(1) : "0.0";

  console.log("\n=== Benchmark Summary ===");
  console.log(`Precision:        ${precision}% (${tp}/${tp + fp})`);
  console.log(`Recall:           ${recall}% (${tp}/${tp + fn})`);
  console.log(`Fix-Success Rate: Before ${beforeRate}% (${beforeFixSuccess}/${totalVulns}) -> After ${afterRate}% (${afterFixSuccess}/${totalVulns})`);
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
