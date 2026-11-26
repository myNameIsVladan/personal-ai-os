import { useState } from "react";
import { api, AGENT_LABEL, fmtMinutes, STATUS_LABEL, type Task, type TaskStatus } from "../api";
import { StatusBadge, useAction, useApi } from "../lib";

const USER_COLUMNS: TaskStatus[] = ["backlog", "planned", "in_progress", "blocked", "completed"];
const AGENT_COLUMNS: TaskStatus[] = ["assigned", "in_progress", "in_review", "awaiting_approval", "blocked", "failed", "completed"];

export function TasksPage() {
  const [view, setView] = useState<"user" | "agent">("user");
  const { data, reload } = useApi<Task[]>(`/tasks?kind=${view}`, 15_000);
  const { run } = useAction();
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<Task["priority"]>("medium");
  const [scheduleToday, setScheduleToday] = useState(true);
  const [over, setOver] = useState<TaskStatus | null>(null);
  const columns = view === "user" ? USER_COLUMNS : AGENT_COLUMNS;

  const move = (id: string, status: TaskStatus) =>
    run(async () => {
      await api(`/tasks/${id}/status`, { json: { status } });
      await reload();
    });

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Zadaci & Kanban</h1>
        <div className="row">
          <button className={`btn ${view === "user" ? "primary" : ""}`} onClick={() => setView("user")}>
            Moji zadaci
          </button>
          <button className={`btn ${view === "agent" ? "primary" : ""}`} onClick={() => setView("agent")}>
            Task queue agenata
          </button>
        </div>
      </div>

      {view === "user" && (
        <form
          className="card row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            void run(async () => {
              await api("/tasks", {
                json: { title, priority, isUrgent: priority === "urgent", status: scheduleToday ? "planned" : "backlog", scheduledFor: scheduleToday ? new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Podgorica" }) : undefined },
              });
              setTitle("");
              await reload();
            }, "Zadatak dodat");
          }}
        >
          <input style={{ flex: 3, minWidth: 200 }} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Novi zadatak…" />
          <select style={{ flex: 1, minWidth: 120 }} value={priority} onChange={(e) => setPriority(e.target.value as Task["priority"])}>
            <option value="urgent">Hitno</option>
            <option value="high">Visok</option>
            <option value="medium">Srednji</option>
            <option value="low">Nizak</option>
          </select>
          <label className="row" style={{ margin: 0, fontWeight: 400 }}>
            <input type="checkbox" style={{ width: "auto" }} checked={scheduleToday} onChange={(e) => setScheduleToday(e.target.checked)} /> danas
          </label>
          <button className="btn primary">Dodaj</button>
        </form>
      )}

      <div className="kanban">
        {columns.map((col) => {
          const items = (data ?? []).filter((t) => t.status === col);
          return (
            <div
              key={col}
              className={`column ${over === col ? "over" : ""}`}
              onDragOver={(e) => {
                if (view !== "user") return;
                e.preventDefault();
                setOver(col);
              }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => {
                setOver(null);
                const id = e.dataTransfer.getData("text/plain");
                if (id) void move(id, col);
              }}
            >
              <h3>
                {STATUS_LABEL[col]} <span>{items.length}</span>
              </h3>
              {items.map((t) => (
                <div key={t.id} className="task-card" draggable={view === "user"} onDragStart={(e) => e.dataTransfer.setData("text/plain", t.id)}>
                  <div className="title">{t.title}</div>
                  <div className="row small muted" style={{ marginTop: "0.25rem" }}>
                    <span className={`badge ${t.priority === "urgent" ? "bad" : t.priority === "high" ? "warn" : ""}`}>{t.priority}</span>
                    {t.scheduledFor && <span>{t.scheduledFor}</span>}
                    {t.estimatedMinutes && <span>{fmtMinutes(t.estimatedMinutes)}</span>}
                    {t.agentId && <span>{AGENT_LABEL[t.agentId]}</span>}
                    {t.kind === "agent" && t.attempts > 0 && (
                      <span>
                        pokušaj {t.attempts}/{t.maxAttempts}
                      </span>
                    )}
                  </div>
                  {t.resultSummary && <div className="small" style={{ marginTop: "0.3rem" }}>{t.resultSummary.slice(0, 160)}</div>}
                  {t.lastError && t.status !== "completed" && <div className="small error">{t.lastError.slice(0, 160)}</div>}
                  {view === "agent" && (t.status === "failed" || t.status === "blocked") && (
                    <button className="btn sm" style={{ marginTop: "0.35rem" }} onClick={() => void move(t.id, "assigned")}>
                      ↻ Pokušaj ponovo
                    </button>
                  )}
                  {view === "user" && t.status !== "completed" && (
                    <div className="row" style={{ marginTop: "0.35rem" }}>
                      <button className="btn sm" onClick={() => void move(t.id, "completed")}>
                        ✓
                      </button>
                      <button className="btn sm ghost" onClick={() => void move(t.id, "cancelled")}>
                        Otkaži
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {items.length === 0 && <div className="empty small" style={{ padding: "0.3rem" }}>—</div>}
            </div>
          );
        })}
      </div>
      <p className="muted small">
        {view === "user" ? "Prevuci karticu u drugu kolonu da promijeniš status." : "Agentima upravlja runner: retry sa backoff-om, timeout, review Chief Managera i odobrenja."}
        {" "}Statusi: <StatusBadge status="in_review" /> <StatusBadge status="awaiting_approval" />
      </p>
    </div>
  );
}
