import { query } from "../db/client.js";

export interface FailedFixExample {
  category: string;
  badSuggestion: string;
  failingCheck: string;
}

/**
 * Logs a fix suggestion that failed 4-stage validation for future negative-example learning.
 */
export async function recordFailedFix(params: {
  installationId?: number;
  repoId?: number;
  category: string;
  badSuggestion: string;
  failingCheck: string;
}): Promise<void> {
  if (!params.installationId) {
    return;
  }

  try {
    await query(
      `INSERT INTO failed_fixes (installation_id, repo_id, category, bad_suggestion, failing_check)
       VALUES ($1, $2, $3, $4, $5);`,
      [
        params.installationId,
        params.repoId || 0,
        params.category,
        params.badSuggestion.slice(0, 1500),
        params.failingCheck,
      ]
    );
  } catch (err: any) {
    console.warn(`[WARN] [FAILED_FIXES] Could not record failed fix: ${err?.message || err}`);
  }
}

/**
 * Retrieves up to 3 most recent failed fix examples for this installation/category
 * to inject into future LLM prompts as "do not do this" examples.
 */
export async function getRecentFailedFixes(
  installationId?: number,
  category?: string,
  limit: number = 3
): Promise<FailedFixExample[]> {
  if (!installationId) {
    return [];
  }

  try {
    const sql = category
      ? `SELECT category, bad_suggestion, failing_check
         FROM failed_fixes
         WHERE installation_id = $1 AND category = $2
         ORDER BY created_at DESC
         LIMIT $3;`
      : `SELECT category, bad_suggestion, failing_check
         FROM failed_fixes
         WHERE installation_id = $1
         ORDER BY created_at DESC
         LIMIT $2;`;

    const params = category ? [installationId, category, limit] : [installationId, limit];
    const res = await query(sql, params);

    return res.rows.map((r) => ({
      category: r.category,
      badSuggestion: r.bad_suggestion,
      failingCheck: r.failing_check,
    }));
  } catch {
    return [];
  }
}

/**
 * Formats failed fix examples for injection into LLM prompts.
 */
export function formatFailedFixesForPrompt(examples: FailedFixExample[]): string {
  if (!examples || examples.length === 0) {
    return "";
  }

  const lines = examples.map(
    (ex, idx) =>
      `${idx + 1}. [${ex.category}] FAILED CHECK (${ex.failingCheck}):\n\`\`\`\n${ex.badSuggestion.slice(0, 300)}\n\`\`\``
  );

  return `### DO NOT DO THIS (Previously Rejected Broken Fixes):\n${lines.join("\n")}`;
}
