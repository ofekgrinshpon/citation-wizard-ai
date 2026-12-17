import { describe, it, expect, vi } from "vitest";
import { retryableTurn } from "@/components/research-chat/ResearchConversationPanel";
import { chatMimeType, resumeClarification, startResearchForMessage, type MessageRow, type JobState } from "@/lib/researchConversation";
import { invokeFunction } from "@/lib/functionError";

vi.mock("@/lib/functionError", () => ({
  invokeFunction: vi.fn(async () => ({ data: { job_id: "job" }, errorInfo: null })),
}));

const userMessage: MessageRow = {
  role: "user", id: "stable", conversation_id: "chat", kind: "text", content: "הודעה",
  metadata: { request_version: 1 }, attachments: null, footnotes: null, job_id: null,
  used_sources: null, created_at: "2026-12-17T12:00:00Z",
};
const request = { conversationId: "chat", message: userMessage, projectId: null, attachments: [] };
const job = { status: "running", id: "job", trigger_message_id: userMessage.id } as JobState;

describe("conversation delivery", () => {
  it("reuses one persisted request id for transport retries", async () => {
    await startResearchForMessage(request);
    await startResearchForMessage(request);
    for (const call of vi.mocked(invokeFunction).mock.calls.slice(-2)) {
      expect(call[1]).toMatchObject({ trigger_message_id: "stable", client_request_id: "stable" });
    }
    expect(retryableTurn([userMessage], null)).toEqual(userMessage);
    expect(retryableTurn([userMessage], job)).toBeNull();
    expect(retryableTurn([userMessage], { ...job, status: "done" })).toBeNull();
    expect(retryableTurn([{ ...userMessage, metadata: null }], null)).toBeNull();
  });
  it("binds a DOCX clarification to the original pause and the new user message", async () => {
    const file = { file_name: "a.DOCX", storage_path: "me/research/x/a.docx", size: 300, mime_type: chatMimeType("a.DOCX") };
    expect(file.mime_type).toContain("wordprocessingml");
    const reply = { ...userMessage, metadata: { ...userMessage.metadata, job_id: "job", clarification_message_id: "pause" } };
    await resumeClarification(job.id, reply, "pause", [file]);
    expect(vi.mocked(invokeFunction).mock.calls.at(-1)?.[1]).toMatchObject({
      job_id: "job", action: "answer_clarification", clarification_message_id: "pause",
      trigger_message_id: "stable", attachments: [file],
    });
    expect(retryableTurn([reply], { ...job, status: "awaiting_user" })).toEqual(reply);
    expect(retryableTurn([reply], { ...job, status: "done" })).toBeNull();
  });
  it("omits the pause token for a pre-upgrade clarification", async () => {
    await resumeClarification(job.id, userMessage, null, []);
    expect(vi.mocked(invokeFunction).mock.calls.at(-1)?.[1]).toEqual({
      action: "answer_clarification", job_id: job.id, user_message: userMessage.content,
      trigger_message_id: userMessage.id, client_request_id: userMessage.id, attachments: [],
    });
  });
});
