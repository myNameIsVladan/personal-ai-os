import { useState } from "react";
import { api, AGENT_LABEL, fmtTime, type AgentRun } from "../api";
import { StatusBadge, useAction, useApi } from "../lib";

interface AgentInfo {
  id: string;
  code: string;
  name: string;
  role: string;
  phase: number;
  status: string;
  dailyBudgetUsd: number;
  spentTodayUsd: number;
  allowedActions: string[];
  memoryScopes: string[];
  responsibilities: string[];
  successCriteria: string[];
}

export function AgentsPage() {
  const { data, reload } = useApi<{ agents: AgentInfo[]; runs: AgentRun[]; handlers: string[] }>("/agents", 10_000);
  const health = useApi<{ emergencyStop: boolean }>("/health", 10_000);
  const { run, busy } = useAction();
  const [open, setOpen] = useState<string | null>(null);
  const stopped = health.data?.emergencyStop ?? false;

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Agent Activity</h1>
        <button
          className={`btn ${stopped ? "primary" : "danger"}`}
          disabled={busy}
          onClick={() =>
            run(async () => {
              await api("/system/emergency-stop", { json: { active: !stopped } });
              await health.reload();
            }, stopped ? "Sistem nastavlja sa radom" : "Emergency stop aktiviran")
          }
        >
          {stopped ? "▶ Nastavi rad" : "🛑 Emergency stop"}
        </button>
      </div>

      <div className="grid cols-3">
        {data?.agents.map((a) => (
          <div key={a.id} className="card">
            <div className="card-head">
              <div>
                <div className="muted small">{a.code}</div>
                <h2 style={{ margin: 0 }}>{a.name}</h2>
              </div>
              {a.phase > 1 ? <span className="badge">Faza {a.phase}</span> : <StatusBadge status={a.status} />}
            </div>
            <p className="small">{a.role}</p>
            <div className="small muted">
              Danas: ${a.spentTodayUsd.toFixed(3)} / ${a.dailyBudgetUsd.toFixed(2)}
            </div>
            <div className="row" style={{ marginTop: "0.5rem" }}>
              {a.phase === 1 && (
                <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api(`/agents/${a.id}/${a.status === "active" ? "pause" : "resume"}`, { method: "POST" }); await reload(); })}>
                  {a.status === "active" ? "⏸ Pauziraj" : "▶ Nastavi"}
                </button>
              )}
              <button className="btn sm ghost" onClick={() => setOpen(open === a.id ? null : a.id)}>
                {open === a.id ? "Sakrij" : "Detalji"}
              </button>
            </div>
            {open === a.id && (
              <div className="small" style={{ marginTop: "0.5rem" }}>
                <strong>Odgovornosti</strong>
                <ul>{a.responsibilities.map((r) => <li key={r}>{r}</li>)}</ul>
                <strong>Kriterijumi uspjeha</strong>
                <ul>{a.successCriteria.map((r) => <li key={r}>{r}</li>)}</ul>
                <strong>Dozvoljene akcije</strong>
                <div className="row" style={{ margin: "0.25rem 0 0.5rem" }}>
                  {a.allowedActions.map((x) => <span key={x} className="badge">{x}</span>)}
                </div>
                <strong>Pristup memoriji</strong>
                <div className="row" style={{ marginTop: "0.25rem" }}>
                  {a.memoryScopes.map((x) => <span key={x} className="badge accent">{x}</span>)}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="card">
        <h2>Posljednja izvršavanja</h2>
        {data?.runs.length === 0 && <p className="empty">Još nema izvršavanja.</p>}
        <ul className="list">
          {data?.runs.map((r) => (
            <li key={r.id}>
              <div className="spread">
                <span>
                  <strong>{AGENT_LABEL[r.agentId] ?? r.agentId}</strong> <span className="muted small">· {r.kind}</span>
                </span>
                <span className="row small">
                  <span className="muted">{fmtTime(r.startedAt)}</span>
                  {r.costUsd > 0 && <span className="muted">${r.costUsd.toFixed(4)}</span>}
                  {r.model && <span className="badge">{r.model}</span>}
                  <StatusBadge status={r.status} />
                </span>
              </div>
              {r.outputSummary && <div className="small">{r.outputSummary}</div>}
              {r.error && <div className="small error">{r.error}</div>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
