import { AuthShell } from "@/components/auth-shell";

export default async function Connected({ searchParams }: { searchParams: Promise<{ ok?: string; what?: string; why?: string }> }) {
  const sp = await searchParams;
  const ok = sp.ok === "1";
  if (sp.what === "calendar") {
    return (
      <AuthShell title={ok ? "היומן חובר" : "היומן עוד לא חובר"} sub="חיבור יומן גוגל">
        <p>{ok
          ? "מעכשיו כל שיעור שנקבע, זז או מתבטל מתעדכן ביומן גוגל שלך, ביומן בשם \"שיעורי נהיגה\". אפשר לסגור את החלון."
          : sp.why === "denied"
            ? "האישור במסך של גוגל לא הושלם. אפשר לפתוח שוב את הקישור ולאשר."
            : sp.why === "error"
              ? "גוגל לא אישר את החיבור. אפשר לנסות שוב, ואם זה חוזר, לפנות למי ששלח את הקישור. הסיבה רשומה ביומן האירועים."
              : "הקישור כבר לא תקף. כותבים לבוט \"חבר יומן גוגל\" ומקבלים קישור חדש."}</p>
      </AuthShell>
    );
  }
  return (
    <AuthShell title={ok ? "המספר חובר" : "החיבור לא הושלם"} sub="חיבור וואטסאפ לעסק">
      <p>{ok
        ? "מספר הוואטסאפ של העסק מחובר עכשיו לבוט. אפשר לסגור את החלון."
        : "משהו השתבש בתהליך החיבור. אפשר לפתוח שוב את הלינק שקיבלתם ולנסות מחדש, או לפנות למי ששלח אותו."}</p>
    </AuthShell>
  );
}
