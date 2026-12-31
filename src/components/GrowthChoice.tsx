import { chooseGrowth, useGrowthPreference } from "@/lib/growthPreference";

export function GrowthChoice({ settings = false }: { settings?: boolean }) {
  const choice = useGrowthPreference();
  if (choice === "off" || (!settings && choice !== "unset")) return null;

  return (
    <section dir="rtl" aria-label="בחירת מדידת שימוש"
      className="mx-auto my-4 w-full max-w-lg rounded-xl border border-border bg-background/95 p-3 text-start text-[13px] leading-5 text-foreground">
      {settings && <h2 className="mb-1 text-base font-semibold">מדידת שימוש בדפדפן הזה</h2>}
      <p>
        כדי לשפר את ההרשמה ואת יצירת האזכורים, נרצה למדוד את ערוץ ההגעה ואת הפעולות באתר, בלי תוכן המקורות.
        {" "}אחרי ההתחברות נוכל לשייך את הביקור לחשבון. אפשר להשתמש באתר גם בלי לאשר.
        {!settings && <>{" "}<a className="font-medium underline underline-offset-2" href="/privacy" target="_blank" rel="noopener noreferrer">פרטים ושינוי הבחירה</a></>}
      </p>
      {settings && <p className="mt-1" role="status">
        {choice === "blocked" ? "הדפדפן ביקש לחסום מדידה. לא יישלחו אירועי שימוש." :
          choice === "allow" ? "מדידת השימוש פעילה בדפדפן הזה." : "מדידת השימוש כבויה בדפדפן הזה."}
        {" "}ניתן לקרוא על המידע שנשמר בסעיף 8.
      </p>}
      <div className="mt-2 grid grid-cols-2 gap-2">
        {(["allow", "deny"] as const).map(value => (
          <button key={value} type="button" aria-pressed={choice === value}
            disabled={choice === "blocked" && value === "allow"}
            onClick={() => chooseGrowth(value)}
            className="min-h-11 rounded-lg border border-slate-300 px-1 font-semibold hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary aria-pressed:border-teal-700 aria-pressed:bg-teal-50 aria-pressed:text-teal-900 disabled:opacity-50">
            {value === "allow" ? "לאפשר מדידה" : "ללא מדידה"}
          </button>
        ))}
      </div>
    </section>
  );
}
