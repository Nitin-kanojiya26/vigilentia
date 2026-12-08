import path from "node:path";
import type { OctokitInstance, Logger } from "../review/reviewPR.js";
import { indexFileSymbols, isSupportedJsTsFile, type FileSymbolIndex } from "./parser.js";
import { getCachedFileSymbols, upsertFileSymbols, getIndexStats } from "./store.js";

export const MAX_CONTEXT_FILES = 10;
export const MAX_CONTEXT_TOKENS = 30_000;
const CHARS_PER_TOKEN = 4;

export interface PrFixContext {
  enabled: boolean;
  failed?: boolean;
  fileContents: Map<string, string>;
  symbolIndex: Map<string, FileSymbolIndex>;
  treeBlobShas: Map<string, string>;
  cacheHits: number;
  blobsFetched: number;
  estimatedTokens: number;
  durationMs: number;
}

export function isIndexEnabled(): boolean {
  return process.env.INDEX_ENABLED !== "false";
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Resolves a relative JS/TS import specifier (e.g. "./db", "../utils/hash.js")
 * against the repository's known file paths from the Git tree.
 */
export function resolveImportPath(
  fromFile: string,
  importSource: string,
  knownPaths: Set<string>
): string | null {
  if (!importSource || (!importSource.startsWith("./") && !importSource.startsWith("../"))) {
    return null;
  }

  const baseDir = path.posix.dirname(fromFile);
  const rawJoined = path.posix.normalize(path.posix.join(baseDir, importSource));

  const candidates = [
    rawJoined,
    rawJoined.replace(/\.js$/, ".ts"),
    rawJoined.replace(/\.js$/, ".tsx"),
    `${rawJoined}.ts`,
    `${rawJoined}.tsx`,
    `${rawJoined}.js`,
    `${rawJoined}.jsx`,
    `${rawJoined}/index.ts`,
    `${rawJoined}/index.js`,
  ];

  for (const candidate of candidates) {
    if (knownPaths.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function fetchBlobText(
  octokit: OctokitInstance,
  owner: string,
  repo: string,
  blobSha: string,
  filePath: string,
  headSha: string
): Promise<string | null> {
  try {
    if (blobSha && (octokit.rest as any)?.git?.getBlob) {
      const { data } = await octokit.rest.git.getBlob({
        owner,
        repo,
        file_sha: blobSha,
      });
      if (data?.content) {
        return Buffer.from(data.content, "base64").toString("utf8");
      }
    }
  } catch {
    // Fallback to repos.getContent
  }

  try {
    const { data } = (await octokit.rest.repos.getContent({
      owner,
      repo,
      path: filePath,
      ref: headSha,
    })) as any;
    if (data?.content) {
      return Buffer.from(data.content, "base64").toString("utf8");
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Builds an on-demand, tenant-scoped symbol index & in-memory file context for a PR:
 * - Fetches tree SHAs via Git Trees API (no full-repo index).
 * - Indexes only changed JS/TS files + 1-hop direct imports (2-hop if within cap).
 * - Uses blob SHA cache in PostgreSQL; fetches only uncached blobs or needed sources.
 * - Enforces hard cap of 10 files / ~30k tokens.
 */
export async function buildPrFixContext(
  octokit: OctokitInstance,
  params: {
    owner: string;
    repo: string;
    headSha: string;
    changedFiles: string[];
    installationId?: number;
    repoId?: number;
  },
  log: Logger = console
): Promise<PrFixContext> {
  const startTime = Date.now();
  const emptyContext = (enabled: boolean, failed = false): PrFixContext => ({
    enabled,
    failed,
    fileContents: new Map(),
    symbolIndex: new Map(),
    treeBlobShas: new Map(),
    cacheHits: 0,
    blobsFetched: 0,
    estimatedTokens: 0,
    durationMs: Date.now() - startTime,
  });

  if (!isIndexEnabled()) {
    log.info("[INDEXER] INDEX_ENABLED=false; skipping symbol indexing.");
    return emptyContext(false, false);
  }

  const jsChangedFiles = params.changedFiles.filter(isSupportedJsTsFile);
  if (jsChangedFiles.length === 0) {
    return emptyContext(true, false);
  }

  try {
    // 1. Fetch repository tree SHAs (single API call)
    const treeBlobShas = new Map<string, string>();
    const knownPaths = new Set<string>();

    if ((octokit.rest as any)?.git?.getTree) {
      const { data: treeData } = await octokit.rest.git.getTree({
        owner: params.owner,
        repo: params.repo,
        tree_sha: params.headSha,
        recursive: "1",
      });
      for (const item of treeData.tree || []) {
        if (item.type === "blob" && item.path && item.sha && isSupportedJsTsFile(item.path)) {
          treeBlobShas.set(item.path, item.sha);
          knownPaths.add(item.path);
        }
      }
    }

    for (const f of jsChangedFiles) {
      knownPaths.add(f);
    }

    const fileContents = new Map<string, string>();
    const symbolIndex = new Map<string, FileSymbolIndex>();
    const toUpsert: Array<{ path: string; blobSha: string; symbols: FileSymbolIndex }> = [];
    let cacheHits = 0;
    let blobsFetched = 0;
    let estimatedTokens = 0;

    const loadFiles = async (targetPaths: string[], needSource: boolean) => {
      const unvisited = targetPaths.filter(
        (p) => !symbolIndex.has(p) && symbolIndex.size < MAX_CONTEXT_FILES
      );
      if (unvisited.length === 0) return;

      const cached =
        params.installationId && params.repoId
          ? await getCachedFileSymbols(params.installationId, params.repoId, unvisited)
          : new Map();

      for (const filePath of unvisited) {
        if (symbolIndex.size >= MAX_CONTEXT_FILES || estimatedTokens >= MAX_CONTEXT_TOKENS) {
          break;
        }

        const liveSha = treeBlobShas.get(filePath) || "";
        const cachedEntry = cached.get(filePath);

        if (cachedEntry && liveSha && cachedEntry.blobSha === liveSha && !needSource) {
          symbolIndex.set(filePath, cachedEntry.symbols);
          cacheHits++;
          continue;
        }

        const source = await fetchBlobText(
          octokit,
          params.owner,
          params.repo,
          liveSha,
          filePath,
          params.headSha
        );
        if (source === null) continue;
        blobsFetched++;

        const fileTokens = estimateTokens(source);
        if (estimatedTokens + fileTokens > MAX_CONTEXT_TOKENS && fileContents.size > 0) {
          break;
        }

        if (needSource || fileContents.size < MAX_CONTEXT_FILES) {
          fileContents.set(filePath, source);
          estimatedTokens += fileTokens;
        }

        if (cachedEntry && liveSha && cachedEntry.blobSha === liveSha) {
          symbolIndex.set(filePath, cachedEntry.symbols);
          cacheHits++;
        } else {
          const symbols = await indexFileSymbols(filePath, source);
          symbolIndex.set(filePath, symbols);
          if (liveSha) {
            toUpsert.push({ path: filePath, blobSha: liveSha, symbols });
          }
        }
      }
    };

    // 2. Load changed files (source needed for full-file fix generation & validation)
    await loadFiles(jsChangedFiles.slice(0, MAX_CONTEXT_FILES), true);

    // 3. Hop 1: Direct relative imports of changed files
    const hop1Targets: string[] = [];
    for (const filePath of jsChangedFiles) {
      const syms = symbolIndex.get(filePath);
      if (!syms) continue;
      for (const imp of syms.imports) {
        const resolved = resolveImportPath(filePath, imp.source, knownPaths);
        if (resolved && !symbolIndex.has(resolved)) {
          hop1Targets.push(resolved);
        }
      }
    }
    await loadFiles([...new Set(hop1Targets)], false);

    // 4. Hop 2 (only if still under file & token caps)
    if (symbolIndex.size < MAX_CONTEXT_FILES && estimatedTokens < MAX_CONTEXT_TOKENS) {
      const hop2Targets: string[] = [];
      for (const hop1File of hop1Targets) {
        const syms = symbolIndex.get(hop1File);
        if (!syms) continue;
        for (const imp of syms.imports) {
          const resolved = resolveImportPath(hop1File, imp.source, knownPaths);
          if (resolved && !symbolIndex.has(resolved)) {
            hop2Targets.push(resolved);
          }
        }
      }
      if (hop2Targets.length > 0) {
        await loadFiles([...new Set(hop2Targets)], false);
      }
    }

    // 5. Persist newly indexed symbols (metadata only, never source code)
    if (params.installationId && params.repoId && toUpsert.length > 0) {
      await upsertFileSymbols(params.installationId, params.repoId, toUpsert);
    }

    const durationMs = Date.now() - startTime;
    const stats =
      params.installationId && params.repoId
        ? await getIndexStats(params.installationId, params.repoId)
        : { rowCount: symbolIndex.size, totalBytes: 0 };

    log.info(
      `[INDEXER] Context built in ${durationMs}ms (files=${symbolIndex.size}, cacheHits=${cacheHits}, blobsFetched=${blobsFetched}, estTokens=${estimatedTokens}, dbRows=${stats.rowCount}, dbBytes=${stats.totalBytes})`
    );

    return {
      enabled: true,
      failed: false,
      fileContents,
      symbolIndex,
      treeBlobShas,
      cacheHits,
      blobsFetched,
      estimatedTokens,
      durationMs,
    };
  } catch (err: any) {
    log.warn(`[WARN] [INDEXER] Indexing failed (${err?.message || err}); falling back to explanation-only mode.`);
    return emptyContext(true, true);
  }
}

export const MAX_FULL_REPO_GRAPH_FILES = 150;

export interface RepoGraphResult {
  repo: string;
  nodes: Array<{
    id: string;
    label: string;
    functions: string[];
    functionDetails?: Array<{ name: string; start: number; end: number }>;
    exports: string[];
    importsCount: number;
    callsCount: number;
  }>;
  edges: Array<{
    from: string;
    to: string;
    uncertain?: boolean;
  }>;
  cacheHits: number;
  blobsFetched: number;
  truncated: boolean;
}

/**
 * On-demand full-repository symbol & import graph builder (triggered only when user clicks "Show Repo Graph").
 * Uses Git Trees API + blob SHA cache so only uncached JS/TS files are fetched and parsed.
 */
export async function buildFullRepoGraph(
  octokit: OctokitInstance,
  params: {
    owner: string;
    repo: string;
    installationId: number;
  }
): Promise<RepoGraphResult> {
  const { owner, repo, installationId } = params;
  const { data: repoMeta } = await octokit.rest.repos.get({ owner, repo });
  const repoId = Number(repoMeta.id);
  const branch = repoMeta.default_branch || "main";

  const { data: treeData } = await octokit.rest.git.getTree({
    owner,
    repo,
    tree_sha: branch,
    recursive: "1",
  });

  const allJsFiles = (treeData.tree || [])
    .filter((item: any) => item.type === "blob" && item.path && item.sha && isSupportedJsTsFile(item.path))
    .map((item: any) => ({ path: String(item.path), sha: String(item.sha) }));

  const truncated = allJsFiles.length > MAX_FULL_REPO_GRAPH_FILES;
  const targetFiles = allJsFiles.slice(0, MAX_FULL_REPO_GRAPH_FILES);
  const targetPaths = targetFiles.map((f) => f.path);
  const knownPaths = new Set<string>(targetPaths);

  const cached = await getCachedFileSymbols(installationId, repoId, targetPaths);
  const symbolMap = new Map<string, FileSymbolIndex>();
  const toUpsert: Array<{ path: string; blobSha: string; symbols: FileSymbolIndex }> = [];
  let cacheHits = 0;
  let blobsFetched = 0;

  for (const file of targetFiles) {
    const cachedEntry = cached.get(file.path);
    if (cachedEntry && cachedEntry.blobSha === file.sha) {
      symbolMap.set(file.path, cachedEntry.symbols);
      cacheHits++;
      continue;
    }

    const source = await fetchBlobText(octokit, owner, repo, file.sha, file.path, branch);
    if (source === null) continue;
    blobsFetched++;

    const symbols = await indexFileSymbols(file.path, source);
    symbolMap.set(file.path, symbols);
    toUpsert.push({ path: file.path, blobSha: file.sha, symbols });
  }

  if (toUpsert.length > 0) {
    await upsertFileSymbols(installationId, repoId, toUpsert);
  }

  const nodes: RepoGraphResult["nodes"] = [];
  const edges: RepoGraphResult["edges"] = [];

  for (const [filePath, syms] of symbolMap.entries()) {
    nodes.push({
      id: filePath,
      label: filePath.split("/").pop() || filePath,
      functions: syms.functions.map((f) => f.name),
      functionDetails: syms.functions,
      exports: syms.exports.map((e) => e.name),
      importsCount: syms.imports.length,
      callsCount: syms.calls.length,
    });

    for (const imp of syms.imports) {
      const resolved = resolveImportPath(filePath, imp.source, knownPaths);
      if (resolved) {
        edges.push({ from: filePath, to: resolved, uncertain: Boolean(imp.uncertain) });
      }
    }
  }

  return {
    repo: `${owner}/${repo}`,
    nodes,
    edges,
    cacheHits,
    blobsFetched,
    truncated,
  };
}
