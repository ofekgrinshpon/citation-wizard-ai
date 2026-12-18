import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  loadOwnedConversationContext,
  ownedAttachments,
  postAssistantMessage,
  recoverAssistantMessage,
} from "../../supabase/functions/legal-research-v2/beta/conversation.ts";
import { applyUserReply } from "../../supabase/functions/legal-research-v2/beta/clarification.ts";

const uid = "caller";
const id = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
const thread = id(900);
const jobId = id(902);
const file = (n: number) => ({
  storage_path: `${uid}/research/${id(n)}/0-agreement.pdf`,
  file_name: "agreement.pdf", mime_type: "application/pdf", size: 456,
});
type Row = Record<string, unknown>;

// Minimal PostgREST model for paging and delivery tests. Tracks row filters,
// sort order and the primary key used for concurrent/ambiguous inserts.
function database(messages: Row[] = [], jobs: Row[] = []) {
  const tables: Record<string, Row[]> = {
    research_conversations: [{ id: thread, user_id: uid }],
    research_messages: messages,
    legal_research_jobs: jobs,
  };
  return {
    from(table: string) {
      const rows = tables[table];
      let matches = rows.slice();
      let insert: Row | null = null;
      let update: Row | null = null;
      const sorts: Array<{ key: string; ascending: boolean }> = [];
      return {
        select() { return this; },
        eq(k: string, v: unknown) { matches = matches.filter((r) => r[k] === v); return this; },
        is(k: string, v: unknown) { return this.eq(k, v); },
        not(k: string, op: string, v: unknown) {
          assert.equal(op, "is"); matches = matches.filter((r) => r[k] !== v); return this;
        },
        or(cond: string) {
          if (cond.startsWith("created_at.")) {
            const [,stamp,key] = /^created_at\.lt\.([^,]+),and\(created_at\.eq\.[^,]+,id\.lt\.([a-f\d-]+)\)$/.exec(cond)!;
            matches = matches.filter((r) => String(r.created_at) < stamp ||
              (r.created_at === stamp && String(r.id) < key));
          } else if (cond.includes("output_mode")) {
            matches = matches.filter((r) => (r.metadata as Row)?.output_mode !== "sources");
          } else if (cond.includes("failed")) {
            matches = matches.filter((r) => !(r.metadata as Row)?.failed);
          }
          return this;
        },
        order(key: string, opts: { ascending: boolean }) { sorts.push({ key, ...opts }); return this; },
        limit(n: number) {
          matches.sort((a, b) => {
            for (const { key, ascending } of sorts) {
              const cmp = String(a[key]).localeCompare(String(b[key]));
              if (cmp) return ascending ? cmp : -cmp;
            }
            return 0;
          });
          return { data: matches.slice(0, n) };
        },
        insert(row: Row) { insert = row; return this; },
        update(row: Row) { update = row; return this; },
        maybeSingle() {
          if (insert) {
            const next = insert;
            if (rows.some((r) => r.id === next.id)) return { error: { code: "23505" } };
            rows.push(next);
            return { data: next };
          }
          return { data: matches[0] ?? null };
        },
        then(resolve: (result: object) => unknown) {
          if (update) for (const row of matches) Object.assign(row, update);
          resolve({ count: matches.length });
        },
      };
    },
  };
}

describe("owned conversation memory", () => {
  it("R02 uses an exclusive trigger cursor, recent rows, full previous draft and version keys", async () => {
    const draft = "טיוטה".repeat(2000);
    const rows = Array.from({ length: 211 }, (_, i) => ({
      conversation_id: thread,
      id: id(i), created_at: "2026-12-17T10:00:00.123456+00:00",
      role: i % 2 ? "user" : "assistant", kind: i % 2 ? "text" : "research_answer",
      content: i === 208 ? draft : `message-${i}`,
      attachments: i === 1 || i === 3 ? [file(i)] : null,
    }));
    const result = await loadOwnedConversationContext(database(rows), thread, id(209), uid, "message-209");
    assert.equal(result.error, undefined);
    assert.equal(result.turnIndex, 105);
    assert.match(result.context!, /message-207/);
    assert.doesNotMatch(result.context!, /message-20[9]|message-210/);
    assert.equal(result.previousAnswer?.content, draft);
    assert.ok(result.context!.length < 9500);
    assert.deepEqual(result.previousAttachments, [file(3), file(1)]);
  });

  it("keeps the latest full edit and ignores user-supplied metadata", async () => {
    const draft = "נוסח לעריכה".repeat(900);
    const messages = [
      { id: id(1), role: "assistant", kind: "research_answer", content: "original" },
      { id: id(2), role: "assistant", kind: "text", content: draft, metadata: { task_kind: "edit" } },
      { id: id(3), role: "user", kind: "text", content: "spoof", metadata: { task_kind: "edit" } },
      { id: id(4), role: "user", kind: "text", content: "shorten" },
    ].map((m) => ({ ...m, conversation_id: thread, created_at: "2026-12-17T10:00:00.123456Z" }));
    const result = await loadOwnedConversationContext(database(messages), thread, id(4), uid, "shorten");
    assert.equal(result.previousEdit?.content, draft);
    assert.equal(result.previousAnswer?.content, "original");
  });

  it("rejects wrong user, missing trigger and changed content", async () => {
    const client = database([{ id: id(1), conversation_id: thread, role: "user", content: "test" }]);
    for (const [owner, trigger, text] of [["someone", id(1), "test"], [uid, id(2), "test"], [uid, id(1), "changed"]]) {
      const result = await loadOwnedConversationContext(client, thread, trigger, owner, text);
      assert.ok(result.error);
      assert.equal(result.context, null);
    }
  });

  it("rejects invalid path components, unowned, repeated or oversized uploads", () => {
    assert.deepEqual(ownedAttachments([file(1)], uid), [file(1)]);
    for (const path of ["other/research/path", "caller/research/../other", "caller/research/%2E%2E/path"]) {
      assert.equal(ownedAttachments([{ ...file(1), storage_path: path }], uid), null);
    }
    assert.equal(ownedAttachments([file(1), file(1)], uid), null);
    assert.equal(ownedAttachments([{ ...file(1), size: 9 * 1024 * 1024 }], uid), null);
  });
});

describe("clarifications and retries", () => {
  const paused = { status: "awaiting_user", agent_state: {
    job: { user_id: uid }, clarification_id: id(10),
    intake: { attachments: [file(1)], attachment_owner_id: uid },
    resume: { agent_state: { messages: [], policy: { steps: 4 } } },
  } };
  const input = { row: paused, reply: "הנה הנספח", now: 1, userId: uid, clarificationId: id(10) };

  it("R01 binds pending uploads to the right pause and retains previous versions", () => {
    const d = applyUserReply({ ...input, attachments: [file(2)] });
    if (d.ok === false) throw new Error(d.error);
    assert.equal(d.clarificationId, id(10));
    assert.deepEqual(d.agent_state.resume.pending_attachments, [file(2)]);
    assert.deepEqual(d.agent_state.intake.attachments, [file(1), file(2)]);
    assert.equal(d.agent_state.resume.agent_state.policy.steps, 4);
    assert.equal(applyUserReply({ ...input, clarificationId: id(9) }).ok, false);
    assert.equal(applyUserReply({ ...input, attachments: [{ ...file(3), storage_path: "other/research/path" }] }).ok, false);
  });

  it("replaces only unreadable uploads with unambiguous names", () => {
    const row = { ...paused, agent_state: { ...paused.agent_state, intake: {
      ...paused.agent_state.intake, attachment_manifest: [{ file_name: file(1).file_name, error: "no_text", source_id: "" }],
    } } };
    const d = applyUserReply({ ...input, row, attachments: [file(2)] });
    if (d.ok === false) throw new Error(d.error);
    assert.deepEqual(d.agent_state.intake.attachments, [file(2)]);
    assert.deepEqual(d.agent_state.intake.attachment_manifest, []);
  });

  it("honors no-search replies in the next action and future chapters", () => {
    const plan = { document_scope: "none", public_terms: ["contracts"], external_search: true };
    const row = { ...paused, agent_state: { ...paused.agent_state, intake: {
      ...paused.agent_state.intake, task_plan: plan, paper: { plan },
    } } };
    const d = applyUserReply({ ...input, row, reply: "רק לפי המסמך", attachments: [file(2)] });
    if (d.ok === false) throw new Error(d.error);
    for (const p of [d.agent_state.intake.task_plan, d.agent_state.intake.paper.plan]) {
      assert.deepEqual(p, { document_scope: "full", public_terms: [], external_search: false });
    }
    assert.equal(plan.external_search, true);
    const legacy = applyUserReply({ ...input, reply: "ללא חיפוש" });
    if (legacy.ok === false) throw new Error(legacy.error);
    assert.equal(legacy.agent_state.intake.task_plan.external_search, false);
  });

  it("retains authenticated clarifications for final review without inventing a plan or public search terms", () => {
    const row = { ...paused, agent_state: { ...paused.agent_state, intake: {
      ...paused.agent_state.intake, agent_authored_answer: true,
    } } };
    const d = applyUserReply({ ...input, row, reply: "רק לעניין הצד השני" });
    if (!d.ok) throw new Error(d.error);
    assert.deepEqual(d.agent_state.intake.audit_clarifications, ["רק לעניין הצד השני"]);
    assert.equal(d.agent_state.intake.task_plan, undefined);
    assert.equal(applyUserReply({ ...input, row, userId: "impostor" }).ok, false);
  });

  it("R03 relinks a saved answer even if the first delivery was interrupted", async () => {
    const job = { id: jobId, user_id: uid, conversation_id: thread, response_message_id: null,
      status: "done", result: { pipeline_version: "v2", source_pack: { recommended: [1] }, output_mode: "sources", debug: { private: true } } };
    const messages: Row[] = [];
    const service = database(messages, [job]) as never;
    assert.equal(await recoverAssistantMessage(service, jobId, "other"), null);
    assert.equal(messages.length, 0);
    const first = await recoverAssistantMessage(service, jobId, uid);
    assert.equal(first, jobId);
    job.response_message_id = null;
    assert.equal(await recoverAssistantMessage(service, jobId, uid), first);
    assert.equal(messages.length, 1);
    assert.equal(job.response_message_id, first);
    assert.deepEqual((messages[0].metadata as Row).source_pack, job.result.source_pack);
    assert.ok(!("debug" in (messages[0].metadata as Row)));
  });

  it("keeps one row for concurrent retries and permits later clarifications", async () => {
    const messages: Row[] = [];
    const job = { id: jobId, conversation_id: thread, status: "awaiting_user", result: { clarification_id: id(20) } };
    const service = database(messages, [job]) as never;
    const post = (n: number) => postAssistantMessage(service, jobId, {
      kind: "clarification", content: "באיזה מסמך?", metadata: { clarification_id: id(n) },
    });
    assert.deepEqual(await Promise.all([post(20), post(20)]), [id(20), id(20)]);
    job.result.clarification_id = id(21);
    assert.equal(await post(20), null);
    assert.equal(await post(21), id(21));
    assert.equal(messages.length, 2);
  });

  it("repairs direct edits with the same content and keeps private telemetry out", async () => {
    const messages: Row[] = [];
    const job = { id: jobId, user_id: uid, conversation_id: thread, status: "done", response_message_id: null,
      result: { direct: true, task_kind: "edit", answer: "תוכן ערוך", document_coverage: { documents: [{ reviewed_units: 10 }] },
        telemetry: { router_action: "chat", direct_error: "private" } } };
    const service = database(messages, [job]) as never;
    await Promise.all([1, 2].map(() => recoverAssistantMessage(service, jobId, uid)));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].content, job.result.answer);
    assert.equal((messages[0].metadata as Row).task_kind, "edit");
    assert.deepEqual((messages[0].metadata as Row).document_coverage, job.result.document_coverage);
    assert.doesNotMatch(JSON.stringify(messages), /private/);
  });

  it("keeps a failure notice public and does not retry research", async () => {
    const messages: Row[] = [];
    const job = { id: jobId, user_id: uid, conversation_id: thread, status: "error", response_message_id: null,
      error: "private", result: { pipeline_version: "v2", credits_refunded: true } };
    const service = database(messages, [job]) as never;
    assert.equal(await recoverAssistantMessage(service, jobId, uid), jobId);
    assert.equal(job.status, "error");
    assert.equal((messages[0].metadata as Row).failed, true);
    assert.equal((messages[0].metadata as Row).credits_refunded, true);
    assert.doesNotMatch(JSON.stringify(messages), /private/);
  });
});

