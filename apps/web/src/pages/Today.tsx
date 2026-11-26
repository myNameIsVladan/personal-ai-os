import { api, AGENT_LABEL, fmtMinutes, fmtTime, type Overview } from "../api";
import { Progress, StatusBadge, useAction, useApi } from "../lib";

export function TodayPage({ go }: { go: (p: "chat" | "tasks" | "learning" | "checkin" | "approvals" | "agents") => void }) {
  const { data, error, reload } = useApi<Overview>("/overview", 20_000);
  const { run, busy } = useAction();
  if (error) return <div className="banner bad">{error}</div>;
  if (!data) return <p className="muted">Učitavam…</p>;
  const { plan, budget, stats } = data;
  const done = data.todayTasks.filter((t) => t.status === "completed").length;

  const toggle = (id: string, completed: boolean) =>
    run(async () => {
      await api(`/tasks/${id}/status`, { json: { status: completed ? "planned" : "completed" } });
      await reload();
    });

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <div>
          <h1>Today · {data.today}</h1>
          <span className="muted small">
            {data.llmMode === "mock" ? "⚠️ MOCK režim — bez ANTHROPIC_API_KEY agenti vraćaju simulirane odgovore" : "AI: Anthropic API"}
          </span>
        </div>
        <div className="row">
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api("/plans/generate", { method: "POST" });
                for (const ms of [3000, 8000, 20000, 45000]) window.setTimeout(() => void reload(), ms);
              }, "Generišem plan…")
            }
          >
            ↻ Generiši plan
          </button>
          <button className="btn primary" onClick={() => go("chat")}>
            Pitaj Managera
          </button>
        </div>
      </div>

      <div className="grid cols-4">
        <div className="card tight">
          <div className="muted small">Zadaci danas</div>
          <div className="stat">
            {done}/{data.todayTasks.length}
          </div>
        </div>
        <div className="card tight">
          <div className="muted small">Rad (7 dana)</div>
          <div className="stat">{fmtMinutes(stats.minutesWorked)}</div>
          <div className="muted small">niz: {stats.streak} dana</div>
        </div>
        <div className="card tight">
          <div className="muted small">Rezultati (7 dana)</div>
          <div className="stat">{stats.tasksCompleted}</div>
          <div className="muted small">
            zadataka · {stats.lessonsCompleted} lekcija · {stats.outreachDays} dana outreach-a
          </div>
        </div>
        <div className="card tight">
          <div className="muted small">AI budžet {budget.month}</div>
          <div className="stat">${budget.spentUsd.toFixed(2)}</div>
          <Progress value={budget.spentUsd} max={budget.limitUsd} />
          <div className="muted small">od ${budget.limitUsd.toFixed(2)}</div>
        </div>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <div className="card-head">
            <h2>🎯 Prioriteti dana</h2>
            {plan?.isMock && <span className="badge warn">MOCK</span>}
          </div>
          {plan ? (
            <>
              <p>
                <strong>{plan.mainGoal}</strong>
              </p>
              <ul className="list">
                {data.todayTasks.map((t) => (
                  <li key={t.id} className="spread">
                    <label className="row" style={{ fontWeight: 400, margin: 0, cursor: "pointer" }}>
                      <input type="checkbox" style={{ width: "auto" }} checked={t.status === "completed"} onChange={() => toggle(t.id, t.status === "completed")} />
                      <span style={{ textDecoration: t.status === "completed" ? "line-through" : undefined }}>{t.title}</span>
                    </label>
                    <span className="muted small">{fmtMinutes(t.estimatedMinutes)}</span>
                  </li>
                ))}
              </ul>
              <div className="stack small" style={{ marginTop: "0.75rem" }}>
                <div>📚 {plan.learningPlan}</div>
                <div>🛠 {plan.projectPlan}</div>
                <div>💼 {plan.opportunities}</div>
                <div>📈 {plan.marketHighlights}</div>
              </div>
            </>
          ) : (
            <p className="empty">Plan za danas još nije generisan (zakazano u 10:30). Klikni „Generiši plan“.</p>
          )}
        </div>

        <div className="stack" style={{ gap: "1rem" }}>
          <div className="card">
            <div className="card-head">
              <h2>✋ Čeka tvoje odobrenje</h2>
              <button className="btn sm" onClick={() => go("approvals")}>
                Otvori
              </button>
            </div>
            {data.pendingApprovals.length ? (
              <ul className="list">
                {data.pendingApprovals.slice(0, 4).map((a) => (
                  <li key={a.id} className="spread">
                    <span>{a.title}</span>
                    <span className={`badge ${a.level === 3 ? "bad" : "warn"}`}>L{a.level}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">Ništa ne čeka odobrenje.</p>
            )}
          </div>
          <div className="card">
            <div className="card-head">
              <h2>🤖 Agenti rade</h2>
              <button className="btn sm" onClick={() => go("agents")}>
                Activity
              </button>
            </div>
            {data.agentTasks.length ? (
              <ul className="list">
                {data.agentTasks.slice(0, 5).map((t) => (
                  <li key={t.id} className="spread">
                    <span>
                      <span className="muted small">{AGENT_LABEL[t.agentId ?? ""] ?? t.agentId}</span> · {t.title}
                    </span>
                    <StatusBadge status={t.status} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty">Nema aktivnih zadataka agenata.</p>
            )}
          </div>
          <div className="card">
            <div className="card-head">
              <h2>📚 Učenje & check-in</h2>
            </div>
            <div className="spread">
              <span>{data.lesson ? data.lesson.title : "Lekcija nije pripremljena"}</span>
              <button className="btn sm" onClick={() => go("learning")}>
                Learning
              </button>
            </div>
            <div className="spread" style={{ marginTop: "0.5rem" }}>
              <span>Večernji check-in: {data.checkin ? <StatusBadge status={data.checkin.status} /> : <span className="muted">nije počeo</span>}</span>
              <button className="btn sm" onClick={() => go("checkin")}>
                Check-in
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <h2>📈 Napredak prema ciljevima</h2>
          <ul className="list">
            {data.goals.map((g) => (
              <li key={g.id}>
                <div className="spread small">
                  <span>{g.title}</span>
                  <span className="muted">
                    {g.currentValue ?? 0}/{g.targetValue ?? "?"} {g.unit}
                  </span>
                </div>
                {g.targetValue ? <Progress value={g.currentValue ?? 0} max={g.targetValue} /> : null}
              </li>
            ))}
          </ul>
        </div>
        <div className="card">
          <h2>🔔 Obavještenja</h2>
          {data.notifications.length ? (
            <ul className="list">
              {data.notifications.slice(0, 6).map((n) => (
                <li key={n.id}>
                  <div className="spread small">
                    <strong>{n.title}</strong>
                    <span className="muted">{fmtTime(n.createdAt)}</span>
                  </div>
                  <div className="small muted pre">{n.body.slice(0, 220)}</div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="empty">Nema novih obavještenja.</p>
          )}
          {data.notifications.length > 0 && (
            <button className="btn sm" onClick={() => run(async () => { await api("/notifications/read-all", { method: "POST" }); await reload(); })}>
              Označi sve kao pročitano
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
