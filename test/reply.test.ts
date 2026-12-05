import { describe, it, expect, vi } from "vitest";
import { replyToReviewQuestion } from "../src/review/reply.js";

describe("Interactive PR Question Replies", () => {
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
});
