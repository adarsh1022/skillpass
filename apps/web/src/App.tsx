import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';

/**
 * Plain, functional console (the brief: "a plain, functional interface is enough").
 * - /verify/:number?code=...  public verification page = the QR code target (no login)
 * - everything else           staff console: centre, officers, state office, certificates, health
 * The browser talks to one origin; /svc/<service>/... is proxied to each service (vite / nginx).
 * Views auto-refresh every few seconds, so changes show up without reloading the page.
 */

type Json = Record<string, unknown> & { error?: { code: string; message: string; details?: unknown } };
const SERVICES = ['workflow', 'certificate', 'verification', 'notification'] as const;

async function api(path: string, opts: { method?: string; token?: string | null; body?: unknown; raw?: Blob; contentType?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.raw) {
    body = opts.raw;
    headers['Content-Type'] = opts.contentType ?? 'text/csv';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
  const text = await res.text();
  let data: Json = {};
  try {
    data = text ? (JSON.parse(text) as Json) : {};
  } catch {
    data = { raw: text } as Json;
  }
  return { ok: res.ok, status: res.status, data };
}

function usePoll<T>(fn: () => Promise<T>, deps: unknown[], ms = 3000): [T | undefined, () => void] {
  const [value, setValue] = useState<T>();
  const run = useCallback(() => {
    void fn().then(setValue).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    run();
    const t = setInterval(run, ms);
    return () => clearInterval(t);
  }, [run, ms]);
  return [value, run];
}

// ---------------------------------------------------------------- public verification page (F6)

function VerifyPage({ number, code }: { number: string; code: string | null }) {
  const [res, setRes] = useState<{ ok: boolean; status: number; data: Json } | null>(null);
  useEffect(() => {
    void api(`/svc/verification/api/v1/public/verify/${encodeURIComponent(number)}${code ? `?code=${encodeURIComponent(code)}` : ''}`).then(setRes);
  }, [number, code]);
  if (!res) return <p>Checking…</p>;
  const d = res.data as Record<string, string | boolean | null>;
  if (res.status === 429) return <p className="bad">Too many checks from this network. Try again in a minute.</p>;
  return (
    <section className={`verdict ${d.valid ? 'good' : 'bad'}`}>
      <h2>{d.valid ? '✔ Genuine and valid' : '✘ Not valid'}</h2>
      <p>{String(d.message ?? 'Verification service unavailable')}</p>
      <table>
        <tbody>
          <Row k="Certificate" v={number} />
          {d.holderName && <Row k="Holder" v={String(d.holderName)} />}
          {d.courseName && <Row k="Course" v={`${d.courseName} (${d.courseCode})`} />}
          {d.trainingCenterName && <Row k="Training centre" v={String(d.trainingCenterName)} />}
          {d.issuedAt && <Row k="Issued" v={String(d.issuedAt).slice(0, 10)} />}
          {d.status && <Row k="Status" v={String(d.status)} />}
          {d.revocationReason && <Row k="Reason" v={String(d.revocationReason)} />}
          {d.replacedBy && (
            <Row k="Replaced by" v={<a href={`/verify/${d.replacedBy}`}>{String(d.replacedBy)}</a>} />
          )}
          {d.asOf && <Row k="Record as of" v={String(d.asOf)} />}
        </tbody>
      </table>
      {code && d.valid && (
        <p>
          <a href={`/svc/certificate/api/v1/public/certificates/${encodeURIComponent(number)}/pdf?code=${encodeURIComponent(code)}`}>Download certificate (PDF)</a>
        </p>
      )}
      <p className="muted">Name is shown in full only when opened from the QR code on the certificate.</p>
    </section>
  );
}

function VerifyForm() {
  const [n, setN] = useState('');
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (n) location.href = `/verify/${encodeURIComponent(n.trim())}`; }}>
      <input placeholder="Certificate number, e.g. SP-2026-7KQ2-M9XA" value={n} onChange={(e) => setN(e.target.value)} size={40} />
      <button>Verify</button>
    </form>
  );
}

const Row = ({ k, v }: { k: string; v: ReactNode }) => (
  <tr>
    <th>{k}</th>
    <td>{v}</td>
  </tr>
);

// ---------------------------------------------------------------- staff console

interface Session {
  token: string;
  user: { email: string; fullName: string; role: string; districtCode: string | null; trainingCenterId: string | null };
}

function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [email, setEmail] = useState('tc.pune@skillpass.local');
  const [password, setPassword] = useState('SkillPass#dev1');
  const [err, setErr] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await api('/svc/workflow/api/v1/auth/login', { body: { email, password } });
    if (!r.ok) return setErr(r.data.error?.message ?? `HTTP ${r.status}`);
    const s = { token: String(r.data.accessToken), user: r.data.user as Session['user'] };
    sessionStorage.setItem('skillpass.session', JSON.stringify(s));
    onLogin(s);
  };
  return (
    <form onSubmit={submit} className="card">
      <h2>Staff sign in</h2>
      <input value={email} onChange={(e) => setEmail(e.target.value)} size={32} />
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      <button>Sign in</button>
      {err && <p className="bad">{err}</p>}
      <p className="muted">
        Demo users (password SkillPass#dev1): tc.pune@, do1.pune@, do2.pune@, state@, admin@ … skillpass.local
      </p>
    </form>
  );
}

function ErrorBox({ r }: { r: { status: number; data: Json } | null }) {
  if (!r || r.status < 400) return null;
  const details = r.data.error?.details;
  return (
    <div className="bad">
      <strong>{r.data.error?.code}</strong>: {r.data.error?.message}
      {Array.isArray(details) && (
        <ul>
          {details.map((d: Record<string, unknown>, i) => (
            <li key={i}>
              {d.line !== undefined ? `Line ${String(d.line)}${d.column ? `, ${String(d.column)}` : ''}${d.value ? ` ("${String(d.value)}")` : ''}: ` : ''}
              {String(d.message)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Batch = { id: string; code: string; courseCode: string; status: string; submissionRound: number; decisionReason: string | null; trainingCenter?: { name: string; districtCode: string } };

function BatchList({ s, onPick }: { s: Session; onPick: (id: string) => void }) {
  const [list] = usePoll(() => api('/svc/workflow/api/v1/batches', { token: s.token }).then((r) => (r.data.items ?? []) as Batch[]), [s.token]);
  const [queue] = usePoll(() => api('/svc/workflow/api/v1/queue', { token: s.token }).then((r) => (r.data.items ?? []) as Batch[]), [s.token]);
  return (
    <div className="card">
      <h3>Waiting for me ({queue?.length ?? 0})</h3>
      <BatchTable rows={queue ?? []} onPick={onPick} />
      <h3>All batches I can see</h3>
      <BatchTable rows={list ?? []} onPick={onPick} />
    </div>
  );
}

const BatchTable = ({ rows, onPick }: { rows: Batch[]; onPick: (id: string) => void }) => (
  <table>
    <thead>
      <tr><th>Code</th><th>Course</th><th>Centre</th><th>Status</th><th>Round</th><th /></tr>
    </thead>
    <tbody>
      {rows.map((b) => (
        <tr key={b.id}>
          <td>{b.code}</td><td>{b.courseCode}</td><td>{b.trainingCenter?.name ?? ''}</td>
          <td className={`st ${b.status}`}>{b.status}</td><td>{b.submissionRound}</td>
          <td><button onClick={() => onPick(b.id)}>Open</button></td>
        </tr>
      ))}
    </tbody>
  </table>
);

function NewBatch({ s, onCreated }: { s: Session; onCreated: (id: string) => void }) {
  const [form, setForm] = useState({ code: `PUN-ELEC-${Date.now().toString().slice(-5)}`, courseCode: 'ELEC-101', startDate: '2026-08-01', endDate: '2026-10-31' });
  const [r, setR] = useState<{ ok: boolean; status: number; data: Json } | null>(null);
  return (
    <form className="card" onSubmit={async (e) => { e.preventDefault(); const res = await api('/svc/workflow/api/v1/batches', { token: s.token, body: form }); setR(res); if (res.ok) onCreated(String(res.data.id)); }}>
      <h3>New batch</h3>
      {(['code', 'courseCode', 'startDate', 'endDate'] as const).map((k) => (
        <label key={k}>{k} <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} /></label>
      ))}
      <button>Create</button>
      <ErrorBox r={r} />
    </form>
  );
}

function BatchDetail({ s, id }: { s: Session; id: string }) {
  const [batch, refresh] = usePoll(() => api(`/svc/workflow/api/v1/batches/${id}`, { token: s.token }).then((r) => r.data), [id, s.token]);
  const [elig, refreshElig] = usePoll(() => api(`/svc/workflow/api/v1/batches/${id}/eligibility`, { token: s.token }).then((r) => r.data), [id, s.token]);
  const [certs] = usePoll(() => api(`/svc/certificate/api/v1/certificates?batchId=${id}`, { token: s.token }).then((r) => (r.data.items ?? []) as Json[]), [id, s.token]);
  const [r, setR] = useState<{ ok: boolean; status: number; data: Json } | null>(null);
  const [reason, setReason] = useState('');
  const act = async (p: Promise<{ status: number; data: Json; ok: boolean }>) => { setR(await p); refresh(); refreshElig(); };
  if (!batch) return null;
  const role = s.user.role;
  const editable = ['DRAFT', 'RETURNED'].includes(String(batch.status));
  const rows = (elig?.candidates ?? []) as Array<{ enrollmentNo: string; fullName: string; eligible: boolean; reason: string }>;
  return (
    <div className="card">
      <h3>Batch {String(batch.code)} <span className={`st ${String(batch.status)}`}>{String(batch.status)}</span> round {String(batch.submissionRound)}</h3>
      {batch.decisionReason ? <p className="warn">Officer’s reason: {String(batch.decisionReason)}</p> : null}
      {role === 'TRAINING_CENTER_ADMIN' && editable && (
        <p>
          Upload spreadsheet (CSV or XLSX):{' '}
          <input type="file" accept=".csv,.xlsx" onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void act(api(`/svc/workflow/api/v1/batches/${id}/candidates`, { method: 'PUT', token: s.token, raw: f, contentType: f.name.endsWith('.xlsx') ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv' }));
          }} />{' '}
          <button onClick={() => void act(api(`/svc/workflow/api/v1/batches/${id}/submit`, { token: s.token, body: {} }))}>{batch.status === 'RETURNED' ? 'Resubmit' : 'Submit for approval'}</button>
        </p>
      )}
      {['DISTRICT_OFFICER', 'QUALITY_OFFICER', 'STATE_OFFICER'].includes(role) && ['SUBMITTED', 'QUALITY_REVIEW', 'DISTRICT_APPROVED'].includes(String(batch.status)) && (
        <p>
          <input placeholder="Reason (required to send back / reject)" value={reason} onChange={(e) => setReason(e.target.value)} size={40} />{' '}
          <button onClick={() => void act(api(`/svc/workflow/api/v1/batches/${id}/decisions`, { token: s.token, body: { decision: 'APPROVE' } }))}>Approve</button>{' '}
          <button onClick={() => void act(api(`/svc/workflow/api/v1/batches/${id}/decisions`, { token: s.token, body: { decision: 'RETURN', reason } }))}>Send back</button>{' '}
          <button onClick={() => void act(api(`/svc/workflow/api/v1/batches/${id}/decisions`, { token: s.token, body: { decision: 'REJECT', reason } }))}>Reject</button>
        </p>
      )}
      <ErrorBox r={r} />
      {r && r.ok && <p className="good">Done: {JSON.stringify(r.data).slice(0, 160)}</p>}
      <h4>Who qualifies and why {elig?.ruleSet ? `(rules v${String((elig.ruleSet as Json).version)})` : ''} {elig?.summary ? `: ${String((elig.summary as Json).eligible)}/${String((elig.summary as Json).total)} eligible` : ''}</h4>
      <table>
        <thead><tr><th>Enrollment</th><th>Name</th><th>Eligible</th><th>Why</th></tr></thead>
        <tbody>{rows.map((c) => <tr key={c.enrollmentNo}><td>{c.enrollmentNo}</td><td>{c.fullName}</td><td className={c.eligible ? 'good' : 'bad'}>{c.eligible ? 'yes' : 'no'}</td><td>{c.reason}</td></tr>)}</tbody>
      </table>
      {(certs?.length ?? 0) > 0 && (
        <>
          <h4>Certificates</h4>
          <table>
            <thead><tr><th>Number</th><th>Holder</th><th>Status</th><th /></tr></thead>
            <tbody>{certs!.map((c) => <tr key={String(c.id)}><td>{String(c.certificateNumber)}</td><td>{String(c.holderName)}</td><td>{String(c.status)}</td><td><CertActions s={s} id={String(c.id)} /></td></tr>)}</tbody>
          </table>
        </>
      )}
      <h4>Decisions</h4>
      <ul>{((batch.approvals ?? []) as Json[]).map((a) => <li key={String(a.id)}>round {String(a.round)} · {String(a.stage)} · {String(a.decision)} by {String((a.officer as Json)?.fullName)}{a.comment ? `: “${String(a.comment)}”` : ''}</li>)}</ul>
      <h4>Audit trail</h4>
      <ol className="audit">{((batch.audit ?? []) as Json[]).map((a) => <li key={String(a.id)}>{String(a.occurredAt).slice(11, 19)} {String(a.action)} by {String(a.actorRole ?? 'system')} {a.data ? JSON.stringify(a.data) : ''}</li>)}</ol>
    </div>
  );
}

function CertActions({ s, id }: { s: Session; id: string }) {
  const [detail, setDetail] = useState<Json | null>(null);
  return detail ? (
    <span>
      <a href={String(detail.privateLink).replace(/^https?:\/\/[^/]+/, '')} target="_blank" rel="noreferrer">verify page (QR target)</a>{' '}
      <button onClick={async () => { const reason = prompt('Reason for cancellation?'); if (reason) { const r = await api(`/svc/certificate/api/v1/certificates/${id}/cancellation-requests`, { token: s.token, body: { reason } }); alert(r.ok ? 'Cancellation requested; a state officer must approve it.' : r.data.error?.message); } }}>Request cancellation</button>
    </span>
  ) : (
    <button onClick={async () => setDetail((await api(`/svc/certificate/api/v1/certificates/${id}`, { token: s.token })).data)}>Links</button>
  );
}

function StateOffice({ s }: { s: Session }) {
  const [reqs, refresh] = usePoll(() => api('/svc/certificate/api/v1/change-requests?status=PENDING', { token: s.token }).then((r) => (r.data.items ?? []) as Json[]), [s.token]);
  const [rules, setRules] = useState({ courseCode: 'ELEC-101', minAttendancePct: 75, minAssessmentScore: 40, requirePracticalPass: true });
  const [r, setR] = useState<{ ok: boolean; status: number; data: Json } | null>(null);
  const [key, setKey] = useState('');
  const [stuck] = usePoll(() => api('/svc/workflow/api/v1/batches/stuck', { token: s.token }).then((r) => (r.data.items ?? []) as Json[]), [s.token]);
  return (
    <div className="card">
      <h3 className={(stuck?.length ?? 0) > 0 ? 'bad' : ''}>Overdue / escalated batches ({stuck?.length ?? 0})</h3>
      <table><tbody>{(stuck ?? []).map((b) => <tr key={String(b.id)}><td>{String(b.code)}</td><td>{String(b.status)}</td><td>{String((b.trainingCenter as Json).districtCode)}</td><td>{String(b.overdueHours)} h overdue</td><td>{b.escalatedAt ? 'escalated' : ''}</td><td>{String(b.approvalsThisRound)}/{String(b.required)} approvals</td></tr>)}</tbody></table>
      <h3>Pending certificate changes (maker-checker)</h3>
      <table>
        <tbody>{(reqs ?? []).map((q) => (
          <tr key={String(q.id)}>
            <td>{String(q.type)}</td><td>{String((q.certificate as Json).certificateNumber)}</td><td>{String(q.reason)}</td><td>{JSON.stringify(q.proposedChanges ?? '')}</td>
            <td><button onClick={async () => { setR(await api(`/svc/certificate/api/v1/change-requests/${String(q.id)}/approve`, { token: s.token, body: {} })); refresh(); }}>Approve</button>
              <button onClick={async () => { setR(await api(`/svc/certificate/api/v1/change-requests/${String(q.id)}/reject`, { token: s.token, body: { comment: 'Not justified' } })); refresh(); }}>Reject</button></td>
          </tr>))}
        </tbody>
      </table>
      <h3>Publish a new rule version</h3>
      <form onSubmit={async (e) => { e.preventDefault(); const { courseCode, ...rest } = rules; setR(await api(`/svc/workflow/api/v1/courses/${courseCode}/rule-sets`, { token: s.token, body: { rules: rest } })); }}>
        <label>course <input value={rules.courseCode} onChange={(e) => setRules({ ...rules, courseCode: e.target.value })} size={10} /></label>
        <label>min attendance <input type="number" value={rules.minAttendancePct} onChange={(e) => setRules({ ...rules, minAttendancePct: Number(e.target.value) })} /></label>
        <label>min marks <input type="number" value={rules.minAssessmentScore} onChange={(e) => setRules({ ...rules, minAssessmentScore: Number(e.target.value) })} /></label>
        <label>practical required <input type="checkbox" checked={rules.requirePracticalPass} onChange={(e) => setRules({ ...rules, requirePracticalPass: e.target.checked })} /></label>
        <button>Publish</button>
      </form>
      <h3>Partner API key</h3>
      <button onClick={async () => { const res = await api('/svc/verification/api/v1/admin/partner-keys', { token: s.token, body: { partnerName: 'Demo Job Portal' } }); setKey(String(res.data.apiKey ?? res.data.error?.message)); }}>Issue key</button> <code>{key}</code>
      <ErrorBox r={r} />
      {r && r.ok && <p className="good">Done.</p>}
    </div>
  );
}

function Health() {
  const [h] = usePoll(() => Promise.all(SERVICES.map((svc) => api(`/svc/${svc}/health/ready`).then((r) => [svc, r.status === 0 ? null : r.data] as const).catch(() => [svc, null] as const))), [], 5000);
  return (
    <table>
      <tbody>{(h ?? []).map(([svc, d]) => (
        <tr key={svc}><td>{svc}</td><td className={String(d?.status ?? 'unreachable')}>{String(d?.status ?? 'unreachable')}</td>
          <td>{d?.checks ? Object.entries(d.checks as Record<string, { status: string }>).map(([k, c]) => <span key={k} className={`dep ${c.status}`}>{k}: {c.status}</span>) : '—'}</td></tr>))}
      </tbody>
    </table>
  );
}

function Console() {
  const [s, setS] = useState<Session | null>(() => { try { return JSON.parse(sessionStorage.getItem('skillpass.session') ?? 'null') as Session | null; } catch { return null; } });
  const [batchId, setBatchId] = useState<string | null>(null);
  return (
    <>
      <section className="card"><h3>Verify a certificate (public, no login)</h3><VerifyForm /></section>
      {!s ? <Login onLogin={setS} /> : (
        <>
          <p>Signed in as <strong>{s.user.fullName}</strong> ({s.user.role}{s.user.districtCode ? `, ${s.user.districtCode}` : ''}) <button onClick={() => { sessionStorage.removeItem('skillpass.session'); setS(null); setBatchId(null); }}>Sign out</button></p>
          {s.user.role === 'TRAINING_CENTER_ADMIN' && <NewBatch s={s} onCreated={setBatchId} />}
          {batchId && <BatchDetail s={s} id={batchId} />}
          <BatchList s={s} onPick={setBatchId} />
          {s.user.role === 'STATE_OFFICER' && <StateOffice s={s} />}
        </>
      )}
      <h3>Service health</h3>
      <Health />
    </>
  );
}

export function App() {
  const m = /^\/verify\/([^/]+)/.exec(location.pathname);
  return (
    <main>
      <h1><a href="/">SkillPass</a></h1>
      {m ? <VerifyPage number={decodeURIComponent(m[1]!)} code={new URLSearchParams(location.search).get('code')} /> : <Console />}
    </main>
  );
}
