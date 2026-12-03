"use client";

import { useState } from "react";

/** Deletes every simulated student of the business (they are only test data). */
export function SimPurge({ businessId }: { businessId: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="btn btn-quiet" disabled={busy} onClick={async () => {
      if (!confirm("למחוק את כל תלמידי הבדיקה, השיעורים והתשלומים שלהם?")) return;
      setBusy(true);
      await fetch(`/api/b/${businessId}/simulate`, { method: "POST", body: JSON.stringify({ purge: true }) });
      location.reload();
    }}>{busy ? "מוחק…" : "מחיקת כל תלמידי הבדיקה"}</button>
  );
}
