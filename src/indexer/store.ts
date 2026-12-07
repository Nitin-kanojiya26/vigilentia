import { query } from "../db/client.js";
import type { FileSymbolIndex } from "./parser.js";

export interface CachedFileEntry {
  path: string;
  blobSha: string;
  symbols: FileSymbolIndex;
}

/**
 * Fetches cached symbol index entries for a tenant + repo, keyed by file path.
 * Never returns source code — only lightweight symbol metadata.
 */
export async function getCachedFileSymbols(
  installationId: number,
  repoId: number,
  paths: string[]
): Promise<Map<string, CachedFileEntry>> {
  const result = new Map<string, CachedFileEntry>();
  if (!installationId || !repoId || paths.length === 0) {
    return result;
  }

  try {
    const res = await query(
      `SELECT path, blob_sha, symbols
       FROM file_index
       WHERE installation_id = $1 AND repo_id = $2 AND path = ANY($3::text[]);`,
      [installationId, repoId, paths]
    );

    for (const row of res.rows) {
      const symbols: FileSymbolIndex =
        typeof row.symbols === "string" ? JSON.parse(row.symbols) : row.symbols;
      result.set(row.path, {
        path: row.path,
        blobSha: row.blob_sha,
        symbols,
      });
    }
  } catch (err: any) {
    console.warn(`[WARN] [INDEXER] Failed reading file_index cache: ${err?.message || err}`);
  }

  return result;
}

/**
 * Upserts per-file symbol metadata into file_index scoped by (installation_id, repo_id, path).
 */
export async function upsertFileSymbols(
  installationId: number,
  repoId: number,
  entries: CachedFileEntry[]
): Promise<void> {
  if (!installationId || !repoId || entries.length === 0) {
    return;
  }

  try {
    for (const entry of entries) {
      await query(
        `INSERT INTO file_index (installation_id, repo_id, path, blob_sha, symbols, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT (installation_id, repo_id, path) DO UPDATE
         SET blob_sha = EXCLUDED.blob_sha,
             symbols = EXCLUDED.symbols,
             updated_at = CURRENT_TIMESTAMP;`,
        [installationId, repoId, entry.path, entry.blobSha, JSON.stringify(entry.symbols)]
      );
    }
  } catch (err: any) {
    console.warn(`[WARN] [INDEXER] Failed upserting file_index: ${err?.message || err}`);
  }
}

/**
 * Returns row count and approximate JSONB byte size for the tenant+repo index.
 */
export async function getIndexStats(
  installationId: number,
  repoId: number
): Promise<{ rowCount: number; totalBytes: number }> {
  if (!installationId || !repoId) {
    return { rowCount: 0, totalBytes: 0 };
  }

  try {
    const res = await query(
      `SELECT COUNT(*)::int AS row_count,
              COALESCE(SUM(pg_column_size(symbols)), 0)::bigint AS total_bytes
       FROM file_index
       WHERE installation_id = $1 AND repo_id = $2;`,
      [installationId, repoId]
    );
    return {
      rowCount: Number(res.rows[0]?.row_count) || 0,
      totalBytes: Number(res.rows[0]?.total_bytes) || 0,
    };
  } catch {
    return { rowCount: 0, totalBytes: 0 };
  }
}
