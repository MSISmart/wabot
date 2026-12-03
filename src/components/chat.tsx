"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Msg = {
  id: string; direction: "in" | "out"; kind: string; body: string; status: string; sentBy: string; error: string | null; at: string;
  payload: null | { type?: string; buttons?: { id: string; title: string }[]; rows?: { id: string; title: string; description?: string }[]; button?: string; link?: string; caption?: string; mediaUrl?: string };
};

/** Shrinks a picture in the browser so a phone photo uploads fast (max 1280px, JPEG). */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail; i.src = url; });
    const k = Math.min(1, 1280 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    let q = 0.82, out = c.toDataURL("image/jpeg", q);
    while (out.length > 1_400_000 && q > 0.4) { q -= 0.15; out = c.toDataURL("image/jpeg", q); }
    return out;
  } finally { URL.revokeObjectURL(url); }
}

const time = (iso: string) => new Date(iso).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });

/**
 * One chat view for two jobs:
 *  - "sim": the user plays the customer against the real engine. Buttons are tappable.
 *  - "inbox": the user reads a real conversation and answers as the business.
 */
export function Chat({ businessId, conversationId: initial, mode, as = "student", placeholder, images = false, resetLabel = "שיחה חדשה" }: {
  businessId: string; conversationId: string | null; mode: "sim" | "inbox"; as?: "student" | "instructor"; placeholder?: string;
  /** Simulator only: lets the user send pictures (ID, SMS screenshots). */
  images?: boolean; resetLabel?: string;
}) {
  const [cid, setCid] = useState(initial);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [openList, setOpenList] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const count = useRef(0);

  const load = useCallback(async (id: string | null) => {
    if (!id) { setMsgs([]); return; }
    const r = await fetch(`/api/b/${businessId}/conversations/${id}`, { cache: "no-store" });
    if (r.ok) setMsgs((await r.json()).messages);
  }, [businessId]);

  useEffect(() => {
    if (mode === "sim" && !initial) {
      fetch(`/api/b/${businessId}/simulate?as=${as}`).then((r) => r.json()).then((j) => { setCid(j.conversationId); load(j.conversationId); });
    } else load(cid);
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (!cidRef.current && mode === "sim") fetch(`/api/b/${businessId}/simulate?as=${as}`).then((r) => r.json()).then((j) => { if (j.conversationId) { setCid(j.conversationId); load(j.conversationId); } });
      else load(cidRef.current);
    }, 2500);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const cidRef = useRef(cid);
  cidRef.current = cid;

  useEffect(() => {
    if (msgs.length !== count.current) { count.current = msgs.length; end.current?.scrollIntoView({ block: "end" }); }
  }, [msgs]);

  async function sendImage(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) { setErr("אפשר לשלוח כאן רק תמונות"); return; }
    let image: string;
    try { image = await shrink(file); } catch { setErr("לא הצלחתי לקרוא את התמונה"); return; }
    const caption = text.trim();
    setText("");
    await send({ image, text: caption });
  }

  async function send(body: { text?: string; replyId?: string; reset?: boolean; image?: string }) {
    if (busy) return;
    setBusy(true); setErr("");
    try {
      if (mode === "sim") {
        const r = await fetch(`/api/b/${businessId}/simulate`, { method: "POST", body: JSON.stringify({ ...body, as }) });
        if (r.status === 413) throw new Error("התמונה גדולה מדי");
        if (!r.ok) throw new Error();
        const j = await r.json();
        setCid(j.conversationId);
        await load(j.conversationId);
      } else if (cid) {
        const r = await fetch(`/api/b/${businessId}/conversations/${cid}/reply`, { method: "POST", body: JSON.stringify(body) });
        const j = r.ok ? await r.json() : { ok: false, error: "השליחה נכשלה" };
        if (!j.ok) setErr(j.error ?? "השליחה נכשלה");
        await load(cid);
      }
    } catch (e) { setErr(e instanceof Error && e.message ? e.message : "משהו השתבש. אפשר לנסות שוב"); }
    setBusy(false);
  }

  const lastOut = [...msgs].reverse().find((m) => m.direction === "out");
  // In the simulator the user is the customer, so the customer's bubbles sit on "my" side.
  const mine = (m: Msg) => (mode === "sim" ? m.direction === "in" : m.direction === "out");
  // Picture a message carries: an incoming photo, or an outgoing image message.
  const media = (m: Msg) => m.payload?.mediaUrl ?? (m.payload?.type === "image" ? m.payload.link : undefined);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto bg-chat px-3 py-4" aria-live="polite">
        {!msgs.length && (
          <p className="mx-auto mt-10 max-w-64 rounded-lg bg-white/70 px-4 py-3 text-center text-sm text-muted">
            {mode === "sim" ? "כתבו הודעה כמו שלקוח היה כותב, למשל \"היי\"." : "אין עדיין הודעות בשיחה הזאת."}
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          {msgs.map((m) => {
            const interactive = mode === "sim" && m.id === lastOut?.id && !busy;
            return (
              <div key={m.id} className={`flex flex-col ${mine(m) ? "items-start" : "items-end"}`}>
                <div className={`max-w-[85%] rounded-xl px-3 py-1.5 shadow-[0_1px_0_rgba(16,35,28,0.08)] ${mine(m) ? "rounded-tr-sm bg-bubble" : "rounded-tl-sm bg-white"}`}>
                  {media(m) && (
                    <a href={`/api/b/${businessId}/media?u=${encodeURIComponent(media(m)!)}`} target="_blank" rel="noreferrer" className="-mx-1.5 mb-1 mt-0.5 block">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/api/b/${businessId}/media?u=${encodeURIComponent(media(m)!)}`} alt="תמונה" className="max-h-56 w-full rounded-lg bg-white/50 object-cover" />
                    </a>
                  )}
                  {!(media(m) && m.body === "[תמונה]") && <p className="whitespace-pre-wrap break-words text-[0.92rem]">{m.body}</p>}
                  <p className="mt-0.5 flex items-center gap-1.5 text-[0.68rem] text-muted" dir="ltr">
                    <span>{time(m.at)}</span>
                    {m.direction === "out" && m.sentBy === "human" && <span>נציג</span>}
                    {m.direction === "out" && m.sentBy !== "human" && mode === "inbox" && <span>בוט</span>}
                    {m.status === "failed" && <span className="font-medium text-danger">לא נשלח</span>}
                    {m.status === "read" && <span>נקרא</span>}
                  </p>
                  {m.status === "failed" && m.error && <p className="mt-1 text-[0.72rem] text-danger">{m.error}</p>}
                </div>
                {m.payload?.buttons && (
                  <div className="mt-1 flex max-w-[85%] flex-wrap gap-1">
                    {m.payload.buttons.map((b) => (
                      <button key={b.id} disabled={!interactive} onClick={() => send({ replyId: b.id, text: b.title })}
                        className="rounded-lg bg-white px-3 py-1.5 text-[0.86rem] font-medium text-bottle shadow-[0_1px_0_rgba(16,35,28,0.08)] enabled:hover:bg-mint disabled:text-muted">
                        {b.title}
                      </button>
                    ))}
                  </div>
                )}
                {m.payload?.rows && (
                  <div className="mt-1 w-[85%] max-w-80">
                    <button disabled={!interactive} onClick={() => setOpenList(openList === m.id ? null : m.id)}
                      className="w-full rounded-lg bg-white px-3 py-1.5 text-[0.86rem] font-medium text-bottle shadow-[0_1px_0_rgba(16,35,28,0.08)] enabled:hover:bg-mint disabled:text-muted">
                      ☰ {m.payload.button}
                    </button>
                    {(mode === "inbox" || (interactive && openList === m.id)) && (
                      <ul className="mt-1 overflow-hidden rounded-lg bg-white text-[0.86rem]">
                        {m.payload.rows.map((r) => (
                          <li key={r.id} className="border-b border-line last:border-0">
                            <button disabled={!interactive} onClick={() => { setOpenList(null); send({ replyId: r.id, text: r.title }); }}
                              className="block w-full px-3 py-1.5 text-start enabled:hover:bg-mint">
                              <span className="font-medium">{r.title}</span>
                              {r.description && <span className="block text-[0.76rem] text-muted">{r.description}</span>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div ref={end} />
      </div>
      {err && <p className="bg-danger-soft px-3 py-1.5 text-sm text-danger">{err}</p>}
      {mode === "sim" && (
        <div className="flex justify-end border-t border-line bg-surface px-2.5 pt-1.5">
          <button type="button" className="rounded px-1.5 py-0.5 text-[0.78rem] text-muted hover:text-bottle hover:underline disabled:opacity-50" disabled={busy}
            onClick={() => send({ reset: true })}>↺ {resetLabel}</button>
        </div>
      )}
      {(mode === "sim" || cid) && (
        <form className={`flex gap-2 bg-surface p-2.5 ${mode === "sim" ? "pt-1" : "border-t border-line"}`}
          onSubmit={(e) => { e.preventDefault(); const t = text.trim(); if (t) { setText(""); send({ text: t }); } }}>
          <input className="input min-w-0 flex-1" value={text} onChange={(e) => setText(e.target.value)} aria-label="הודעה"
            onPaste={images && mode === "sim" ? (e) => { const f = [...e.clipboardData.files].find((x) => x.type.startsWith("image/")); if (f) { e.preventDefault(); sendImage(f); } } : undefined}
            placeholder={placeholder ?? (mode === "sim" ? "הודעה בתור לקוח" : "תשובה ללקוח (הבוט יושהה בשיחה הזאת)")} />
          {images && mode === "sim" && (
            <>
              <input ref={fileInput} type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; sendImage(f); }} />
              <button type="button" className="btn btn-quiet shrink-0 px-3" disabled={busy} onClick={() => fileInput.current?.click()}
                title="שליחת תמונה (ת״ז, צילום מסך של SMS)" aria-label="שליחת תמונה">📎</button>
            </>
          )}
          <button className="btn btn-primary" disabled={busy || !text.trim()}>{busy ? "…" : "שליחה"}</button>

        </form>
      )}
    </div>
  );
}
