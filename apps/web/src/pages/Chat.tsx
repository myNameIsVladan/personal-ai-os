import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useApi, useToast } from "../lib";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  channel: string;
  metadata: { createdTasks?: { title: string }[]; delegated?: { title: string; agentId: string }[]; notes?: string[] };
}

const SUGGESTIONS = [
  "Šta danas treba da radim?",
  "Daj mi ideju za novi projekat.",
  "Šta trenutno rade agenti?",
  "Analiziraj moj napredak.",
  "Napravi roadmap za Next.js",
  "Promijeni moj plan za ovu sedmicu.",
];

export function ChatPage() {
  const { data, reload } = useApi<ChatMessage[]>("/chat");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const toast = useToast();
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Block body: newer browsers return a Promise from scrollIntoView, which React would treat as a cleanup.
    end.current?.scrollIntoView({ behavior: "smooth" });
  }, [data, pending]);

  const send = async (message: string) => {
    if (!message.trim() || sending) return;
    setSending(true);
    setPending(message);
    setText("");
    try {
      await api("/chat", { json: { message } });
      await reload();
    } catch (e) {
      toast(`Greška: ${(e as Error).message}`);
      setText(message);
    } finally {
      setPending(null);
      setSending(false);
    }
  };

  return (
    <div className="chat">
      <div className="topbar">
        <h1>AI Manager Chat</h1>
        <span className="muted small">Isti razgovor kao na Telegramu</span>
      </div>
      <div className="messages">
        {data?.length === 0 && !pending && <p className="empty">Napiši Chief Manageru šta ti treba — planiranje, delegiranje, analiza napretka.</p>}
        {data?.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.content}
            {m.role === "assistant" && (m.metadata.createdTasks?.length || m.metadata.delegated?.length || m.metadata.notes?.length) ? (
              <div className="small" style={{ marginTop: "0.4rem", opacity: 0.85 }}>
                {m.metadata.createdTasks?.map((t) => <div key={t.title}>📝 {t.title}</div>)}
                {m.metadata.delegated?.map((t) => (
                  <div key={t.title}>
                    🤖 {t.title} → {t.agentId}
                  </div>
                ))}
                {m.metadata.notes?.map((n) => <div key={n}>ℹ️ {n}</div>)}
              </div>
            ) : null}
            {m.channel === "telegram" && <div className="small" style={{ opacity: 0.6 }}>via Telegram</div>}
          </div>
        ))}
        {pending && (
          <>
            <div className="msg user">{pending}</div>
            <div className="msg assistant muted">Razmišljam…</div>
          </>
        )}
        <div ref={end} />
      </div>
      <div className="chips">
        {SUGGESTIONS.map((s) => (
          <button key={s} className="chip" onClick={() => void send(s)} disabled={sending}>
            {s}
          </button>
        ))}
      </div>
      <form
        className="row"
        style={{ flexWrap: "nowrap" }}
        onSubmit={(e) => {
          e.preventDefault();
          void send(text);
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Poruka za Chief Managera…" maxLength={4000} />
        <button className="btn primary" disabled={sending || !text.trim()}>
          Pošalji
        </button>
      </form>
    </div>
  );
}
