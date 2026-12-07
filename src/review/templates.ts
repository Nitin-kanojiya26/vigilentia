export type SecurityCategory =
  | "sql-injection"
  | "xss"
  | "path-traversal"
  | "command-injection"
  | "hardcoded-secret"
  | "weak-crypto";

export interface TemplateFixResult {
  category: SecurityCategory;
  /** 1-based inclusive start line in original file */
  startLine: number;
  /** 1-based inclusive end line in original file */
  endLine: number;
  /** Replacement text for lines startLine..endLine */
  replacement: string;
  /** Optional extra top-level patch (e.g. adding missing import or helper) */
  extraPatch?: {
    startLine: number;
    endLine: number;
    replacement: string;
  };
  explanationNote?: string;
}

const KNOWN_CATEGORIES = new Set<string>([
  "sql-injection",
  "xss",
  "path-traversal",
  "command-injection",
  "hardcoded-secret",
  "weak-crypto",
]);

export function normalizeCategory(raw?: string | null): SecurityCategory | null {
  if (!raw) return null;
  const lower = raw.toLowerCase().trim();
  if (KNOWN_CATEGORIES.has(lower)) return lower as SecurityCategory;
  if (lower.includes("sql")) return "sql-injection";
  if (lower.includes("xss") || lower.includes("cross-site scripting")) return "xss";
  if (lower.includes("path") && lower.includes("travers")) return "path-traversal";
  if (lower.includes("command") || lower.includes("exec")) return "command-injection";
  if (lower.includes("secret") || lower.includes("hardcoded") || lower.includes("credential"))
    return "hardcoded-secret";
  if (lower.includes("md5") || lower.includes("sha1") || lower.includes("weak") || lower.includes("crypto"))
    return "weak-crypto";
  return null;
}

/**
 * Generates a deterministic, context-aware fix for known security categories,
 * including missing imports, helper functions, and dependent line updates.
 */
export function generateTemplateFix(
  category: SecurityCategory,
  source: string,
  flaggedLine: number
): TemplateFixResult | null {
  const lines = source.split(/\r?\n/);
  if (flaggedLine < 1 || flaggedLine > lines.length) {
    return null;
  }

  const lineIdx = flaggedLine - 1;
  const targetLine = lines[lineIdx];

  switch (category) {
    case "sql-injection": {
      // Match: const sql = `... ${var} ...`; followed by pool.query(sql);
      const assignMatch = targetLine.match(/^(\s*(?:const|let|var)\s+(\w+)\s*=\s*)`([^`]*\$\{([^}]+)\}[^`]*)`;?\s*$/);
      if (assignMatch) {
        const [, prefix, sqlVar, rawTemplate] = assignMatch;
        const params: string[] = [];
        const parameterized = rawTemplate.replace(/'?\$\{([^}]+)\}'?/g, (_m, expr) => {
          params.push(expr.trim());
          return `$${params.length}`;
        });

        // Look ahead up to 5 lines for .query(sqlVar)
        for (let j = lineIdx + 1; j < Math.min(lines.length, lineIdx + 6); j++) {
          const queryRegex = new RegExp(`(\\.query\\(\\s*)${sqlVar}(\\s*\\))`);
          if (queryRegex.test(lines[j])) {
            const fixedAssign = `${prefix}"${parameterized}";`;
            const fixedLines = [...lines.slice(lineIdx, j + 1)];
            fixedLines[0] = fixedAssign;
            fixedLines[fixedLines.length - 1] = lines[j].replace(
              queryRegex,
              `$1${sqlVar}, [${params.join(", ")}]$2`
            );
            return {
              category,
              startLine: flaggedLine,
              endLine: j + 1,
              replacement: fixedLines.join("\n"),
            };
          }
        }
      }

      // Single-line pool.query(`... '${x}' ...`)
      const inlineMatch = targetLine.match(/^(.*\.query\()`([^`]*\$\{([^}]+)\}[^`]*)`(\s*\).*)$/);
      if (inlineMatch) {
        const [, before, rawTemplate, , after] = inlineMatch;
        const params: string[] = [];
        const parameterized = rawTemplate.replace(/'?\$\{([^}]+)\}'?/g, (_m, expr) => {
          params.push(expr.trim());
          return `$${params.length}`;
        });
        return {
          category,
          startLine: flaggedLine,
          endLine: flaggedLine,
          replacement: `${before}"${parameterized}", [${params.join(", ")}]${after}`,
        };
      }
      return null;
    }

    case "command-injection": {
      const execMatch = targetLine.match(/^(\s*)(?:const\s+\w+\s*=\s*)?(exec|execSync)\(\s*`([^`]+)`(.*)$/);
      if (!execMatch) return null;

      const [, indent, fnName, rawCmd, rest] = execMatch;
      const replacementFn = fnName === "execSync" ? "execFileSync" : "execFile";

      // Split command into binary and args, preserving ${expr} as unquoted JS expressions
      const tokens = rawCmd.trim().split(/\s+/);
      const bin = tokens[0];
      const args = tokens.slice(1).map((tok) => {
        const interp = tok.match(/^\$\{([^}]+)\}$/);
        return interp ? interp[1].trim() : JSON.stringify(tok);
      });

      const fixedCall = `${indent}${replacementFn}(${JSON.stringify(bin)}, [${args.join(", ")}]${rest}`;

      // Check if execFile/execFileSync is already imported; if not, update child_process import
      let extraPatch: TemplateFixResult["extraPatch"];
      const importLineIdx = lines.findIndex((l) => l.includes("child_process"));
      if (importLineIdx !== -1 && !lines[importLineIdx].includes(replacementFn)) {
        const impLine = lines[importLineIdx];
        if (impLine.includes(`{ ${fnName} }`) || impLine.includes(`{${fnName}}`)) {
          extraPatch = {
            startLine: importLineIdx + 1,
            endLine: importLineIdx + 1,
            replacement: impLine.replace(fnName, replacementFn),
          };
        } else {
          extraPatch = {
            startLine: importLineIdx + 1,
            endLine: importLineIdx + 1,
            replacement: impLine.replace("}", `, ${replacementFn} }`),
          };
        }
      }

      return {
        category,
        startLine: flaggedLine,
        endLine: flaggedLine,
        replacement: fixedCall,
        extraPatch,
      };
    }

    case "xss": {
      // Wrap interpolated expression(s) in escapeHtml(...) and inject helper if missing
      if (!targetLine.includes("${")) return null;
      const fixedLine = targetLine.replace(/\$\{([^}]+)\}/g, (_m, expr) => {
        const trimmed = expr.trim();
        if (trimmed.startsWith("escapeHtml(")) return `\${${trimmed}}`;
        return `\${escapeHtml(${trimmed})}`;
      });

      let extraPatch: TemplateFixResult["extraPatch"];
      if (!source.includes("function escapeHtml")) {
        const routerIdx = lines.findIndex((l) => l.includes("express.Router(") || l.includes("router."));
        const insertLine = routerIdx !== -1 ? routerIdx + 1 : 1;
        const helper = [
          "",
          "function escapeHtml(value) {",
          '  return String(value)',
          '    .replace(/&/g, "&amp;")',
          '    .replace(/</g, "&lt;")',
          '    .replace(/>/g, "&gt;")',
          '    .replace(/"/g, "&quot;")',
          '    .replace(/\'/g, "&#39;");',
          "}",
        ].join("\n");
        extraPatch = {
          startLine: insertLine,
          endLine: insertLine,
          replacement: `${lines[insertLine - 1]}${helper}`,
        };
      }

      return {
        category,
        startLine: flaggedLine,
        endLine: flaggedLine,
        replacement: fixedLine,
        extraPatch,
      };
    }

    case "path-traversal": {
      const pathMatch = targetLine.match(/^(\s*)const\s+(\w+)\s*=\s*path\.(?:join|resolve)\(\s*([^,]+)\s*,\s*([^)]+)\s*\);?\s*$/);
      if (!pathMatch) return null;

      const [, indent, targetVar, baseDirExpr, inputExpr] = pathMatch;
      const resolvedLine = `${indent}const ${targetVar} = path.resolve(${baseDirExpr.trim()}, ${inputExpr.trim()});`;
      const guardLines = [
        resolvedLine,
        `${indent}if (!${targetVar}.startsWith(${baseDirExpr.trim()} + path.sep)) {`,
        `${indent}  return res.status(403).json({ error: "Invalid file path" });`,
        `${indent}}`,
      ].join("\n");

      return {
        category,
        startLine: flaggedLine,
        endLine: flaggedLine,
        replacement: guardLines,
      };
    }

    case "hardcoded-secret": {
      const secretMatch = targetLine.match(/^(\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*)(["'`])[^"'`]+\3\s*;?\s*$/);
      if (!secretMatch) return null;

      const [, prefix, varName] = secretMatch;
      const envName = varName.toUpperCase();
      return {
        category,
        startLine: flaggedLine,
        endLine: flaggedLine,
        replacement: `${prefix}process.env.${envName};`,
        explanationNote: "Rotate this secret; it is exposed in git history.",
      };
    }

    case "weak-crypto": {
      const hashMatch = targetLine.match(
        /^(\s*)const\s+(\w+)\s*=\s*crypto\.createHash\(\s*["'](?:md5|sha1)["']\s*\)\.update\(\s*([^)]+)\s*\)\.digest\([^)]*\);?\s*$/
      );
      if (!hashMatch) return null;

      const [, indent, outVar, inputExpr] = hashMatch;
      const replacement = [
        `${indent}const salt = crypto.randomBytes(16).toString("hex");`,
        `${indent}const ${outVar} = crypto.scryptSync(${inputExpr.trim()}, salt, 64).toString("hex");`,
      ].join("\n");

      return {
        category,
        startLine: flaggedLine,
        endLine: flaggedLine,
        replacement,
      };
    }
  }
}
