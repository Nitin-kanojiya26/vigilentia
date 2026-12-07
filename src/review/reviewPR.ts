import { Context } from "probot";
import { getCommentableLines, numberedDiff } from "./diff.js";
import { shouldReviewFile, filterDuplicateComments, isBotReviewComment } from "./filters.js";
import { generateReview, generateFullFileFix, ReviewComment } from "./llm.js";
import { retrieveRules, formatRulesForPrompt } from "./rag.js";
import { recordReviewResult, determineRuleTitle } from "./persistence.js";
import { autoResolveOutdatedComments } from "./outcomes.js";
import { buildPrFixContext } from "../indexer/context.js";
import { generateTemplateFix, normalizeCategory } from "./templates.js";
import { validateFixPatch } from "./validator.js";
import {
  recordFailedFix,
  getRecentFailedFixes,
  formatFailedFixesForPrompt,
} from "./failedFixes.js";

export type OctokitInstance = Context["octokit"];

export const MAX_FILES_PER_PR = 25;
export const MAX_TOTAL_DIFF_CHARS = 100_000;

export interface ReviewParams {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha?: string;
  installationId?: number;
  repoId?: number;
  isStale?: () => Promise<boolean>;
}

export interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string, ...args: unknown[]) => void;
  debug?: (msg: string) => void;
}

const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * Normalizes file paths so "calc.js", "./calc.js", and "/calc.js" match reliably.
 */
function normalizePath(filePath: string): string {
  return filePath.replace(/^\.?\//, "").trim();
}

export async function reviewPullRequest(
  octokit: OctokitInstance,
  params: ReviewParams,
  log: Logger = console,
  customApiKey?: string
) {
  const { owner, repo, pullNumber, headSha, baseSha, installationId } = params;
  const startTime = Date.now();

  log.info(`Starting review for ${owner}/${repo}#${pullNumber} at commit ${headSha.slice(0, 7)}`);

  // Start GitHub Check Run (non-fatal if Checks permission is not enabled)
  let checkRunId: number | null = null;
  try {
    const checksApi = (octokit.rest as any)?.checks;
    if (checksApi?.create) {
      const { data: checkRun } = await checksApi.create({
        owner,
        repo,
        name: "Vigilentia AI Review",
        head_sha: headSha,
        status: "in_progress",
        started_at: new Date().toISOString(),
      });
      checkRunId = checkRun?.id || null;
    }
  } catch {
    // Non-fatal: Checks: Read & write may not be enabled on older installations
  }

  async function completeCheckRun(
    conclusion: "success" | "neutral",
    title: string,
    summary: string
  ) {
    if (!checkRunId) return;
    try {
      const checksApi = (octokit.rest as any)?.checks;
      await checksApi?.update?.({
        owner,
        repo,
        check_run_id: checkRunId,
        status: "completed",
        conclusion,
        completed_at: new Date().toISOString(),
        output: { title, summary },
      });
    } catch {
      // Ignore non-fatal check-run update failures
    }
  }

  try {
    // 1. Fetch changed files from GitHub (incremental diff on synchronize, full PR diff on open)
    let files: any[] = [];
    let fetchedIncremental = false;
    if (baseSha) {
      try {
        const { data: comparison } = await octokit.rest.repos.compareCommits({
          owner,
          repo,
          base: baseSha,
          head: headSha,
        });
        files = comparison.files || [];
        fetchedIncremental = true;
        log.info(
          `Fetched ${files.length} incremental file(s) for ${baseSha.slice(0, 7)}..${headSha.slice(0, 7)} on PR #${pullNumber}`
        );
      } catch (compareErr: any) {
        log.warn(
          `[WARN] Incremental compareCommits failed (${compareErr?.message || compareErr}). Falling back to full PR file list.`
        );
      }
    }

    if (!fetchedIncremental) {
      const { data } = await octokit.rest.pulls.listFiles({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
      });
      files = data;
      log.info(`Fetched ${files.length} file(s) from PR #${pullNumber}`);
    }

    // 2. Fetch existing PR comments upfront for outdated cleanup + duplicate prevention
    let existingComments: any[] = [];
    try {
      const { data } = await octokit.rest.pulls.listReviewComments({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
      });
      existingComments = data;
    } catch (err: any) {
      log.warn(`[WARN] Could not fetch existing PR comments: ${err?.message || err}`);
    }

    // Auto-resolve outdated comments in DB and delete solved bot comments from GitHub
    if (existingComments.length > 0) {
      try {
        const autoResolvedCount = await autoResolveOutdatedComments(
          `${owner}/${repo}`,
          pullNumber,
          existingComments
        );
        if (autoResolvedCount > 0) {
          log.info(
            `[OUTCOMES] Automatically marked ${autoResolvedCount} outdated comment(s) as 'fixed' on ${owner}/${repo}#${pullNumber} because buggy code was deleted/modified.`
          );
        }
      } catch (err: any) {
        log.warn(`[WARN] Failed to auto-resolve outdated comments: ${err?.message || err}`);
      }

      const solvedBotComments = existingComments.filter(
        (gc) =>
          (gc.line === null || gc.line === undefined) &&
          gc.user?.type === "Bot" &&
          gc.id
      );

      for (const solved of solvedBotComments) {
        try {
          await octokit.rest.pulls.deleteReviewComment({
            owner,
            repo,
            comment_id: Number(solved.id),
          });
          log.info(
            `[CLEANUP] Deleted solved bot review comment #${solved.id} on ${owner}/${repo}#${pullNumber}.`
          );
        } catch (delErr: any) {
          log.warn(
            `[WARN] Could not delete solved bot comment #${solved.id}: ${delErr?.message || delErr}`
          );
        }
      }
    }

    // 2. Filter files and build diffs
    const diffsToReview: { filename: string; diff: string }[] = [];
    const commentableLinesMap = new Map<string, Set<number>>();

    for (const file of files) {
      if (diffsToReview.length >= MAX_FILES_PER_PR) {
        log.warn(
          `[WARN] Reached maximum review cap of ${MAX_FILES_PER_PR} files for PR #${pullNumber}. Skipping remaining files.`
        );
        break;
      }

      const filterResult = shouldReviewFile(file);
      if (!filterResult.review) {
        log.info(`Skipping file "${file.filename}": ${filterResult.reason}`);
        continue;
      }

      const normalizedFilename = normalizePath(file.filename);
      const commentableLines = getCommentableLines(file.patch!);
      commentableLinesMap.set(normalizedFilename, commentableLines);

      const formattedDiff = numberedDiff(file.patch!);
      log.info(`Diff for "${normalizedFilename}":\n${formattedDiff}`);
      log.info(`Legal line numbers for "${normalizedFilename}": [${Array.from(commentableLines).join(", ")}]`);

      diffsToReview.push({ filename: normalizedFilename, diff: formattedDiff });
    }

    if (diffsToReview.length === 0) {
      log.info(`No reviewable code files found in PR #${pullNumber}.`);
      if (installationId) {
        await recordReviewResult({
          installationId,
          repo: `${owner}/${repo}`,
          prNumber: pullNumber,
          headSha,
          status: "completed",
          commentsPosted: 0,
          durationMs: Date.now() - startTime,
        });
      }
      await completeCheckRun(
        "success",
        "No reviewable code changes",
        "Skipped non-code, lockfile, or generated files."
      );
      return;
    }

    // Cap total diff character payload to prevent token overflow
    let totalDiffChars = 0;
    const cappedDiffsToReview: typeof diffsToReview = [];
    for (const d of diffsToReview) {
      if (totalDiffChars + d.diff.length > MAX_TOTAL_DIFF_CHARS && cappedDiffsToReview.length > 0) {
        log.warn(
          `[WARN] Reached maximum diff payload cap (${MAX_TOTAL_DIFF_CHARS} chars). Capping review files for PR #${pullNumber}.`
        );
        break;
      }
      totalDiffChars += d.diff.length;
      cappedDiffsToReview.push(d);
    }

    // 3. Retrieve relevant team style rules via pgvector RAG
    const diffSummary = diffsToReview
      .map((d) => `${d.filename}\n${d.diff}`)
      .join("\n")
      .slice(0, 2000);

    log.info(`Retrieving relevant style rules from pgvector for ${owner}/${repo}...`);
    const retrievedRules = await retrieveRules(diffSummary, 3, params.installationId);
    if (retrievedRules.length > 0) {
      log.info(`Retrieved ${retrievedRules.length} style rule(s): ${retrievedRules.map((r) => r.title).join(", ")}`);
    }
    const rulesPrompt = formatRulesForPrompt(retrievedRules);

    // Build on-demand, blob-SHA-cached symbol context (respects INDEX_ENABLED kill switch)
    const fixContext = await buildPrFixContext(
      octokit,
      {
        owner,
        repo,
        headSha,
        changedFiles: cappedDiffsToReview.map((d) => d.filename),
        installationId,
        repoId: params.repoId,
      },
      log
    );

    // Build list of active bot-flagged lines so Gemini skips repeating them
    const alreadyFlaggedLines: string[] = [];
    for (const c of existingComments) {
      if (isBotReviewComment(c) && c.path && c.line !== null && c.line !== undefined) {
        const cleanPath = normalizePath(c.path);
        alreadyFlaggedLines.push(`${cleanPath}:${c.line}`);
      }
    }

    // 4. Ask Gemini to review the code with style guide awareness
    log.info(`Sending ${cappedDiffsToReview.length} file(s) to Gemini for review...`);
    const rawAiComments = await generateReview(
      cappedDiffsToReview,
      rulesPrompt,
      customApiKey,
      alreadyFlaggedLines
    );
    log.info(`Gemini returned ${rawAiComments.length} suggestion(s).`);

    // 5. Hallucination Defense: Drop comments on lines outside the diff
    const validComments: ReviewComment[] = [];

    for (const comment of rawAiComments) {
      const normalizedCommentFile = normalizePath(comment.file);
      const legalLines = commentableLinesMap.get(normalizedCommentFile);

      if (!legalLines || !legalLines.has(comment.line)) {
        log.warn(
          `[WARN] Dropping hallucinated comment on ${comment.file}:${comment.line} (Line not in diff or file mismatch)`
        );
        continue;
      }
      validComments.push({
        ...comment,
        file: normalizedCommentFile,
      });
    }

    // 5. Sort by severity (high first) and cap at 10 comments
    validComments.sort(
      (a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0)
    );
    const finalComments = validComments.slice(0, 10);

    // 6. Deduplication Defense: Filter out any bot comments already active on those lines
    const newComments = filterDuplicateComments(finalComments, existingComments);

    if (newComments.length === 0) {
      if (finalComments.length > 0) {
        log.info(
          `[INFO] All ${finalComments.length} detected issue(s) were already commented on in previous commits. Skipping redundant review post.`
        );
        await completeCheckRun(
          "success",
          "Review up to date",
          "All detected issues were already flagged on previous commits."
        );
        return;
      }

      // Check if PR was already reviewed previously
      try {
        const { data: existingReviews } = await octokit.rest.pulls.listReviews({
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 10,
        });
        if (existingReviews.length > 0) {
          log.info(`[INFO] PR #${pullNumber} was already reviewed previously. Skipping duplicate approval comment.`);
          await completeCheckRun(
            "success",
            "No new issues found",
            "Checked newly pushed changes. Clean work!"
          );
          return;
        }
      } catch {
        // Continue to post initial approval if listReviews fails
      }

      log.info(`No bugs or code issues found. Posting approval comment.`);
      await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: pullNumber,
        commit_id: headSha,
        event: "COMMENT",
        body: "🤖 **AI Pull Request Review**\n\n✅ Checked changed files. No bugs, security issues, or major style violations found. Clean work!",
      });

      if (installationId) {
        await recordReviewResult({
          installationId,
          repo: `${owner}/${repo}`,
          prNumber: pullNumber,
          headSha,
          status: "completed",
          commentsPosted: 0,
          durationMs: Date.now() - startTime,
        });
      }
      await completeCheckRun(
        "success",
        "No issues found",
        "Checked changed files. No bugs, security issues, or style violations found."
      );
      return;
    }

    // Abort before posting if a newer commit push has superseded this job
    if (params.isStale && (await params.isStale())) {
      log.info(`[QUEUE] Aborting stale review for ${owner}/${repo}#${pullNumber} (${headSha.slice(0, 7)}) before posting.`);
      await completeCheckRun("neutral", "Superseded by newer commit", "A newer push arrived for this PR.");
      return;
    }

    // Build validated comments: deterministic template first, LLM full-file fallback, 4-stage validation
    const githubComments: Array<{
      path: string;
      line: number;
      start_line?: number;
      start_side?: "RIGHT";
      side: "RIGHT";
      body: string;
    }> = [];

    for (const c of newComments) {
      const category = normalizeCategory(c.category || c.comment);
      const fullSource = fixContext.fileContents.get(c.file);
      const legalLines = commentableLinesMap.get(c.file);

      let explanationText = c.comment;
      if (
        category === "hardcoded-secret" &&
        !explanationText.toLowerCase().includes("rotate this secret")
      ) {
        explanationText += " Rotate this secret; it is exposed in git history.";
      }

      // Kill switch / indexing failure / missing full source => explanation-only, never unvalidated suggestion
      if (!fixContext.enabled || fixContext.failed || !fullSource) {
        const fallbackCode = c.suggestion?.replace(/^```[\w]*\n?|```$/g, "").trim();
        const codeBlock = fallbackCode ? `\n\n\`\`\`js\n${fallbackCode}\n\`\`\`` : "";
        githubComments.push({
          path: c.file,
          line: c.line,
          side: "RIGHT",
          body: `**[${c.severity.toUpperCase()}]** ${explanationText}${codeBlock}`,
        });
        continue;
      }

      // 1. Try deterministic template first
      const templateFix = category ? generateTemplateFix(category, fullSource, c.line) : null;
      let startLine = templateFix?.startLine ?? c.startLine ?? c.line;
      let endLine = templateFix?.endLine ?? c.line;
      let replacement = templateFix?.replacement;
      const extraPatch = templateFix?.extraPatch;

      if (templateFix?.explanationNote && !explanationText.includes(templateFix.explanationNote)) {
        explanationText = `${explanationText} ${templateFix.explanationNote}`;
      }

      // 2. LLM full-file fallback if no deterministic template matched
      if (!replacement) {
        const failedExamples = await getRecentFailedFixes(installationId, category || undefined, 3);
        const failedPrompt = formatFailedFixesForPrompt(failedExamples);
        const syms = fixContext.symbolIndex.get(c.file);
        const importsSummary = syms?.imports
          .map((i) => `${i.source}: [${i.names.join(", ")}]`)
          .join("\n");

        const llmFix = await generateFullFileFix({
          filePath: c.file,
          fullSource,
          flaggedLine: c.line,
          issueDescription: explanationText,
          category,
          importsSummary,
          failedExamplesPrompt: failedPrompt,
          apiKeyOverride: customApiKey,
        });

        if (llmFix) {
          startLine = llmFix.startLine;
          endLine = llmFix.endLine;
          replacement = llmFix.replacement;
        } else if (c.suggestion) {
          replacement = c.suggestion.replace(/^```[\w]*\n?|```$/g, "").trim();
        }
      }

      if (!replacement) {
        githubComments.push({
          path: c.file,
          line: c.line,
          side: "RIGHT",
          body: `**[${c.severity.toUpperCase()}]** ${explanationText}`,
        });
        continue;
      }

      // 3. Validate patch in memory across all 4 checks
      const validation = await validateFixPatch({
        filePath: c.file,
        originalSource: fullSource,
        startLine,
        endLine,
        replacement,
        extraPatch,
        category,
      });

      // Check that every line in startLine..endLine is inside the PR diff and no unapplied extraPatch is required
      let rangeInDiff = Boolean(legalLines);
      if (legalLines) {
        for (let ln = startLine; ln <= endLine; ln++) {
          if (!legalLines.has(ln)) {
            rangeInDiff = false;
            break;
          }
        }
      }

      if (!validation.valid || !rangeInDiff || extraPatch) {
        if (!validation.valid) {
          log.warn(
            `[VALIDATOR] Rejected suggestion on ${c.file}:${startLine}-${endLine} (${validation.failingCheck}: ${validation.reason})`
          );
          await recordFailedFix({
            installationId,
            repoId: params.repoId,
            category: category || "general",
            badSuggestion: replacement,
            failingCheck: validation.failingCheck || "unknown",
          });
        }

        const extraSnippet = extraPatch ? `${extraPatch.replacement}\n\n` : "";
        githubComments.push({
          path: c.file,
          line: c.line,
          side: "RIGHT",
          body: `**[${c.severity.toUpperCase()}]** ${explanationText}\n\n\`\`\`js\n${extraSnippet}${replacement}\n\`\`\``,
        });
        continue;
      }

      // Validated single- or multi-line suggestion inside PR diff
      const commentPayload: {
        path: string;
        line: number;
        start_line?: number;
        start_side?: "RIGHT";
        side: "RIGHT";
        body: string;
      } = {
        path: c.file,
        line: endLine,
        side: "RIGHT",
        body: `**[${c.severity.toUpperCase()}]** ${explanationText}\n\n\`\`\`suggestion\n${replacement}\n\`\`\``,
      };

      if (startLine < endLine) {
        commentPayload.start_line = startLine;
        commentPayload.start_side = "RIGHT";
      }

      githubComments.push(commentPayload);
    }

    const { data: createdReview } = await octokit.rest.pulls.createReview({
      owner,
      repo,
      pull_number: pullNumber,
      commit_id: headSha,
      event: "COMMENT",
      body: `🤖 **AI Pull Request Review**\nFound ${newComments.length} recommendation(s) in this pull request:`,
      comments: githubComments,
    });

    log.info(`[SUCCESS] Successfully posted AI review with ${newComments.length} comment(s)!`);

    // Fetch review comments to retrieve GitHub comment IDs
    let reviewCommentsOnGithub: any[] = [];
    if (createdReview?.id) {
      try {
        const { data: commentsList } = await octokit.rest.pulls.listCommentsForReview({
          owner,
          repo,
          pull_number: pullNumber,
          review_id: Number(createdReview.id),
        });
        reviewCommentsOnGithub = commentsList;
      } catch (err: any) {
        log.warn(`[WARN] Could not fetch GitHub comment IDs for review #${createdReview.id}: ${err?.message || err}`);
      }
    }

    if (installationId) {
      const persistedComments = newComments.map((c) => {
        const matched = reviewCommentsOnGithub.find(
          (gc) => gc.path === c.file && gc.line === c.line
        );
        const resolvedRuleTitle = determineRuleTitle(c, retrievedRules);
        return {
          file: c.file,
          line: c.line,
          severity: c.severity,
          comment: c.comment,
          rule_title: resolvedRuleTitle,
          githubCommentId: matched?.id || null,
        };
      });

      await recordReviewResult({
        installationId,
        repo: `${owner}/${repo}`,
        prNumber: pullNumber,
        headSha,
        status: "completed",
        commentsPosted: newComments.length,
        durationMs: Date.now() - startTime,
        comments: persistedComments,
      });
    }

    await completeCheckRun(
      "success",
      `Posted ${newComments.length} review comment(s)`,
      `Vigilentia analyzed ${cappedDiffsToReview.length} file(s) and posted ${newComments.length} recommendation(s).`
    );
  } catch (error: any) {
    log.error(`[ERROR] Review failed for PR #${pullNumber}:`, error);
    await completeCheckRun(
      "neutral",
      "Review encountered an error",
      error?.message || "Unexpected error during PR review."
    );
    if (params.installationId) {
      const isRateLimit =
        String(error?.status) === "429" || String(error?.message).includes("429");
      await recordReviewResult({
        installationId: params.installationId,
        repo: `${owner}/${repo}`,
        prNumber: pullNumber,
        headSha,
        status: isRateLimit ? "rate_limited" : "error",
        commentsPosted: 0,
        error: error?.message || String(error),
        durationMs: Date.now() - startTime,
      });
    }
  }
}
