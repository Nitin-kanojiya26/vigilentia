import { Router, Request, Response } from "express";
import { ensureAuthenticated } from "../web/auth.js";
import { getDashboardData } from "./service.js";
import { buildFullRepoGraph, type RepoGraphResult } from "../indexer/context.js";
import { query } from "../db/client.js";

export const dashboardRouter = Router();

/**
 * GET /dashboard
 * Renders the four-panel metrics dashboard strictly scoped to authorized installations.
 */
dashboardRouter.get("/", ensureAuthenticated, async (req: Request, res: Response) => {
  const userInstallations = (req.session.installations || []).map(Number);

  if (userInstallations.length === 0) {
    return res.render("dashboard", {
      title: "Dashboard - GitPR",
      noInstallations: true,
      selectedInstallationId: null,
      installations: [],
      data: {
        commentsPerWeek: [],
        topRules: [],
        outcomeRates: { fixed_count: 0, ignored_count: 0, open_count: 0, fixed_rate: 0, ignored_rate: 0 },
        recentReviews: [],
        hasData: false,
      },
    });
  }

  // Check if a specific installation was requested via query param
  let targetInstallations = userInstallations;
  let selectedInstallationId: number | null = null;

  if (req.query.installation_id) {
    selectedInstallationId = Number(req.query.installation_id);
    // Strict multi-tenant authorization guard
    if (!userInstallations.includes(selectedInstallationId)) {
      return res.status(403).render("dashboard", {
        title: "Access Denied - GitPR",
        noInstallations: false,
        selectedInstallationId: null,
        installations: [],
        data: null,
        error: "Forbidden: You do not have permission to view analytics for this installation.",
      });
    }
    targetInstallations = [selectedInstallationId];
  }

  // Fetch metrics data
  const data = await getDashboardData(targetInstallations);

  // Retrieve installation logins for account switcher
  const allInstRes = await query(
    "SELECT installation_id, account_login FROM installations WHERE installation_id = ANY($1::bigint[])",
    [userInstallations]
  );
  const installationsList =
    allInstRes.rows.length > 0
      ? allInstRes.rows
      : userInstallations.map((id) => ({
          installation_id: id,
          account_login: `Installation #${id}`,
        }));

  res.render("dashboard", {
    title: "Analytics Dashboard - GitPR",
    noInstallations: false,
    selectedInstallationId,
    installations: installationsList,
    data,
    error: null,
  });
});

/**
 * GET /dashboard/graph
 * On-demand full-repository symbol & import graph viewer.
 */
dashboardRouter.get("/graph", ensureAuthenticated, async (req: Request, res: Response) => {
  const userInstallations = (req.session.installations || []).map(Number);

  if (userInstallations.length === 0) {
    return res.render("graph", {
      title: "Repo Graph - Vigilentia",
      repos: [],
      selectedRepo: null,
      selectedInstallationId: null,
      graph: null,
      error: "No GitHub App installations found for your account.",
    });
  }

  let targetInstallations = userInstallations;
  let selectedInstallationId: number | null = null;
  if (req.query.installation_id) {
    selectedInstallationId = Number(req.query.installation_id);
    if (!userInstallations.includes(selectedInstallationId)) {
      return res.status(403).send("Forbidden: You do not have permission to view this installation.");
    }
    targetInstallations = [selectedInstallationId];
  }

  // Fetch distinct repositories associated with the user's authorized installations
  const reposRes = await query(
    `SELECT DISTINCT repo, installation_id
     FROM reviews
     WHERE installation_id = ANY($1::bigint[])
     ORDER BY repo ASC;`,
    [targetInstallations]
  ).catch(() => ({ rows: [] as any[] }));

  const repos: Array<{ repo: string; installation_id: number }> = reposRes.rows.map((r: any) => ({
    repo: String(r.repo),
    installation_id: Number(r.installation_id),
  }));

  const requestedRepo = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
  const selectedEntry =
    repos.find((r) => r.repo === requestedRepo) || repos[0] || null;

  let graph: RepoGraphResult | null = null;
  let error: string | null = null;

  if (selectedEntry) {
    const probotApp = req.app?.locals?.probotApp;
    const [owner, repo] = selectedEntry.repo.split("/");

    if (probotApp?.auth && owner && repo) {
      try {
        const octokit = await probotApp.auth(selectedEntry.installation_id);
        graph = await buildFullRepoGraph(octokit, {
          owner,
          repo,
          installationId: selectedEntry.installation_id,
        });
      } catch (err: any) {
        error = `Could not fetch full repository tree: ${err?.message || err}`;
      }
    } else {
      const fallbackData = await getDashboardData([selectedEntry.installation_id]);
      graph = {
        repo: selectedEntry.repo,
        nodes: fallbackData.symbolGraph?.nodes || [],
        edges: fallbackData.symbolGraph?.edges || [],
        cacheHits: fallbackData.symbolGraph?.nodes.length || 0,
        blobsFetched: 0,
        truncated: false,
      };
    }
  }

  res.render("graph", {
    title: "Repo Graph - Vigilentia",
    repos,
    selectedRepo: selectedEntry?.repo || null,
    selectedInstallationId,
    graph,
    error,
  });
});

