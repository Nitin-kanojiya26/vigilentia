import { describe, it, expect, vi, beforeEach } from "vitest";

const generateContentMock = vi.fn();

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: generateContentMock,
    };
  },
}));

import { replyToReviewQuestion } from "../src/review/reply.js";

describe("Interactive PR Question Replies & /fix Auto-Commit", () => {
  beforeEach(() => {
    generateContentMock.mockReset();
  });

  it("skips comments that are not replies (no inReplyToId)", async () => {
    const listReviewComments = vi.fn();
    const octokit = {
      rest: { pulls: { listReviewComments, createReplyForReviewComment: vi.fn() } },
    } as any;

    const replied = await replyToReviewQuestion(octokit, {
      owner: "acme",
      repo: "app",
      pullNumber: 1,
      commentId: 101,
      inReplyToId: null,
      commentBody: "Why is this here?",
    });

    expect(replied).toBe(false);
    expect(listReviewComments).not.toHaveBeenCalled();
  });

  it("ignores replies in human-only threads where the bot did not participate", async () => {
    const createReplyForReviewComment = vi.fn();
    const octokit = {
      rest: {
        pulls: {
          listReviewComments: vi.fn().mockResolvedValue({
            data: [
              { id: 10, user: { type: "User", login: "alice" }, body: "Nice refactor" },
              { id: 11, in_reply_to_id: 10, user: { type: "User", login: "bob" }, body: "Thanks!" },
            ],
          }),
          createReplyForReviewComment,
        },
      },
    } as any;

    const replied = await replyToReviewQuestion(octokit, {
      owner: "acme",
      repo: "app",
      pullNumber: 1,
      commentId: 11,
      inReplyToId: 10,
      commentBody: "Thanks!",
    });

    expect(replied).toBe(false);
    expect(createReplyForReviewComment).not.toHaveBeenCalled();
  });

  it("replies with a suggestion/answer without pushing a commit for normal questions", async () => {
    generateContentMock.mockResolvedValue({
      text: "You can parameterize the query like this:\n```suggestion\ndb.query('SELECT * FROM users WHERE id = $1', [id]);\n```",
    });

    const createReplyForReviewComment = vi.fn().mockResolvedValue({});
    const createOrUpdateFileContents = vi.fn();
    const octokit = {
      rest: {
        pulls: {
          listReviewComments: vi.fn().mockResolvedValue({
            data: [
              { id: 20, user: { type: "Bot", login: "vigilentia[bot]" }, body: "SQL injection risk" },
            ],
          }),
          createReplyForReviewComment,
        },
        repos: {
          createOrUpdateFileContents,
        },
      },
    } as any;

    const replied = await replyToReviewQuestion(
      octokit,
      {
        owner: "acme",
        repo: "app",
        pullNumber: 2,
        commentId: 21,
        inReplyToId: 20,
        commentBody: "How should I improve this?",
        path: "src/db.ts",
      },
      undefined,
      "test-api-key"
    );

    expect(replied).toBe(true);
    expect(createReplyForReviewComment).toHaveBeenCalledTimes(1);
    expect(createOrUpdateFileContents).not.toHaveBeenCalled();
  });

  it("commits a fix directly to the PR branch when developer replies /fix", async () => {
    generateContentMock.mockResolvedValue({
      text: "const res = await db.query('SELECT * FROM users WHERE id = $1', [id]);",
    });

    const createReplyForReviewComment = vi.fn().mockResolvedValue({});
    const createOrUpdateFileContents = vi.fn().mockResolvedValue({
      data: { commit: { sha: "abc1234567890" } },
    });

    const octokit = {
      rest: {
        pulls: {
          listReviewComments: vi.fn().mockResolvedValue({
            data: [
              { id: 30, user: { type: "Bot", login: "vigilentia[bot]" }, body: "SQL injection risk" },
            ],
          }),
          get: vi.fn().mockResolvedValue({ data: { head: { ref: "feat/sql" } } }),
          createReplyForReviewComment,
        },
        repos: {
          getContent: vi.fn().mockResolvedValue({
            data: {
              sha: "file-sha-1",
              content: Buffer.from("const res = await db.query('SELECT * FROM users WHERE id = ' + id);").toString("base64"),
            },
          }),
          createOrUpdateFileContents,
        },
      },
    } as any;

    const replied = await replyToReviewQuestion(
      octokit,
      {
        owner: "acme",
        repo: "app",
        pullNumber: 3,
        commentId: 31,
        inReplyToId: 30,
        commentBody: "/fix",
        path: "src/db.ts",
      },
      undefined,
      "test-api-key"
    );

    expect(replied).toBe(true);
    expect(createOrUpdateFileContents).toHaveBeenCalledTimes(1);
    expect(createReplyForReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("abc1234"),
      })
    );
  });
});
