import { useEffect, useState } from "react";
import { api, fmtMinutes } from "../api";
import { StatusBadge, useAction, useApi } from "../lib";

interface Log {
  date: string;
  status: string;
  completed: string | null;
  learned: string | null;
  minutesWorked: number | null;
  obstacles: string | null;
  outreach: string | null;
  continueTomorrow: string | null;
  answers: string[];
  source: string | null;
}
interface CheckinData {
  date: string;
  questions: string[];
  log: Log | null;
  history: Log[];
}

export function CheckinPage() {
  const { data, reload } = useApi<CheckinData>("/checkin");
  const { run, busy } = useAction();
  const [answers, setAnswers] = useState<string[]>([]);

  useEffect(() => {
    if (data) setAnswers(data.questions.map((_, i) => data.log?.answers[i] ?? ""));
  }, [data]);

  if (!data) return <p className="muted">Učitavam…</p>;

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Večernji check-in · {data.date}</h1>
        {data.log && <StatusBadge status={data.log.status} />}
      </div>
      <form
        className="card stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api("/checkin", { json: { date: data.date, answers } });
            await reload();
          }, "Check-in sačuvan");
        }}
      >
        <p className="muted small">Isti check-in stiže na Telegram u 21:45. Ako nemaš odgovor, ostavi prazno — sistem nikad ne izmišlja rezultate.</p>
        {data.questions.map((q, i) => (
          <div key={q}>
            <label>{q}</label>
            <textarea value={answers[i] ?? ""} onChange={(e) => setAnswers(answers.map((a, j) => (j === i ? e.target.value : a)))} rows={i === 2 ? 1 : 2} />
          </div>
        ))}
        <button className="btn primary" disabled={busy}>
          Sačuvaj check-in
        </button>
      </form>

      <div className="card">
        <h2>Posljednje 2 sedmice</h2>
        <ul className="list">
          {data.history.map((l) => (
            <li key={l.date}>
              <div className="spread">
                <strong>{l.date}</strong>
                <span className="row">
                  <span className="muted small">{fmtMinutes(l.minutesWorked)}</span>
                  <StatusBadge status={l.status} />
                </span>
              </div>
              {l.status === "no_data" ? (
                <div className="small muted">Nema podataka — check-in nije popunjen.</div>
              ) : (
                <div className="small">
                  {l.completed && <div>✅ {l.completed}</div>}
                  {l.learned && <div>📚 {l.learned}</div>}
                  {l.obstacles && <div>⚠️ {l.obstacles}</div>}
                  {l.continueTomorrow && <div>➡️ {l.continueTomorrow}</div>}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
