import { Queue } from "bullmq";
import Redis from "ioredis";

export interface ReviewJobData {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha?: string;
  installationId?: number;
  repoId?: number;
}

export interface CommentJobData {
  owner: string;
  repo: string;
  pullNumber: number;
  commentId: number;
  inReplyToId?: number | null;
  commentBody: string;
  diffHunk?: string;
  path?: string;
  installationId?: number;
}

const redisUrl = process.env.REDIS_URL || "redis://localhost:6380";

// Redis connection instance required by BullMQ
export const redisConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
});

redisConnection.on("error", (err: any) => {
  // Prevent unhandled error event crashes when Redis is reconnecting
  if (process.env.NODE_ENV !== "test") {
    console.warn(`[WARN] [Redis] Connection event: ${err?.message || err}`);
  }
});

export const QUEUE_NAME = "pr-reviews";
export const COMMENT_QUEUE_NAME = "pr-comments";

export function buildLatestPrShaKey(owner: string, repo: string, pullNumber: number): string {
  return `pr-latest-sha:${owner.toLowerCase()}:${repo.toLowerCase()}:${pullNumber}`;
}

export const reviewQueue = new Queue<ReviewJobData>(QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 5000,
    },
    removeOnComplete: true,
    removeOnFail: false,
  },
});

export const commentQueue = new Queue<CommentJobData>(COMMENT_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: "exponential",
      delay: 3000,
    },
    removeOnComplete: true,
    removeOnFail: false,
  },
});

