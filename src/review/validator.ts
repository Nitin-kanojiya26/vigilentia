import { parseSourceAst, collectLocalBindings } from "../indexer/parser.js";
import type { SecurityCategory } from "./templates.js";

export interface DetectedFinding {
  category: SecurityCategory;
  line: number;
  severity: "low" | "medium" | "high" | "critical";
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  failingCheck?: "parse" | "identifier" | "dependent_lines" | "recheck_detector";
  reason?: string;
  patchedSource?: string;
}

const JS_GLOBALS_AND_KEYWORDS = new Set([
  "Buffer",
  "String",
  "Number",
  "Boolean",
  "Object",
  "Array",
  "JSON",
  "Math",
  "Date",
  "Promise",
  "Error",
  "RegExp",
  "Map",
  "Set",
  "process",
  "console",
  "module",
  "exports",
  "require",
  "undefined",
  "null",
  "true",
  "false",
  "NaN",
  "Infinity",
  "parseInt",
  "parseFloat",
  "isNaN",
  "isFinite",
  "encodeURIComponent",
  "decodeURIComponent",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
]);

/**
 * Applies a 1-based inclusive line patch in memory without touching disk.
 */
export function applyLinePatch(
  source: string,
  startLine: number,
  endLine: number,
  replacement: string,
  extraPatch?: { startLine: number; endLine: number; replacement: string }
): string {
  const lines = source.split(/\r?\n/);
  const patches = [{ startLine, endLine, replacement }];
  if (extraPatch) {
    patches.push(extraPatch);
  }
  // Apply from bottom to top so earlier line numbers stay accurate
  patches.sort((a, b) => b.startLine - a.startLine);

  for (const p of patches) {
    const startIdx = Math.max(0, p.startLine - 1);
    const deleteCount = Math.max(0, p.endLine - p.startLine + 1);
    const newLines = p.replacement.split(/\r?\n/);
    lines.splice(startIdx, deleteCount, ...newLines);
  }

  return lines.join("\n");
}

/**
 * Fast deterministic security detector (Stage 4 rule check before LLM fallback).
 * Scans JS/TS source for the 6 security categories.
 */
export function detectSecurityFindings(filePath: string, source: string): DetectedFinding[] {
  const findings: DetectedFinding[] = [];
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    // 1. sql-injection: SQL keyword inside template literal with ${...}
    if (
      /`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{[^}]+\}[^`]*`/i.test(line)
    ) {
      findings.push({
        category: "sql-injection",
        line: lineNum,
        severity: "critical",
        message: "SQL query interpolates untrusted input directly into a template literal.",
      });
    }

    // 2. command-injection: exec/execSync with template literal interpolation or concatenation
    if (/\b(?:exec|execSync)\(\s*(?:`[^`]*\$\{[^}]+\}[^`]*`|[^,)]*\+[^,)]*)/.test(line)) {
      findings.push({
        category: "command-injection",
        line: lineNum,
        severity: "critical",
        message: "Shell command execution interpolates dynamic input, enabling command injection.",
      });
    }

    // 3. xss: raw HTML response interpolating unescaped variable
    if (
      /`[^`]*<[a-zA-Z][^`]*\$\{([^}]+)\}[^`]*`/.test(line) &&
      !/escapeHtml\s*\(/.test(line) &&
      !/Number\.isFinite\s*\(/.test(line) &&
      (source.includes('.type("html")') || source.includes(".type('html')") || source.includes("<!DOCTYPE html>"))
    ) {
      findings.push({
        category: "xss",
        line: lineNum,
        severity: "high",
        message: "Unescaped user input interpolated into HTML response creates an XSS vulnerability.",
      });
    }

    // 4. path-traversal: path.join/resolve with user input and no startsWith containment check
    if (
      /path\.(?:join|resolve)\(\s*[A-Z_a-z0-9]+\s*,\s*[^)]+\)/.test(line) &&
      (source.includes("sendFile(") || source.includes("readFile")) &&
      !source.includes(".startsWith(") &&
      !line.includes("process.cwd()")
    ) {
      findings.push({
        category: "path-traversal",
        line: lineNum,
        severity: "high",
        message: "File path constructed from user input without directory containment validation.",
      });
    }

    // 5. hardcoded-secret: hardcoded literal assigned to secret/key/token/password
    if (
      /(?:const|let|var)\s+[A-Z0-9_]*(?:SECRET|API_KEY|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*["'`](?:sk_live_|[A-Za-z0-9_\-]{16,})["'`]/i.test(
        line
      )
    ) {
      findings.push({
        category: "hardcoded-secret",
        line: lineNum,
        severity: "high",
        message: "Hardcoded secret literal found in source code. Rotate this secret; it is exposed in git history.",
      });
    }

    // 6. weak-crypto: md5 or sha1 used for hashing
    if (/crypto\.createHash\(\s*["'](?:md5|sha1)["']\s*\)/.test(line)) {
      findings.push({
        category: "weak-crypto",
        line: lineNum,
        severity: "medium",
        message: "Weak hash algorithm (MD5/SHA1) used; use scrypt or bcrypt with a random salt.",
      });
    }
  }

  return findings;
}

/**
 * Extracts standalone identifier references in a patch snippet
 * so Stage 2 can confirm every introduced identifier actually exists.
 */
async function extractReferencedIdentifiers(filePath: string, snippet: string): Promise<Set<string>> {
  const refs = new Set<string>();
  const { rootNode, deleteTree } = await parseSourceAst(filePath, snippet);

  const visit = (node: any) => {
    if (node.type === "call_expression") {
      const fn = node.childForFieldName("function");
      if (fn?.type === "identifier") {
        refs.add(fn.text);
      } else if (fn?.type === "member_expression") {
        let root = fn.childForFieldName("object");
        while (root?.type === "member_expression") {
          root = root.childForFieldName("object");
        }
        if (root?.type === "identifier") {
          refs.add(root.text);
        }
      }
    } else if (
      node.type === "identifier" &&
      node.parent?.type === "ERROR"
    ) {
      // Handle single-line patches that open a block (e.g. `execFile(..., (err) => {`)
      // where the snippet alone parses as an ERROR node before splicing into the full file.
      const prev = node.previousSibling;
      if (!prev || prev.text !== ".") {
        refs.add(node.text);
      }
    }
    for (const child of node.namedChildren || []) {
      visit(child);
    }
  };

  try {
    visit(rootNode);
  } finally {
    deleteTree();
  }

  return refs;
}

/**
 * 4-Stage In-Memory Patch Validator (stops at first failure):
 * 1. Patched file parses cleanly via tree-sitter.
 * 2. Every identifier the fix introduces exists (import, local definition, or global).
 * 3. Dependent lines are consistent (e.g. SQL $1 matches query args; path.resolve has startsWith).
 * 4. Re-running the detector shows original finding is gone and no new finding appeared.
 */
export async function validateFixPatch(params: {
  filePath: string;
  originalSource: string;
  startLine: number;
  endLine: number;
  replacement: string;
  extraPatch?: { startLine: number; endLine: number; replacement: string };
  category?: SecurityCategory | null;
}): Promise<ValidationResult> {
  const patchedSource = applyLinePatch(
    params.originalSource,
    params.startLine,
    params.endLine,
    params.replacement,
    params.extraPatch
  );

  // Check 1: Patched file parses cleanly
  const ast = await parseSourceAst(params.filePath, patchedSource);
  const hasError = ast.hasError;
  ast.deleteTree();
  if (hasError) {
    return {
      valid: false,
      failingCheck: "parse",
      reason: "Patched file failed syntax parsing.",
    };
  }

  // Check 2: Every identifier introduced by the fix exists in bindings/imports/globals
  const bindings = await collectLocalBindings(params.filePath, patchedSource);
  const refs = await extractReferencedIdentifiers(params.filePath, params.replacement);
  for (const id of refs) {
    if (!JS_GLOBALS_AND_KEYWORDS.has(id) && !bindings.has(id)) {
      return {
        valid: false,
        failingCheck: "identifier",
        reason: `Introduced identifier "${id}" is not imported or defined in ${params.filePath}.`,
      };
    }
  }

  // Check 3: Dependent lines are updated consistently
  if (params.category === "sql-injection" && /\$1\b/.test(params.replacement)) {
    const hasQueryWithArgs = /\.query\([^,]+,\s*\[[^\]]+\]\s*\)/.test(patchedSource);
    if (!hasQueryWithArgs) {
      return {
        valid: false,
        failingCheck: "dependent_lines",
        reason: "SQL query uses $1 placeholder without passing parameter array to .query(sql, [...]).",
      };
    }
  }

  if (params.category === "path-traversal" && /path\.resolve\(/.test(params.replacement)) {
    if (!patchedSource.includes(".startsWith(")) {
      return {
        valid: false,
        failingCheck: "dependent_lines",
        reason: "path.resolve() added without a .startsWith() directory containment check.",
      };
    }
  }

  // Check 4: Re-run detector — original finding must be gone and no new finding introduced
  const beforeFindings = detectSecurityFindings(params.filePath, params.originalSource);
  const afterFindings = detectSecurityFindings(params.filePath, patchedSource);

  if (params.category) {
    const stillHasTarget = afterFindings.some(
      (f) => f.category === params.category && f.line >= params.startLine - 2 && f.line <= params.endLine + 5
    );
    if (stillHasTarget) {
      return {
        valid: false,
        failingCheck: "recheck_detector",
        reason: `Original ${params.category} finding is still present after applying patch.`,
      };
    }
  }

  if (afterFindings.length > beforeFindings.length) {
    return {
      valid: false,
      failingCheck: "recheck_detector",
      reason: "Patch introduced a new security finding.",
    };
  }

  return {
    valid: true,
    patchedSource,
  };
}
