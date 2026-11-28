#!/usr/bin/env node
/**
 * End-to-end demo over HTTP: spreadsheet -> eligibility -> approvals (with send-back) ->
 * certificate (PDF + QR) -> public verification -> cancellation -> verification says invalid.
 *
 *   node scripts/demo.mjs                 # services on localhost:4001-4004 (docker compose or npm run dev:*)
 *   WORKFLOW_URL=... node scripts/demo.mjs
 *
 * Every step prints what happened. Steps after the state approval need RabbitMQ (events flow
 * workflow -> certificate -> verification/notification); the script waits for them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const URLS = {
  workflow: process.env.WORKFLOW_URL ?? 'http://localhost:4001',
  certificate: process.env.CERTIFICATE_URL ?? 'http://localhost:4002',
  verification: process.env.VERIFICATION_URL ?? 'http://localhost:4003',
  notification: process.env.NOTIFICATION_URL ?? 'http://localhost:4004',
};
const PASSWORD = process.env.SEED_PASSWORD ?? 'SkillPass#dev1';
const RUN = `demo-${Date.now().toString(36)}`;
let step = 0;

const log = (msg, extra) => console.log(`\n[${++step}] ${msg}${extra !== undefined ? `\n    ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(svc, path, { token, body, raw, contentType, method, apiKey } = {}) {
  const headers = { 'X-Request-Id': `${RUN}-${step}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  let payload;
  if (raw) {
    payload = raw;
    headers['Content-Type'] = contentType ?? 'text/csv';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const verb = method ?? (payload ? 'POST' : 'GET');
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`${URLS[svc]}${path}`, { method: verb, headers, body: payload });
      break;
    } catch (err) {
      // Docker Desktop's port forwarding on Windows occasionally resets a pooled keep-alive
      // connection before the request reaches the service. Retry only safe, read-only GETs;
      // never repeat a state-changing request.
      if (verb !== 'GET' || attempt >= 3) throw err;
      await sleep(300);
    }
  }
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data };
}
async function must(p, label) {
  const r = await p;
  if (r.status >= 400) {
    console.error(`FAILED: ${label} -> HTTP ${r.status}`, JSON.stringify(r.data).slice(0, 400));
    process.exit(1);
  }
  return r.data;
}
const login = async (email) => (await must(call('workflow', '/api/v1/auth/login', { body: { email, password: PASSWORD } }), `login ${email}`)).accessToken;
async function waitFor(what, fn, timeoutMs = 30_000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > timeoutMs) {
      console.error(`TIMED OUT waiting for ${what}. Is RabbitMQ up and are all services ready? (curl ${URLS.certificate}/health/ready)`);
      process.exit(1);
    }
    await sleep(500);
  }
}

console.log(`SkillPass demo run ${RUN} (correlation ids start with "${RUN}")`);
const tc = await login('tc.pune@skillpass.local');
const do1 = await login('do1.pune@skillpass.local');
const do2 = await login('do2.pune@skillpass.local');
const state = await login('state@skillpass.local');
log('Logged in: centre admin, two district officers, state officer');

const batch = await must(call('workflow', '/api/v1/batches', { token: tc, body: { code: `PUN-ELEC-${RUN}`, courseCode: 'ELEC-101', startDate: '2026-08-01', endDate: '2026-10-31' } }), 'create batch');
log(`Centre created batch ${batch.code}`, { id: batch.id, status: batch.status });

const bad = await call('workflow', `/api/v1/batches/${batch.id}/candidates`, { method: 'PUT', token: tc, raw: readFileSync(join(root, 'demo/batch-elec-with-errors.csv')) });
log(`Uploaded a spreadsheet with bad rows -> HTTP ${bad.status}, nothing saved. Errors:`);
for (const e of bad.data.error?.details ?? []) console.log(`      line ${e.line} ${e.column ?? ''}: ${e.message}`);

const good = await must(call('workflow', `/api/v1/batches/${batch.id}/candidates`, { method: 'PUT', token: tc, raw: readFileSync(join(root, 'demo/batch-elec-valid.csv')) }), 'upload');
log(`Uploaded the corrected spreadsheet`, good);

const elig = await must(call('workflow', `/api/v1/batches/${batch.id}/eligibility`, { token: tc }), 'eligibility');
log(`Who qualifies and why (rules v${elig.ruleSet.version}): ${elig.summary.eligible}/${elig.summary.total}`);
for (const c of elig.candidates) console.log(`      ${c.enrollmentNo} ${c.fullName.padEnd(16)} ${c.eligible ? 'YES' : 'no '}  ${c.reason}`);

{ const s = await must(call('workflow', `/api/v1/batches/${batch.id}/submit`, { token: tc, body: {} }), 'submit'); log('Submitted for approval (rule version pinned)', { round: s.round, ruleSetVersion: s.ruleSetVersion, eligible: s.eligible, candidates: s.candidates }); }

const [a1, a2] = await Promise.all([
  call('workflow', `/api/v1/batches/${batch.id}/decisions`, { token: do1, body: { decision: 'APPROVE' } }),
  call('workflow', `/api/v1/batches/${batch.id}/decisions`, { token: do2, body: { decision: 'RETURN', reason: 'Please recheck the marks of E-0004 (38 looks like a typo)' } }),
]);
log('Two district officers act at the same moment: one approves, one sends back', { do1: a1.data.status ?? a1.data.error, do2: a2.data.status ?? a2.data.error });

let b = await must(call('workflow', `/api/v1/batches/${batch.id}`, { token: tc }), 'batch');
if (b.status === 'RETURNED') {
  log(`Batch was sent back to the centre: "${b.decisionReason}". Centre fixes E-0004 and resubmits.`);
  const fixed = readFileSync(join(root, 'demo/batch-elec-valid.csv'), 'utf8').replace('E-0004,Imran Shaikh,9834567890,95,38', 'E-0004,Imran Shaikh,9834567890,95,58');
  await must(call('workflow', `/api/v1/batches/${batch.id}/candidates`, { method: 'PUT', token: tc, raw: Buffer.from(fixed) }), 'reupload');
  { const s = await must(call('workflow', `/api/v1/batches/${batch.id}/submit`, { token: tc, body: {} }), 'resubmit'); log('Resubmitted', { round: s.round, eligible: s.eligible, candidates: s.candidates }); }
  await must(call('workflow', `/api/v1/batches/${batch.id}/decisions`, { token: do1, body: { decision: 'APPROVE' } }), 'do1 approve r2');
}
log('District officer 2 approves -> quorum of 2 reached', await must(call('workflow', `/api/v1/batches/${batch.id}/decisions`, { token: do2, body: { decision: 'APPROVE' } }), 'do2 approve'));
const final = await must(call('workflow', `/api/v1/batches/${batch.id}/decisions`, { token: state, body: { decision: 'APPROVE' } }), 'state approve');
log(`State office gives final approval: ${final.certificationsRequested} certification events written to the outbox in the same transaction`, final);

log('Waiting for certificate-service to issue certificates (outbox -> RabbitMQ -> consumer)…');
const certs = await waitFor('certificates', async () => {
  const r = await call('certificate', `/api/v1/certificates?batchId=${batch.id}`, { token: state });
  return r.status === 200 && r.data.items.length === final.certificationsRequested ? r.data.items : null;
});
for (const c of certs) console.log(`      ${c.certificateNumber}  ${c.holderName}  ${c.status}`);

const detail = await must(call('certificate', `/api/v1/certificates/${certs[0].id}`, { token: state }), 'detail');
const code = new URL(detail.privateLink).searchParams.get('code');
const number = certs[0].certificateNumber;
const pdf = await call('certificate', `/api/v1/public/certificates/${number}/pdf?code=${encodeURIComponent(code)}`);
const pdfPath = join(root, '.data', `${number}.pdf`);
try {
  writeFileSync(pdfPath, pdf.data);
} catch {
  /* .data may not exist when running against docker */
}
log(`Candidate downloads the PDF with QR (HTTP ${pdf.status}, ${pdf.data.length} bytes)`, `QR target: ${detail.privateLink}`);

const pub = await waitFor('verification read model', async () => {
  const r = await call('verification', `/api/v1/public/verify/${number}`);
  return r.status === 200 ? r.data : null;
});
log('Employer verifies by number (masked name)', { valid: pub.valid, holderName: pub.holderName, course: pub.courseName });
const qr = await must(call('verification', `/api/v1/public/verify/${number}?code=${encodeURIComponent(code)}`), 'qr');
log('Scanning the QR code shows the full name', { valid: qr.valid, holderName: qr.holderName });

const notifications = await waitFor('notification delivery', async () => {
  const r = await call('notification', '/api/v1/notifications', { token: state });
  return r.status === 200 && r.data.items.some((n) => n.status !== 'PENDING') ? r.data.items.slice(0, 5) : null;
});
log('Candidates are notified (WhatsApp, SMS fallback)', notifications.map((n) => `${n.status} via ${n.deliveredVia ?? '-'} after ${n.whatsappAttempts}+${n.smsAttempts} attempts`));

const keyRes = await must(call('verification', '/api/v1/admin/partner-keys', { token: state, body: { partnerName: `Portal ${RUN}` } }), 'partner key');
const bulk = await must(call('verification', '/api/v1/partner/verify/bulk', { apiKey: keyRes.apiKey, body: { certificateNumbers: [...certs.map((c) => c.certificateNumber), 'SP-2026-FAKE-0000'] } }), 'bulk');
log(`Partner portal bulk-verifies ${bulk.count} numbers with its API key`, bulk.summary);

const cr = await must(call('certificate', `/api/v1/certificates/${certs[0].id}/cancellation-requests`, { token: do1, body: { reason: 'Reported as fraudulently obtained' } }), 'cancel request');
await must(call('certificate', `/api/v1/change-requests/${cr.id}/approve`, { token: state, body: {} }), 'cancel approve');
log('District officer requests cancellation; the state office approves it (maker-checker)');
const after = await waitFor('revocation to reach verification', async () => {
  const r = await call('verification', `/api/v1/public/verify/${number}`);
  return r.data.result === 'REVOKED' ? r.data : null;
});
log('Employer checks again: no longer valid', { valid: after.valid, result: after.result, message: after.message });

const trail = await must(call('workflow', `/api/v1/audit?entityType=batch&entityId=${batch.id}`, { token: state }), 'audit');
log('Audit trail of the batch (who, when, which rule version)');
for (const a of trail.items) console.log(`      ${a.occurredAt.slice(11, 19)} ${a.action.padEnd(34)} ${a.actorRole ?? ''} ${a.data.ruleSetVersion ? `rules v${a.data.ruleSetVersion}` : ''}`);
console.log(`\nDone. Trace the whole run across all services by correlation id: grep "${RUN}" in the logs.`);
