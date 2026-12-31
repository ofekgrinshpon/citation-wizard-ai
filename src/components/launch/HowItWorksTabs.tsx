import { useId, useRef, useState, type KeyboardEvent } from "react";
import citationImg from "@/assets/guide/citation-afropim-nachmani.jpg";
import footnotesImg from "@/assets/guide/footnotes-approved.webp";
import bibliographyImg from "@/assets/guide/bibliography-sorted.png.asset.json";

type Tab = {
  id: string;
  label: string;
  eyebrow: string;
  title: string;
  body: string;
  bullets?: string[];
  frame: string;
  image: string;
  alt: string;
};

const TABS: Tab[] = [
  {
    id: "citation",
    label: "אזכור מהיר",
    eyebrow: "מקור אחד בכל פעם",
    title: "מפרטי מקור לאזכור שאפשר להעתיק.",
    body: "מזינים מספר הליך, שם של חוק, ספר או מאמר. ReLex מנסה לזהות את המקור ולסדר את האזכור. כשיש כמה התאמות, בוחרים את הנכונה. למקורות לועזיים יש תמיכה בתבניות נבחרות של Bluebook.",
    frame: "אזכור מהיר · מתוך ReLex",
    image: citationImg,
    alt: "צילום מסך: אזכור מלא של פסק דין אפרופים ושתי התאמות לבחירה עבור נחמני נ׳ נחמני",
  },
  {
    id: "footnotes",
    label: "הערות שוליים ב־Word",
    eyebrow: "סקירת מסמך",
    title: "בודקים הערות שוליים בעותק של המסמך.",
    body: "מעלים קובץ Word נתמך ומשווים את ההערה המקורית להצעה של ReLex. רק מה שאישרתם ייכנס לעותק החדש.",
    bullets: ["אפשר לערוך את ההצעה לפני אישור", "אפשר להשאיר כל הערה כמו שהיא", "המסמך המקורי נשאר ללא שינוי"],
    frame: "תיקון הערות שוליים · מתוך ReLex",
    image: footnotesImg,
    alt: "צילום מסך: נוסח הערת שוליים לצד התיקון המוצע",
  },
  {
    id: "bibliography",
    label: "ביבליוגרפיה",
    eyebrow: "רשימת מקורות",
    title: "מרשימת מקורות לביבליוגרפיה מסודרת.",
    body: "המקורות ממוינים לפי קטגוריות ובסדר אלפביתי, בעברית ובאנגלית. אפשר להעביר מקור לקטגוריה אחרת ולהעתיק הכול ל־Word.",
    frame: "ביבליוגרפיה · מתוך ReLex",
    image: bibliographyImg.url,
    alt: "צילום מסך: ביבליוגרפיה ממוינת לפי חקיקה, פסיקה וספרות",
  },
];

export function HowItWorksTabs() {
  const [active, setActive] = useState(0);
  const tab = TABS[active];
  const panelId = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    let next = active;
    if (event.key === "ArrowLeft") next = (active + 1) % TABS.length;
    else if (event.key === "ArrowRight") next = (active + TABS.length - 1) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    setActive(next);
    buttons.current[next]?.focus();
  }

  return (
    <div dir="rtl">
      <div className="text-right mb-8 space-y-4">
        <h2 className="text-3xl md:text-5xl font-extrabold text-foreground leading-tight">
          איך זה עובד?
        </h2>
        <p className="text-muted-foreground text-sm md:text-base">
          עובדים על אזכור בודד, בודקים מסמך קיים או מסדרים את המקורות להגשה. בחרו מה תרצו לראות.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 md:flex md:flex-wrap" role="tablist" onKeyDown={navigateTabs} aria-label="הדגמות של ReLex">
          {TABS.map((t, index) => (
            <button
              key={t.id}
              ref={button => { buttons.current[index] = button; }}
              id={panelId + "-" + t.id}
              role="tab"
              aria-controls={panelId}
              tabIndex={index === active ? 0 : -1}
              aria-selected={index === active}
              onClick={() => setActive(index)}
              className={`min-h-11 px-4 py-2.5 rounded-xl text-sm font-semibold border transition-colors ${
                index === active
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-foreground border-border hover:border-primary/40"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div id={panelId} role="tabpanel" aria-labelledby={panelId + "-" + tab.id} className="rounded-3xl border border-border bg-card p-5 md:p-8 grid grid-cols-1 md:grid-cols-[2fr_3fr] gap-8 items-center">
        <div className="space-y-4 text-right">
          <p className="text-primary font-semibold text-sm">{tab.eyebrow}</p>
          <h3 className="text-2xl md:text-4xl font-extrabold text-foreground leading-tight">{tab.title}</h3>
          <p className="text-muted-foreground leading-relaxed">{tab.body}</p>
          {tab.bullets && (
            <ul className="list-disc pr-5 space-y-1 text-sm text-muted-foreground">
              {tab.bullets.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
        </div>
        <a
          href={tab.image}
          target="_blank"
          rel="noreferrer"
          className="block rounded-2xl border border-border bg-muted/40 overflow-hidden"
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card">
            <span className="text-sm font-semibold text-foreground">{tab.frame}</span>
            <span className="text-primary tracking-widest">•••</span>
          </div>
          <img src={tab.image} alt={tab.alt} className="w-full h-auto max-h-[460px] object-contain object-top bg-background" />
          <p className="px-4 py-2 text-xs text-muted-foreground text-right">צילום מסך מהמוצר · לחצו להגדלה</p>
        </a>
      </div>
    </div>
  );
}
