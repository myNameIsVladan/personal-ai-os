import { useState } from "react";
import { api, type Lesson } from "../api";
import { Markdown, Progress, useAction, useApi } from "../lib";

interface Roadmap {
  id: string;
  title: string;
  goal: string | null;
  justification: string | null;
  status: string;
  currentStep: number;
  steps: { title: string; description: string; estimatedHours: number; practicalProject?: string; status: string; resources: { title: string; url?: string }[] }[];
}
interface Card {
  id: string;
  prompt: string;
  answer: string;
}
interface Journal {
  id: string;
  date: string;
  topic: string;
  source: string;
  minutes: number | null;
}
interface LearningData {
  roadmaps: Roadmap[];
  lesson: Lesson | null;
  recentLessons: Lesson[];
  dueCards: Card[];
  journal: Journal[];
}

export function LearningPage() {
  const { data, reload } = useApi<LearningData>("/learning", 30_000);
  const { run, busy } = useAction();
  const [skill, setSkill] = useState("");
  const [goal, setGoal] = useState("");
  const [showAnswers, setShowAnswers] = useState(false);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [entry, setEntry] = useState("");

  if (!data) return <p className="muted">Učitavam…</p>;
  const lesson = data.lesson;

  return (
    <div className="stack" style={{ gap: "1rem" }}>
      <div className="topbar">
        <h1>Learning Center</h1>
        <button className="btn" disabled={busy} onClick={() =>
            run(async () => {
              await api("/system/jobs/prepare_learning/run", { method: "POST" });
              for (const ms of [3000, 8000, 20000, 45000]) window.setTimeout(() => void reload(), ms);
            }, "Learning agent priprema lekciju…")
          }>
          Pripremi lekciju sada
        </button>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <div className="card-head">
            <h2>📖 Današnja lekcija</h2>
            {lesson && <span className={`badge ${lesson.status === "completed" ? "ok" : ""}`}>{lesson.status}</span>}
          </div>
          {lesson ? (
            <>
              <h3>{lesson.title}</h3>
              <Markdown text={lesson.content} />
              {lesson.exercise && (
                <>
                  <h3 style={{ marginTop: "1rem" }}>🛠 Vježba</h3>
                  <Markdown text={lesson.exercise} />
                </>
              )}
              {lesson.quiz.length > 0 && (
                <>
                  <div className="spread" style={{ marginTop: "1rem" }}>
                    <h3>❓ Kviz</h3>
                    <button className="btn sm" onClick={() => setShowAnswers(!showAnswers)}>
                      {showAnswers ? "Sakrij odgovore" : "Prikaži odgovore"}
                    </button>
                  </div>
                  <ol>
                    {lesson.quiz.map((q, i) => (
                      <li key={i} style={{ marginBottom: "0.5rem" }}>
                        {q.question}
                        {q.options && q.options.length > 0 && <div className="small muted">{q.options.join(" · ")}</div>}
                        {showAnswers && (
                          <div className="small" style={{ color: "var(--ok)" }}>
                            ✓ {q.answer} {q.explanation && <span className="muted">— {q.explanation}</span>}
                          </div>
                        )}
                      </li>
                    ))}
                  </ol>
                </>
              )}
              {lesson.status !== "completed" && (
                <button className="btn primary" onClick={() => run(async () => { await api(`/learning/lessons/${lesson.id}/complete`, { json: {} }); await reload(); }, "Lekcija završena i upisana u dnevnik")}>
                  ✓ Završio sam lekciju
                </button>
              )}
            </>
          ) : (
            <p className="empty">
              Za danas nema lekcije. {data.roadmaps.some((r) => r.status === "active") ? "Pokreni „Pripremi lekciju sada“." : "Prvo napravi roadmap (desno)."}
            </p>
          )}
        </div>

        <div className="stack" style={{ gap: "1rem" }}>
          <div className="card">
            <h2>🔁 Ponavljanje ({data.dueCards.length})</h2>
            {data.dueCards.length === 0 ? (
              <p className="empty">Nema kartica za danas.</p>
            ) : (
              <ul className="list">
                {data.dueCards.slice(0, 5).map((c) => (
                  <li key={c.id}>
                    <div>{c.prompt}</div>
                    {revealed === c.id ? (
                      <>
                        <div className="small" style={{ color: "var(--ok)", margin: "0.3rem 0" }}>{c.answer}</div>
                        <div className="row">
                          {[
                            [1, "Nijesam znao"],
                            [3, "Teško"],
                            [4, "Dobro"],
                            [5, "Lako"],
                          ].map(([q, label]) => (
                            <button key={q} className="btn sm" onClick={() => run(async () => { await api(`/learning/reviews/${c.id}`, { json: { quality: q } }); setRevealed(null); await reload(); })}>
                              {label}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <button className="btn sm" onClick={() => setRevealed(c.id)}>
                        Prikaži odgovor
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form
            className="card stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (skill.trim().length < 2) return;
              void run(async () => {
                await api("/learning/roadmaps", { json: { skill, goal: goal || undefined } });
                setSkill("");
                setGoal("");
                for (const ms of [4000, 10000, 25000, 60000]) window.setTimeout(() => void reload(), ms);
              }, "Learning agent pravi roadmap — pojaviće se za minut.");
            }}
          >
            <h2>🗺 Novi learning roadmap</h2>
            <input value={skill} onChange={(e) => setSkill(e.target.value)} placeholder="Vještina, npr. Next.js App Router" />
            <input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Cilj (opciono), npr. SaaS za portfolio" />
            <button className="btn primary" disabled={busy}>
              Delegiraj Learning agentu
            </button>
          </form>
        </div>
      </div>

      <div className="card">
        <h2>🗺 Roadmap-ovi</h2>
        {data.roadmaps.length === 0 && <p className="empty">Još nema roadmap-ova.</p>}
        {data.roadmaps.map((r) => (
          <div key={r.id} style={{ marginBottom: "1rem" }}>
            <div className="spread">
              <h3>{r.title}</h3>
              <div className="row">
                <span className="badge">{r.status}</span>
                {r.status === "active" && (
                  <button className="btn sm" onClick={() => run(async () => { await api(`/learning/roadmaps/${r.id}/advance`, { method: "POST" }); await reload(); }, "Korak završen")}>
                    Završi trenutni korak
                  </button>
                )}
              </div>
            </div>
            {r.justification && <p className="small muted">{r.justification}</p>}
            <Progress value={r.currentStep} max={r.steps.length} />
            <ol className="small" style={{ marginTop: "0.5rem" }}>
              {r.steps.map((s, i) => (
                <li key={i} style={{ opacity: s.status === "done" ? 0.55 : 1, fontWeight: i === r.currentStep ? 700 : 400 }}>
                  {s.title} <span className="muted">({s.estimatedHours}h)</span>
                  {s.practicalProject && <div className="muted">↳ {s.practicalProject}</div>}
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>

      <div className="card">
        <div className="card-head">
          <h2>📓 Learning Journal</h2>
        </div>
        <form
          className="row"
          style={{ flexWrap: "nowrap", marginBottom: "0.5rem" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (entry.trim().length < 2) return;
            void run(async () => {
              await api("/learning/journal", { json: { topic: entry } });
              setEntry("");
              await reload();
            });
          }}
        >
          <input value={entry} onChange={(e) => setEntry(e.target.value)} placeholder="Šta si naučio?" />
          <button className="btn">Upiši</button>
        </form>
        <ul className="list">
          {data.journal.map((j) => (
            <li key={j.id} className="spread small">
              <span>{j.topic}</span>
              <span className="muted">
                {j.date} · {j.source}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
