import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { printable, readFixtures, recipes, spec } from './fixtures.mjs';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const production = 'ioktiqcffungtlsmlkcv';
const marker = 'relex-isolated-staging';
const endpoint = '/functions/v1/legal-research-v2';
const table = '/rest/v1/';
class Stop extends Error {}
function check(ok, reason) { if (!ok) throw new Stop(reason); }
function one(rows) {
  check(Array.isArray(rows) && rows.length === 1 && UUID.test(rows[0]?.id), 'unexpected_rows');
  return rows[0];
}

async function connect(env, request) {
  const ref = env.RELEX_STAGING_REF;
  check(/^[a-z0-9]{20}$/.test(ref) && ref !== production, 'stage_ref_required');
  const origin = 'https://' + ref + '.supabase.co';
  const token = env.RELEX_STAGING_ACCESS_TOKEN;
  const key = env.RELEX_STAGING_PUBLISHABLE_KEY;
  check(/^sb_publishable_[\w-]+$/.test(key) && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token), 'test_credentials_required');
  let claims;
  try { claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); }
  catch { throw new Stop('invalid_token'); }
  check(claims?.iss === origin + '/auth/v1' && UUID.test(claims.sub) &&
    claims.role === 'authenticated' && claims.exp > Date.now() / 1000 &&
    claims.app_metadata?.relex_eval === marker, 'dedicated_stage_user_required');

  async function call(path, body) {
    const binary = Buffer.isBuffer(body);
    const response = await request(origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {
        apikey: key, Authorization: 'Bearer ' + token,
        ...(binary ? { 'Content-Type': 'application/pdf', 'x-upsert': 'false' }
          : { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      },
      body: binary ? body : JSON.stringify(body),
    });
    check(response.ok, 'http_' + response.status);
    return response.json();
  }
  // Auth verifies the signature and the current server-managed test-account marker before writes.
  const user = await call('/auth/v1/user');
  check(user.id === claims.sub && user.app_metadata?.relex_eval === marker, 'unverified_stage_user');
  return { userId: user.id, call };
}

async function awaitAnswer(call, conversation, job, trigger, wait) {
  let restored = false, terminalPolls = 0;
  for (let attempt = 0; attempt < 300; ++attempt) {
    if (attempt) await wait(3000);
    const state = one(await call(table + 'legal_research_jobs?id=eq.' + job +
      '&conversation_id=eq.' + conversation + '&select=id,status,response_message_id,trigger_message_id'));
    check(state.id === job && state.trigger_message_id === trigger, 'job_mismatch');
    if (['queued', 'pending', 'running'].includes(state.status)) continue;
    check(['done', 'awaiting_user'].includes(state.status), 'job_failed');
    const replies = await call(table + 'research_messages?conversation_id=eq.' + conversation +
      '&job_id=eq.' + job + '&role=eq.assistant&select=id,kind,content,footnotes,metadata&limit=2');
    const paused = state.status === 'awaiting_user';
    if (!replies.length || (!paused && !state.response_message_id)) {
      check(++terminalPolls <= 6, 'missing_response');
      if (terminalPolls >= 3 && !restored) {
        restored = true;
        await call(endpoint, { action: 'restore_message', job_id: job });
      }
      continue;
    }
    const message = one(replies);
    check(paused ? message.kind === 'clarification'
      : state.response_message_id === message.id && ['text', 'research_answer'].includes(message.kind),
      'response_mismatch');
    check(message.metadata?.trigger_message_id === trigger && !message.metadata.failed &&
      typeof message.content === 'string' && message.content.trim(), 'invalid_response');
    return { message, restored };
  }
  throw new Stop('timeout');
}

// Structural signals for reviewers. Neither a match nor successful delivery certifies an answer.
function signals(id, { message, restored }) {
  const content = message.content;
  const expectedNumbers = { A02: [14, 30], D02: [14], D04: [14, 21] }[id] || [];
  const coverage = message.metadata.document_coverage?.documents;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    kind: message.kind, restored,
    words: content.trim().split(/\s+/u).length,
    footnotes: Array.isArray(message.footnotes) ? message.footnotes.length : 0,
    numeric_anchors_absent: expectedNumbers.filter(n => !content.split(/\D+/).includes(String(n))),
    coverage: Array.isArray(coverage) ? coverage.map(d => ({
      reviewed: count(d.reviewed_units), total: count(d.total_units),
      complete: d.complete === true,
    })) : null,
    reported_gaps: Array.isArray(message.metadata.gaps) ? message.metadata.gaps.length : null,
  };
}

export async function run(args, env = process.env, request = fetch, wait = sleep) {
  const [flag, id] = args;
  const started = Date.now();
  const scenario = spec.cases.find(c => c.id === id);
  const runId = randomUUID();
  const ref = { version: spec.version, id: scenario?.id ?? null, run: runId };
  try {
    check(flag === '--staging' && args.length === 2 && scenario, 'select_one_staging_case');
    if (!recipes.has(id)) return { ...ref, status: 'skipped', reason: 'manual_only' };
    if (id === 'D02' && !UUID.test(env.RELEX_D01_RUN)) {
      return { ...ref, status: 'skipped', reason: 'prior_d01_run_required' };
    }
    check(env.RELEX_STAGING_CONFIRM === id + ':mock-providers:no-billing', 'confirm_isolation_and_setup');
    const files = readFixtures(id, env.RELEX_STAGING_FIXTURES);
    if (!files) return { ...ref, status: 'skipped', reason: 'pdf_fixture_required' };
    const { call, userId } = await connect(env, request);
    let conversation;
    if (id === 'D02') {
      conversation = one(await call(table + 'research_conversations?user_id=eq.' + userId +
        '&title=eq.ReLex%20eval%20D01%20' + env.RELEX_D01_RUN + '&select=id')).id;
      const previous = await call(table + 'research_messages?conversation_id=eq.' +
        conversation + '&select=id,role,content,kind,metadata&order=created_at.asc&limit=3');
      check(previous.length === 2 && previous[0].role === 'user' &&
        previous[0].content === spec.cases.find(c => c.id === 'D01').prompt &&
        previous[1].role === 'assistant' && previous[1].kind === 'research_answer' &&
        previous[1].metadata?.trigger_message_id === previous[0].id && !previous[1].metadata.failed,
        'expected_completed_d01');
    } else {
      conversation = one(await call(table + 'research_conversations?select=id', {
        user_id: userId, project_id: null, title: 'ReLex eval ' + id + ' ' + runId,
      })).id;
    }
    const attachments = [];
    for (const [i, { bytes, file_name }] of files.entries()) {
      const storage_path = userId + '/research/' + runId + '/' + i + '-fixture.pdf';
      await call('/storage/v1/object/user-documents/' + storage_path, bytes);
      attachments.push({ file_name, storage_path, size: bytes.length, mime_type: 'application/pdf' });
    }
    const trigger = one(await call(table + 'research_messages?select=id', {
      conversation_id: conversation, role: 'user', kind: 'text', content: scenario.prompt,
      metadata: { request_version: 1 }, attachments: attachments.length ? attachments : null,
    })).id;
    const job = await call(endpoint, {
      question: scenario.prompt, conversation_id: conversation, trigger_message_id: trigger,
      project_id: null, attachments, use_as_source: true, client_request_id: trigger,
    });
    check(job.ok === true && UUID.test(job.job_id), 'missing_job');
    const result = await awaitAnswer(call, conversation, job.job_id, trigger, wait);
    return {
      ...ref, status: 'needs_review', elapsed_ms: Date.now() - started,
      expected: scenario.expected, signals: signals(id, result),
    };
  } catch (error) {
    return { ...ref, status: 'failed', reason: error instanceof Stop ? error.message : 'fixture_or_transport_error' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log(JSON.stringify(spec.cases.map(({ id, setup }) => ({
      id, status: 'not_run', setup, fixtures: recipes.get(id) ?? 'manual_only',
    })), null, 2));
  } else if (args.length === 2 && args[0] === '--print') {
    console.log(printable(args[1]));
  } else {
    const report = await run(args);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = { failed: 1, needs_review: 2, skipped: 3 }[report.status];
  }
}
