import { useCallback, useEffect, useState } from 'react';

const SERVICES = ['workflow', 'certificate', 'verification', 'notification'] as const;
type ServiceKey = (typeof SERVICES)[number];

interface Readiness {
  status: 'ready' | 'not_ready' | 'unreachable';
  checks?: Record<string, { status: 'up' | 'down'; latencyMs: number; error?: string }>;
}

async function fetchReadiness(service: ServiceKey): Promise<Readiness> {
  try {
    const res = await fetch(`/svc/${service}/health/ready`);
    if (res.status !== 200 && res.status !== 503) return { status: 'unreachable' };
    return (await res.json()) as Readiness;
  } catch {
    return { status: 'unreachable' };
  }
}

export function App() {
  const [health, setHealth] = useState<Partial<Record<ServiceKey, Readiness>>>({});

  const refresh = useCallback(async () => {
    const results = await Promise.all(SERVICES.map(fetchReadiness));
    setHealth(Object.fromEntries(SERVICES.map((s, i) => [s, results[i]])));
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <main>
      <h1>SkillPass</h1>
      <p className="muted">
        Certificate issuance &amp; verification. Business screens (batches, approvals, certificates, public
        verification) arrive in milestone M6 — see docs/ROADMAP.md.
      </p>

      <h2>Service health</h2>
      <table>
        <thead>
          <tr>
            <th>Service</th>
            <th>Status</th>
            <th>Dependencies</th>
          </tr>
        </thead>
        <tbody>
          {SERVICES.map((s) => {
            const h = health[s];
            return (
              <tr key={s}>
                <td>{s}-service</td>
                <td className={h?.status ?? 'pending'}>{h?.status ?? '…'}</td>
                <td>
                  {h?.checks
                    ? Object.entries(h.checks).map(([dep, c]) => (
                        <span key={dep} className={`dep ${c.status}`} title={c.error ?? `${c.latencyMs} ms`}>
                          {dep}: {c.status}
                        </span>
                      ))
                    : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </main>
  );
}
