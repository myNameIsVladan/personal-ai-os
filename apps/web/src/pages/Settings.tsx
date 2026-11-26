import { useEffect, useState } from "react";
import { api, fmtTime, type Goal } from "../api";
import { useAction, useApi } from "../lib";

interface ScheduleEntry {
  cron: string;
  enabled: boolean;
  label?: string;
}
interface SettingsData {
  schedule: Record<string, ScheduleEntry>;
  nextRuns: Record<string, string | null>;
  budget: { monthlyUsd: number; criticalOverrunFactor: number };
  profile: { profile: Record<string, unknown> } | null;
  system: Record<string, unknown>;
}
interface Memory {
  id: string;
  kind: string;
  content: string;
  confidence: number;
  source: string | null;
}
interface AuditRow {
  id: number;
  actor: string;
  action: string;
  entityType: string | null;
  createdAt: string;
}

/** "45 21 * * *" ⇄ "21:45" for the simple daily jobs. */
const toTime = (cron: string) => {
  const m = cron.match(/^(\d{1,2}) (\d{1,2}) \* \* \*$/);
  return m ? `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}` : null;
};
const toCron = (time: string) => {
  const [h, m] = time.split(":");
  return `${Number(m)} ${Number(h)} * * *`;
};

export function SettingsPage() {
  const { data, reload } = useApi<SettingsData>("/settings");
  const goals = useApi<Goal[]>("/goals");
  const mems = useApi<Memory[]>("/memories");
  const auditLog = useApi<AuditRow[]>("/audit");
  const { run, busy } = useAction();
  const [schedule, setSchedule] = useState<Record<string, ScheduleEntry>>({});
  const [budget, setBudget] = useState(12);
  const [goalTitle, setGoalTitle] = useState("");
  const [memory, setMemory] = useState("");

  useEffect(() => {
    if (data) {
      setSchedule(data.schedule);
      setBudget(data.budget.monthlyUsd);
    }
  }, [data]);

  if (!data) return <p className="muted">Učitavam…</p>;

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <h1>Settings</h1>
      <div className="grid cols-2">
        <div className="card stack">
          <h2>⏰ Raspored (Europe/Podgorica)</h2>
          {Object.entries(schedule).map(([id, s]) => {
            const time = toTime(s.cron);
            return (
              <div key={id} className="spread">
                <label className="row" style={{ margin: 0, fontWeight: 400 }}>
                  <input type="checkbox" style={{ width: "auto" }} checked={s.enabled} onChange={(e) => setSchedule({ ...schedule, [id]: { ...s, enabled: e.target.checked } })} />
                  {s.label ?? id}
                </label>
                <div className="row">
                  {time ? (
                    <input type="time" style={{ width: 120 }} value={time} onChange={(e) => setSchedule({ ...schedule, [id]: { ...s, cron: toCron(e.target.value) } })} />
                  ) : (
                    <input style={{ width: 140 }} value={s.cron} onChange={(e) => setSchedule({ ...schedule, [id]: { ...s, cron: e.target.value } })} />
                  )}
                  <button className="btn sm" title="Pokreni sada" onClick={() => run(() => api(`/system/jobs/${id}/run`, { method: "POST" }), "Pokrenuto")}>
                    ▶
                  </button>
                </div>
              </div>
            );
          })}
          <div className="small muted">
            Sljedeće: {Object.entries(data.nextRuns).map(([k, v]) => (v ? `${k} ${fmtTime(v)}` : null)).filter(Boolean).join(" · ") || "scheduler nije aktivan"}
          </div>
          <button className="btn primary" disabled={busy} onClick={() => run(async () => { await api("/settings/schedule", { method: "PUT", json: schedule }); await reload(); }, "Raspored sačuvan")}>
            Sačuvaj raspored
          </button>
        </div>

        <div className="stack" style={{ gap: "1rem" }}>
          <div className="card stack">
            <h2>💰 Mjesečni AI budžet (USD)</h2>
            <input type="number" min={0} max={1000} step={1} value={budget} onChange={(e) => setBudget(Number(e.target.value))} />
            <p className="small muted">Na 100% staju svi agenti osim briefinga i check-in-a (rezerva +10%). Upozorenja na 50/80/100% stižu na Telegram.</p>
            <button className="btn primary" disabled={busy} onClick={() => run(() => api("/settings/budget", { method: "PUT", json: { monthlyUsd: budget, criticalOverrunFactor: data.budget.criticalOverrunFactor } }), "Budžet sačuvan")}>
              Sačuvaj budžet
            </button>
          </div>
          <div className="card">
            <h2>⚙️ Sistem</h2>
            <pre className="small" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{JSON.stringify(data.system, null, 2)}</pre>
          </div>
        </div>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <h2>🎯 Ciljevi</h2>
          <form
            className="row"
            style={{ flexWrap: "nowrap", marginBottom: "0.5rem" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (goalTitle.trim().length < 2) return;
              void run(async () => {
                await api("/goals", { json: { title: goalTitle, horizon: "month" } });
                setGoalTitle("");
                await goals.reload();
              });
            }}
          >
            <input value={goalTitle} onChange={(e) => setGoalTitle(e.target.value)} placeholder="Novi mjesečni cilj…" />
            <button className="btn">Dodaj</button>
          </form>
          <ul className="list">
            {goals.data?.map((g) => (
              <li key={g.id} className="spread small">
                <span>
                  {g.title} <span className="muted">· {g.horizon}</span>
                </span>
                <span className="row">
                  {g.targetValue != null && (
                    <input
                      type="number"
                      style={{ width: 70 }}
                      defaultValue={g.currentValue ?? 0}
                      onBlur={(e) => run(() => api(`/goals/${g.id}`, { method: "PATCH", json: { currentValue: Number(e.target.value) } }))}
                    />
                  )}
                  <select
                    style={{ width: 110 }}
                    value={g.status}
                    onChange={(e) => run(async () => { await api(`/goals/${g.id}`, { method: "PATCH", json: { status: e.target.value } }); await goals.reload(); })}
                  >
                    <option value="active">aktivan</option>
                    <option value="achieved">ostvaren</option>
                    <option value="paused">pauziran</option>
                    <option value="dropped">odbačen</option>
                  </select>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="card">
          <h2>🧠 Memorija</h2>
          <form
            className="row"
            style={{ flexWrap: "nowrap", marginBottom: "0.5rem" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (memory.trim().length < 2) return;
              void run(async () => {
                await api("/memories", { json: { kind: "preference", content: memory } });
                setMemory("");
                await mems.reload();
              });
            }}
          >
            <input value={memory} onChange={(e) => setMemory(e.target.value)} placeholder="Nova preferencija, npr. ne planiraj ništa nedjeljom" />
            <button className="btn">Sačuvaj</button>
          </form>
          <ul className="list small">
            {mems.data?.map((m) => (
              <li key={m.id} className="spread">
                <span>{m.content}</span>
                <span className="badge">{m.kind}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="card">
        <h2>📜 Audit log</h2>
        <ul className="list small">
          {auditLog.data?.slice(0, 40).map((a) => (
            <li key={a.id} className="spread">
              <span>
                <strong>{a.actor}</strong> · {a.action} {a.entityType && <span className="muted">({a.entityType})</span>}
              </span>
              <span className="muted">{fmtTime(a.createdAt)}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
