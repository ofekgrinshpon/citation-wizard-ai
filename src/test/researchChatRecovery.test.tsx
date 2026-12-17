import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ResearchConversationPanel } from "@/components/research-chat/ResearchConversationPanel";
import { researchFailureNotice } from "@/lib/researchPresentation";

const stubs = vi.hoisted(() => ({
  project: { loading: false, currentProject: null as null | { id: string } },
  load: vi.fn(), restore: vi.fn(), run: vi.fn(),
}));
vi.mock("@/hooks/useProjects", () => ({ useProjects: () => stubs.project }));
vi.mock("@/hooks/useCredits", () => ({ useCredits: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/InsufficientCreditsDialog", () => ({ InsufficientCreditsDialog: () => null }));
vi.mock("@/components/research-chat/ResearchConversationSidebar", () => ({ ResearchConversationSidebar: () => null }));
vi.mock("@/components/research-chat/ResearchChatMessage", () => ({
  ResearchChatMessage: ({ message }: { message: { content: string } }) => <div>{message.content}</div>,
}));
vi.mock("@/lib/researchConversation", () => ({
  ACTIVE_JOB_STATUSES: ["queued", "running", "pending"],
  AWAITING_USER: "awaiting_user", trackConversationEvent: vi.fn(),
  loadConversation: stubs.load, restoreAssistantMessage: stubs.restore, startResearchForMessage: stubs.run,
}));

function App() {
  return <MemoryRouter initialEntries={["/app/chat/thread"]}>
    <Routes>
      <Route path="/app/chat/:conversationId" element={<ResearchConversationPanel />} />
      <Route path="/app" element={<div>new chat</div>} />
    </Routes>
  </MemoryRouter>;
}

const question = { id: "q", role: "user", content: "שאלה", metadata: { request_version: 1 } };
const conversation = { id: "thread", project_id: "first" };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  stubs.project = { loading: false, currentProject: null };
});

describe("live research chat recovery", () => {
  it("keeps a deep link opened before project hydration, then resets on an actual switch", async () => {
    stubs.project.loading = true;
    stubs.load.mockResolvedValue({ conversation, messages: [{ ...question, metadata: null }], latestJob: null });
    const view = render(<App />);
    expect(await screen.findByText("שאלה")).toBeInTheDocument();
    stubs.project = { currentProject: { id: "first" }, loading: false };
    view.rerender(<App />);
    expect(screen.getByText("שאלה")).toBeInTheDocument();
    expect(stubs.load).toHaveBeenCalledTimes(1);
    stubs.project.currentProject = { id: "second" };
    view.rerender(<App />);
    expect(await screen.findByText("new chat")).toBeInTheDocument();
  });

  it("restores the timeout notice once on reload without resending the question", async () => {
    stubs.load.mockResolvedValue({
      conversation, messages: [question],
      latestJob: { id: "j", status: "timed_out", trigger_message_id: "q", response_message_id: null },
    });
    render(<App />);
    expect(await screen.findByText(/זמן הבדיקה הסתיים/)).toBeInTheDocument();
    expect(stubs.load).toHaveBeenCalledTimes(2);
    expect(stubs.restore).toHaveBeenCalledTimes(1);
    expect(stubs.restore).toHaveBeenCalledWith("j");
    expect(stubs.run).not.toHaveBeenCalled();
    expect(screen.queryByText("ניסיון חוזר")).not.toBeInTheDocument();
  });

  it("retains the saved timeout explanation when recovery has already completed", async () => {
    stubs.load.mockResolvedValue({
      conversation, messages: [question,
        { role: "assistant", id: "a", job_id: "j", kind: "text", content: "ההודעה מהשרת", metadata: { failed: true } }],
      latestJob: { id: "j", status: "timed_out", trigger_message_id: "q", response_message_id: "a" },
    });
    render(<App />);
    expect(await screen.findByText("ההודעה מהשרת")).toBeInTheDocument();
    expect(stubs.restore).not.toHaveBeenCalled();
    expect(stubs.run).not.toHaveBeenCalled();
  });

  it("explains a daily cap for the matching failed reply only", async () => {
    const failure = { role: "assistant", kind: "text", metadata: { failed: true } };
    stubs.load.mockResolvedValue({
      conversation, messages: [
        { ...failure, id: "other", job_id: "prior", content: "תקלה קודמת" }, question,
        { ...failure, id: "a", job_id: "j", content: "תקלה כללית" },
      ],
      latestJob: {
        id: "j", status: "error", trigger_message_id: "q", response_message_id: "a",
        error: "ordinary_direct_failed:definitive:ordinary_spend_day_cap",
      },
    });
    render(<App />);
    expect(await screen.findByText(/תקציב המחקר היומי/)).toBeInTheDocument();
    expect(screen.getByText("תקלה קודמת")).toBeInTheDocument();
    expect(screen.queryByText("תקלה כללית")).not.toBeInTheDocument();
    expect(stubs.run).not.toHaveBeenCalled();
    expect(researchFailureNotice({ status: "error", error: "ordinary_spend_run_cap" })).toContain("מגבלת העלות לבקשה");
    expect(researchFailureNotice({ status: "error", error: "other_failure" })).toBeNull();
  });
});
