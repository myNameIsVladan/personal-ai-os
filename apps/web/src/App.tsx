import { useEffect, useState, type ReactNode } from "react";
import { api, setUnauthorizedHandler } from "./api";
import { useApi } from "./lib";
import { AgentsPage } from "./pages/Agents";
import { AnalyticsPage } from "./pages/Analytics";
import { ApprovalsPage } from "./pages/Approvals";
import { ChatPage } from "./pages/Chat";
import { CheckinPage } from "./pages/Checkin";
import { LearningPage } from "./pages/Learning";
import { SettingsPage } from "./pages/Settings";
import { TasksPage } from "./pages/Tasks";
import { TodayPage } from "./pages/Today";

type Page = "today" | "chat" | "tasks" | "learning" | "checkin" | "approvals" | "agents" | "analytics" | "settings";

const NAV: { section: string; items: { id: Page | string; label: string; phase?: number }[] }[] = [
  {
    section: "Danas",
    items: [
      { id: "today", label: "Today Overview" },
      { id: "chat", label: "AI Manager Chat" },
      { id: "tasks", label: "Zadaci & Kanban" },
      { id: "checkin", label: "Check-in" },
    ],
  },
  {
    section: "Razvoj",
    items: [
      { id: "learning", label: "Learning Center" },
      { id: "projects", label: "Projects", phase: 3 },
    ],
  },
  {
    section: "Prilike",
    items: [
      { id: "crm", label: "Client CRM", phase: 2 },
      { id: "jobs", label: "Job Tracker", phase: 2 },
      { id: "market", label: "Market Intelligence", phase: 2 },
      { id: "ideas", label: "Business Ideas", phase: 3 },
    ],
  },
  {
    section: "Sistem",
    items: [
      { id: "approvals", label: "Approval Center" },
      { id: "agents", label: "Agent Activity" },
      { id: "analytics", label: "Analytics" },
      { id: "settings", label: "Settings" },
    ],
  },
];

function pageFromHash(): Page {
  const h = window.location.hash.replace(/^#\/?/, "") as Page;
  return (["today", "chat", "tasks", "learning", "checkin", "approvals", "agents", "analytics", "settings"] as Page[]).includes(h) ? h : "today";
}

export function App() {
  const [auth, setAuth] = useState<"unknown" | "in" | "out">("unknown");
  const [page, setPage] = useState<Page>(pageFromHash());
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    setUnauthorizedHandler(() => setAuth("out"));
    api<{ authenticated: boolean }>("/auth/status")
      .then((s) => setAuth(s.authenticated ? "in" : "out"))
      .catch(() => setAuth("out"));
    const onHash = () => setPage(pageFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (auth === "unknown") return null;
  if (auth === "out") return <Login onDone={() => setAuth("in")} />;

  const go = (p: Page) => {
    window.location.hash = `/${p}`;
    setMenuOpen(false);
  };

  return (
    <div className="layout">
      <aside className={`sidebar ${menuOpen ? "open" : ""}`}>
        <div className="brand">
          <img src="/favicon.svg" alt="" /> Personal AI OS
        </div>
        <nav className="nav">
          {NAV.map((s) => (
            <div key={s.section}>
              <div className="nav-section">{s.section}</div>
              {s.items.map((i) =>
                i.phase ? (
                  <button key={i.id} className="disabled" title={`Dolazi u fazi ${i.phase}`}>
                    {i.label} <span className="badge">Faza {i.phase}</span>
                  </button>
                ) : (
                  <button key={i.id} className={page === i.id ? "active" : ""} onClick={() => go(i.id as Page)}>
                    {i.label}
                    {i.id === "approvals" && <ApprovalCount />}
                  </button>
                ),
              )}
            </div>
          ))}
        </nav>
      </aside>
      <main className="main">
        <button className="btn menu-btn" onClick={() => setMenuOpen(!menuOpen)} style={{ marginBottom: "0.75rem" }}>
          ☰ Meni
        </button>
        <SystemBanner />
        <Router page={page} go={go} />
      </main>
    </div>
  );
}

function Router({ page, go }: { page: Page; go: (p: Page) => void }): ReactNode {
  switch (page) {
    case "today":
      return <TodayPage go={go} />;
    case "chat":
      return <ChatPage />;
    case "tasks":
      return <TasksPage />;
    case "learning":
      return <LearningPage />;
    case "checkin":
      return <CheckinPage />;
    case "approvals":
      return <ApprovalsPage />;
    case "agents":
      return <AgentsPage />;
    case "analytics":
      return <AnalyticsPage />;
    case "settings":
      return <SettingsPage />;
  }
}

function ApprovalCount() {
  const { data } = useApi<{ status: string }[]>("/approvals", 30_000);
  const n = data?.filter((a) => a.status === "pending").length ?? 0;
  return n ? <span className="badge warn">{n}</span> : null;
}

function SystemBanner() {
  const { data } = useApi<{ emergencyStop: boolean }>("/health", 15_000);
  if (!data?.emergencyStop) return null;
  return <div className="banner bad">🛑 Emergency stop je aktivan — agenti i zakazani poslovi su zaustavljeni. Isključi ga u Agent Activity.</div>;
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="login">
      <form
        className="card stack"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api("/auth/login", { json: { password } });
            onDone();
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <div className="brand">
          <img src="/favicon.svg" alt="" /> Personal AI OS
        </div>
        <label htmlFor="pw">Lozinka</label>
        <input id="pw" type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn primary" type="submit">
          Prijavi se
        </button>
        {error && <div className="error">{error}</div>}
      </form>
    </div>
  );
}
