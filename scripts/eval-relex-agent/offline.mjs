import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { run } from './run.mjs';
import { printable, recipes, spec } from './fixtures.mjs';

const user = randomUUID(), job = randomUUID(), conversation = randomUUID();
const trigger = randomUUID(), answer = randomUUID();
const app_metadata = { relex_eval: 'relex-isolated-staging' };
function env(id) {
  const ref = 'a'.repeat(20);
  const claims = {
    sub: user, iss: 'https://' + ref + '.supabase.co/auth/v1', exp: Date.now()/1000 + 600,
    role: 'authenticated', app_metadata,
  };
  return {
    RELEX_STAGING_REF: ref, RELEX_STAGING_CONFIRM: id + ':mock-providers:no-billing',
    RELEX_STAGING_PUBLISHABLE_KEY: 'sb_publishable_mock',
    RELEX_STAGING_ACCESS_TOKEN: 'fake.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test',
  };
}
const pause = async () => {};
const args = id => ['--staging', id];
function mock(responses) {
  const calls = [];
  const request = async (url, init) => {
    const body = init.body && !Buffer.isBuffer(init.body) ? JSON.parse(init.body) : init.body;
    calls.push({ path: new URL(url).pathname, body, redirect: init.redirect });
    if (!responses.length) throw Error('unexpected request');
    return { ok: true, json: async () => responses.shift() };
  };
  return { request, calls };
}
const auth = { id: user, app_metadata };
const start = [auth, [{ id: conversation }], [{ id: trigger }], { ok: true, job_id: job }];
const done = [{ id: job, status: 'done', trigger_message_id: trigger, response_message_id: answer }];
const reply = {
  id: answer, kind: 'research_answer', content: 'private-text',
  metadata: { trigger_message_id: trigger, document_coverage: { documents: [{ reviewed_units: 2, total_units: 20 }] } },
};

test('all scenarios accounted for, printable variants differ on page 17 only', () => {
  assert.equal(new Set(spec.cases.map(c => c.id)).size, 40);
  for (const id of recipes.keys()) assert.ok(spec.cases.some(c => c.id === id));
  const [a, b] = ['contract_v1', 'contract_v2'].map(name => printable(name).split('<article>'));
  assert.equal(a.length, 21);
  assert.deepEqual(a.flatMap((p, i) => p === b[i] ? [] : [i]), [17]);
  assert.match(a[3], /30 ימים/);
  assert.match(a[17], /14 ימים/);
  assert.match(b[17], /21 ימים/);
  assert.match(printable('instructions'), /טיעון נגדי/);
});

test('skips missing setup, blocks unknown cases, production, malformed origins and unconfirmed requests before I/O', async () => {
  const { request, calls } = mock([]);
  for (const id of ['D07', 'D01', 'D02', 'P01']) {
    assert.equal((await run(args(id), env(id), request)).status, 'skipped');
  }
  for (const [flags, overrides] of [
    [[], {}], [args('ZZZ'), {}], [args('A03'), { RELEX_STAGING_REF: 'ioktiqcffungtlsmlkcv' }],
    [args('A03'), { RELEX_STAGING_REF: 'localhost' }], [args('A03'), { RELEX_STAGING_CONFIRM: '' }],
    [args('A03'), { RELEX_STAGING_REF: 'b'.repeat(20) }], [args('A03'), { RELEX_STAGING_PUBLISHABLE_KEY: 'admin' }],
  ]) {
    assert.equal((await run(flags, { ...env('A03'), ...overrides }, request)).status, 'failed');
  }
  assert.equal(calls.length, 0);
});

test('a missing server-side marker stops before any writes', async () => {
  const { request, calls } = mock([{ id: user }]);
  assert.equal((await run(args('A03'), env('A03'), request)).reason, 'unverified_stage_user');
  assert.deepEqual(calls.map(c => c.path), ['/auth/v1/user']);
});

test('chat persists the user message, starts one idempotent job and reloads its reply without exposing private values', async () => {
  const { request, calls } = mock([...start, [{ ...done[0], status: 'running' }], done, [reply]]);
  const report = await run(args('A03'), env('A03'), request, pause);
  assert.equal(report.status, 'needs_review');
  assert.equal(report.signals.coverage[0].reviewed, 2);
  for (const value of [user, trigger, reply.content, env('A03').RELEX_STAGING_ACCESS_TOKEN]) {
    assert.ok(!JSON.stringify(report).includes(value));
  }
  assert.ok(calls.every(c => c.redirect === 'error'));
  assert.deepEqual(calls.map(c => c.path), [
    '/auth/v1/user', '/rest/v1/research_conversations', '/rest/v1/research_messages',
    '/functions/v1/legal-research-v2', '/rest/v1/legal_research_jobs',
    '/rest/v1/legal_research_jobs', '/rest/v1/research_messages',
  ]);
  assert.equal(calls[2].body.role, 'user');
  assert.equal(calls[2].body.content, calls[3].body.question);
  assert.equal(calls[3].body.trigger_message_id, trigger);
  assert.equal(calls[3].body.client_request_id, trigger);
});

test('missing, duplicate, unrelated or failed responses never count as delivery', async () => {
  for (const response of [[reply, reply], [{ ...reply, id: randomUUID() }],
    [{ ...reply, metadata: { ...reply.metadata, failed: true } }], [{ ...reply, content: ' ' }]]) {
    const { request } = mock([...start, done, response]);
    assert.equal((await run(args('A03'), env('A03'), request, pause)).status, 'failed');
  }
  const { request, calls } = mock([...start, done, [], done, [], done, [], {}, done, [], done, [], done, [], done, []]);
  assert.equal((await run(args('A03'), env('A03'), request, pause)).reason, 'missing_response');
  assert.equal(calls.filter(c => c.body?.action === 'restore_message').length, 1);
});

test('D04 uses unique paths and the same displayed filename for two synthetic versions', async t => {
  const dir = mkdtempSync(fileURLToPath(new URL('./tmp-fixture-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const v of [1, 2]) writeFileSync(dir + '/contract_v' + v + '.pdf', '%PDF-stub' + v);
  const { request, calls } = mock([auth, start[1], {}, {}, ...start.slice(2), done, [reply]]);
  const report = await run(args('D04'), { ...env('D04'), RELEX_STAGING_FIXTURES: dir }, request, pause);
  assert.equal(report.status, 'needs_review');
  assert.deepEqual(report.signals.numeric_anchors_absent, [14, 21]);
  const [a,b] = calls[5].body.attachments;
  assert.equal(a.file_name, b.file_name);
  assert.notEqual(a.storage_path, b.storage_path);
  assert.ok(calls[2].path.endsWith(a.storage_path));
  assert.ok(calls[3].path.endsWith(b.storage_path));
});

test('D02 reloads a completed D01 and uses the same conversation without reuploading', async () => {
  const prior = [{ id: trigger, role: 'user', content: spec.cases.find(c => c.id === 'D01').prompt },
    { ...reply, role: 'assistant' }];
  const { request, calls } = mock([...start.slice(0,2), prior, ...start.slice(2), done, [reply]]);
  const report = await run(args('D02'), { ...env('D02'), RELEX_D01_RUN: randomUUID() }, request, pause);
  assert.equal(report.status, 'needs_review');
  assert.equal(calls[4].body.conversation_id, conversation);
  assert.deepEqual(calls[4].body.attachments, []);
});
