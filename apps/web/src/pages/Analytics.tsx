import { fmtMinutes, type Stats } from "../api";
import { useApi } from "../lib";

interface AnalyticsData {
  days: number;
  logs: { date: string; status: string; minutesWorked: number | null }[];
  spend: { day: string; costUsd: number }[];
  stats: Stats;
}

export function AnalyticsPage() {
  const { data } = useApi<AnalyticsData>("/analytics?days=30");
  if (!data) return <p className="muted">Učitavam…</p>;
  const maxMin = Math.max(60, ...data.logs.map((l) => l.minutesWorked ?? 0));
  const totalSpend = data.spend.reduce((a, s) => a + s.costUsd, 0);

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Analytics · 30 dana</h1>
        <span className="muted small">Mjerimo rezultate, ne samo sate. Napredna analitika dolazi u fazi 4.</span>
      </div>
      <div className="grid cols-4">
        <Stat label="Sati rada" value={fmtMinutes(data.stats.minutesWorked)} />
        <Stat label="Završeni zadaci" value={data.stats.tasksCompleted} />
        <Stat label="Završene lekcije" value={data.stats.lessonsCompleted} />
        <Stat label="Check-in / bez podataka" value={`${data.stats.checkins} / ${data.stats.noDataDays}`} />
      </div>
      <div className="card">
        <h2>Vrijeme rada po danu (iz check-in-a)</h2>
        {data.logs.length === 0 ? (
          <p className="empty">Još nema check-in podataka.</p>
        ) : (
          <div style={{ display: "flex", alignItems: "flex-end", gap: 4, height: 160, marginTop: "0.75rem" }} role="img" aria-label="Minuti rada po danu">
            {data.logs.map((l) => (
              <div key={l.date} title={`${l.date}: ${l.status === "no_data" ? "nema podataka" : fmtMinutes(l.minutesWorked)}`} style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end", height: "100%" }}>
                <div
                  style={{
                    height: l.status === "no_data" ? 4 : `${Math.max(2, ((l.minutesWorked ?? 0) / maxMin) * 100)}%`,
                    background: l.status === "no_data" ? "var(--border)" : "var(--accent)",
                    borderRadius: 4,
                  }}
                />
              </div>
            ))}
          </div>
        )}
        <p className="small muted">Sivo = dan bez check-in-a (nema podataka).</p>
      </div>
      <div className="card">
        <h2>Trošak AI API-ja</h2>
        <div className="stat">${totalSpend.toFixed(2)}</div>
        <ul className="list small">
          {data.spend.map((s) => (
            <li key={s.day} className="spread">
              <span>{s.day}</span>
              <span>${s.costUsd.toFixed(4)}</span>
            </li>
          ))}
        </ul>
        {data.spend.length === 0 && <p className="empty">Nema troškova (mock režim ili još nema poziva).</p>}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="card tight">
      <div className="muted small">{label}</div>
      <div className="stat">{value}</div>
    </div>
  );
}
