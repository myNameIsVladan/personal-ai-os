import { useState } from "react";
import { api, AGENT_LABEL, fmtTime, type Approval } from "../api";
import { StatusBadge, useAction, useApi } from "../lib";

export function ApprovalsPage() {
  const { data, reload } = useApi<Approval[]>("/approvals", 20_000);
  const { run, busy } = useAction();
  const [confirm, setConfirm] = useState<Record<string, string>>({});
  const pending = (data ?? []).filter((a) => a.status === "pending");
  const history = (data ?? []).filter((a) => a.status !== "pending");

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Approval Center</h1>
        <span className="muted small">Level 2: spoljne akcije · Level 3: rizične akcije (potrebna potvrda „POTVRĐUJEM“)</span>
      </div>

      <div className="card">
        <h2>Čeka odluku ({pending.length})</h2>
        {pending.length === 0 && <p className="empty">Ništa ne čeka tvoje odobrenje. U fazi 1 agenti nemaju spoljne akcije; ovdje će stizati mejlovi, ponude i prijave iz faze 2.</p>}
        <ul className="list">
          {pending.map((a) => (
            <li key={a.id} className="stack">
              <div className="spread">
                <strong>{a.title}</strong>
                <span className={`badge ${a.level === 3 ? "bad" : "warn"}`}>Level {a.level}</span>
              </div>
              <div className="small muted">
                {AGENT_LABEL[a.agentId] ?? a.agentId} · {a.actionType} · {fmtTime(a.createdAt)}
                {a.expiresAt && ` · ističe ${fmtTime(a.expiresAt)}`}
              </div>
              {a.description && <div className="small pre">{a.description}</div>}
              <pre className="small" style={{ background: "var(--panel-2)", padding: "0.5rem", borderRadius: 8, overflowX: "auto" }}>
                {JSON.stringify(a.payload, null, 2)}
              </pre>
              <div className="row">
                {a.level === 3 && (
                  <input style={{ maxWidth: 200 }} placeholder="Upiši POTVRĐUJEM" value={confirm[a.id] ?? ""} onChange={(e) => setConfirm({ ...confirm, [a.id]: e.target.value })} />
                )}
                <button className="btn primary" disabled={busy} onClick={() => run(async () => { await api(`/approvals/${a.id}/approve`, { json: { confirmation: confirm[a.id] } }); await reload(); }, "Odobreno")}>
                  Odobri
                </button>
                <button className="btn" disabled={busy} onClick={() => run(async () => { await api(`/approvals/${a.id}/reject`, { json: {} }); await reload(); }, "Odbijeno")}>
                  Odbij
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="card">
        <h2>Istorija</h2>
        {history.length === 0 && <p className="empty">Prazno.</p>}
        <ul className="list">
          {history.map((a) => (
            <li key={a.id} className="spread small">
              <span>
                {a.title} <span className="muted">· {a.actionType}</span>
              </span>
              <StatusBadge status={a.status} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
