import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft, BadgeCheck, CircleAlert, ClipboardCheck, Clock3, Filter, Globe2,
  LogIn, RefreshCw, Repeat2, ShoppingBag, UsersRound, type LucideIcon,
} from "lucide-react";
import { fetchGrowthReport, type GrowthFilters, type GrowthReport } from "@/lib/growthReport";
import "./GrowthDashboard.css";

const defaults: GrowthFilters = { days: 30, device: "all", channel: "all" };
const channels = {
  all: "כל הערוצים", whatsapp_faculty: "וואטסאפ הפקולטה", whatsapp: "וואטסאפ",
  linkedin: "לינקדאין", search: "חיפוש", direct: "ללא מפנה", other: "אחר", unknown: "לא ידוע",
};
const devices = { all: "כל המכשירים", mobile: "נייד", desktop: "מחשב", tablet: "טאבלט", unknown: "לא ידוע" };
const methods = { email: "דוא״ל", google: "Google", unknown: "לא ידוע" };
const number = new Intl.NumberFormat("he-IL", { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", dateStyle: "short", timeStyle: "short" });
const percent = (count: number, total: number) => total ? `${number.format(Math.round(1000 * count / total) / 10)}%` : "—";

function duration(seconds: number | null) {
  if (seconds === null) return "—";
  if (seconds < 60) return `${Math.round(seconds)} שנ׳`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} דק׳`;
  return `${number.format(Math.round(seconds / 360) / 10)} שע׳`;
}

function Metric({ icon: Icon, label, value, children }: {
  icon: LucideIcon; label: string; value: string; children: ReactNode;
}) {
  return (
    <section className="gr-card gr-metric" aria-label={label}>
      <h3><Icon size={18} aria-hidden />{label}</h3>
      <strong><bdi>{value}</bdi></strong>
      <p>{children}</p>
    </section>
  );
}

function Panel({ title, icon: Icon, children }: { title: string; icon: LucideIcon; children: ReactNode }) {
  return (
    <section className="gr-card" aria-label={title}>
      <h3><Icon size={18} aria-hidden />{title}</h3>
      {children}
    </section>
  );
}

function Bar({ count, total }: { count: number; total: number }) {
  return <span className="gr-bar" aria-hidden><span style={{ width: `${total ? 100 * count / total : 0}%` }} /></span>;
}

function Funnel({ funnel }: Pick<GrowthReport, "funnel">) {
  const steps = [
    ["נרשמו", funnel.accounts], ["אימתו חשבון", funnel.verified], ["פתחו את סביבת העבודה", funnel.ready],
    ["שלחו מקור משלהם", funnel.submitted], ["קיבלו אזכור מלא", funnel.result], ["העתיקו את האזכור", funnel.copied],
  ] as const;
  const gaps = steps.map(([, count], i) => i ? steps[i - 1][1] - count : 0);
  const maxGap = Math.max(...gaps);
  return (
    <Panel title="מהרשמה להעתקת אזכור" icon={Filter}>
      <p>הרשמה ואימות נספרים בשרת. יתר השלבים נמדדים רק בהסכמה, ללא דוגמאות מובנות. פער עשוי לנבוע גם מחסימת המדידה או מאי־הסכמה.</p>
      <table className="gr-funnel" aria-label="התקדמות חשבונות חדשים">
        <thead><tr><th>שלב</th><th>הגיעו</th><th>מהנרשמים</th><th>פער מהשלב הקודם</th></tr></thead>
        <tbody>{steps.map(([label, count], i) => (
          <tr key={label}>
            <th scope="row">{label}<Bar count={count} total={funnel.accounts} /></th>
            <td><strong>{number.format(count)}</strong></td>
            <td><bdi dir="ltr">{percent(count, funnel.accounts)}</bdi></td>
            <td>{i === 0 ? "—" :
              <span className={maxGap > 0 && gaps[i] === maxGap ? "gr-gap" : ""}>{number.format(gaps[i])}</span>}
            </td>
          </tr>
        ))}</tbody>
      </table>
      <p>כל חשבון נספר פעם אחת בשלב. ההעתקה מעידה על שימוש, אך אינה מאמתת את דיוק האזכור.</p>
    </Panel>
  );
}

function Retention({ retention, days }: Pick<GrowthReport, "retention"> & Pick<GrowthFilters, "days">) {
  return (
    <Panel title="שימוש חוזר" icon={Repeat2}>
      <p>העתקה נוספת של אזכור ביום אחר, לפי שעון ישראל. דוגמאות מובנות אינן נכללות.</p>
      <table aria-label="חזרה להעתקה">
        <thead><tr><th>מאז ההעתקה הראשונה</th><th>חזרו מתוך הקבוצה</th><th>שיעור</th></tr></thead>
        <tbody>{retention.map(({ days, eligible, returned }) => (
          <tr key={days}>
            <th scope="row">תוך {days} ימים<Bar count={returned} total={eligible} /></th>
            <td>{eligible ? `${number.format(returned)} מתוך ${number.format(eligible)}` : "—"}</td>
            <td><strong dir="ltr">{percent(returned, eligible)}</strong></td>
          </tr>
        ))}</tbody>
      </table>
      <p>החישוב כולל רק חשבונות שעבורם חלפה מלוא התקופה. מקף מציין שאין עדיין קבוצה לחישוב.</p>
      {days <= 30 && <p><strong>כדי לבדוק חזרה תוך 30 יום, בחרו תקופה של 60 יום.</strong></p>}
    </Panel>
  );
}

function Groups({ report, by }: { report: GrowthReport; by: "channels" | "methods" }) {
  const byChannel = by === "channels";
  const title = byChannel ? "ערוצי הגעה" : "דרך ההרשמה";
  const rows = report[by].filter(row => row.accounts > 0).sort((a, b) => b.accounts - a.accounts);
  return (
    <Panel title={title} icon={byChannel ? Globe2 : LogIn}>
      {rows.length ? <table aria-label={title}>
        <thead><tr><th>{byChannel ? "ערוץ" : "שיטה"}</th><th>נרשמו</th><th>העתיקו</th><th>שיעור העתקה</th>
          {byChannel && <th>שילמו</th>}</tr></thead>
        <tbody>{rows.map(row => {
          const label = "channel" in row ? channels[row.channel] : methods[row.method];
          return (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{number.format(row.accounts)}</td><td>{number.format(row.copied)}</td>
              <td><strong dir="ltr">{percent(row.copied, row.accounts)}</strong></td>
              {"paid" in row && <td>{number.format(row.paid)}</td>}
            </tr>
          );
        })}</tbody>
      </table> : <p>אין חשבונות להצגה.</p>}
      {byChannel && <p>הערוץ והמכשיר נקבעים לפי הביקור הראשון שקושר לחשבון. ״ללא מפנה״ כולל גם קישורים שלא תויגו.</p>}
    </Panel>
  );
}

function Counts({ items }: { items: [string, number][] }) {
  return <dl>{items.map(([label, count]) => (
    <div key={label}><dt>{label}</dt><dd>{number.format(count)}</dd></div>
  ))}</dl>;
}

function Results({ report, days }: { report: GrowthReport; days: GrowthFilters["days"] }) {
  const { activation, funnel, reach, signals, commerce } = report;
  const hasVisits = Object.values(reach).some(count => count > 0);
  if (!funnel.accounts && !hasVisits) return <p role="status" className="gr-card gr-state">אין נתונים להצגה בטווח ובסינון שנבחרו.</p>;

  return (
    <>
      {funnel.accounts > 0 ? (
        <>
          <div className="gr-metrics">
            <Metric icon={ClipboardCheck} label="העתקה תוך 24 שעות" value={percent(activation.copied24h, activation.eligible)}>
              {activation.eligible ? `${number.format(activation.copied24h)} מתוך ${number.format(activation.eligible)} שנרשמו לפני יממה לפחות` : "טרם חלפה יממה מההרשמה"}
            </Metric>
            <Metric icon={UsersRound} label="חשבונות חדשים" value={number.format(funnel.accounts)}>
              {number.format(funnel.copied)} העתיקו אזכור ממקור משלהם
            </Metric>
            <Metric icon={Clock3} label="זמן עד העתקה" value={duration(activation.medianSeconds)}>
              חציון מההרשמה להעתקה הראשונה
            </Metric>
            <Metric icon={BadgeCheck} label="חשבונות משלמים" value={number.format(commerce.paid)}>
              הכנסות מאומתות בסך {number.format(commerce.revenue)} ₪
            </Metric>
          </div>
          <div className="gr-pair">
            <Funnel funnel={funnel} />
            <Retention retention={report.retention} days={days} />
          </div>
          <div className="gr-pair">
            <Groups by="channels" report={report} />
            <Groups by="methods" report={report} />
          </div>
        </>
      ) : <p className="gr-card gr-state" role="status">נמדדו ביקורים, אך אין חשבונות חדשים בסינון הזה.</p>}
      <div className="gr-detail">
        <Panel title="ביקורים והרשמה" icon={LogIn}>
          <p>רק ביקורים שבהם אושרה מדידה. כל פעולה נספרת פעם אחת לביקור, ללא תלות בסדר הפעולות.</p>
          <Counts items={[
            ["כניסה לעמוד הנחיתה", reach.landing], ["הפעלת הדגמה", reach.demo], ["צפייה בהרשמה", reach.signupView],
            ["התחלת הרשמה", reach.signupStart], ["שליחת הרשמה", reach.signupSent], ["שגיאת הרשמה", reach.signupError],
          ]} />
        </Panel>
        {funnel.accounts > 0 && <>
          <Panel title="פעילות בסביבת העבודה" icon={CircleAlert}>
            <p>מספר החשבונות החדשים בכל פעולה, כולל שימוש בדוגמאות.</p>
            <Counts items={[
              ["טעינת מכסת אזכורים", signals.quotaReady], ["התחילו להזין מקור", signals.inputStarted],
              ["ניסיון עם דוגמה", signals.examples],
              ["תוצאה חלקית", signals.partial], ["שגיאה בהפקה", signals.errors], ["העתקה שנכשלה", signals.copyFailed],
            ]} />
          </Panel>
          <Panel title="רכישה ותשלום" icon={ShoppingBag}>
            <p>חשבונות חדשים בכל פעולה. תשלום נספר רק לאחר אימות והפעלת החבילה.</p>
            <Counts items={[
              ["צפייה בחבילות", commerce.packView], ["התחלת רכישה", commerce.checkout], ["יצירת הזמנה", commerce.orders],
              ["הפניה לסליקה", commerce.redirected], ["שגיאת רכישה", commerce.errors], ["תשלום מאומת", commerce.paid],
            ]} />
          </Panel>
        </>}
      </div>
    </>
  );
}

type ReportState = GrowthReport | "disabled" | null | undefined;

function MeasurementDisabled() {
  return (
    <div className="gr-card gr-state" role="status">
      <h3>המדידה כבויה</h3>
      <p>הדוח יהיה זמין לאחר הפעלת המדידה בשרת. רק פעילות שתימדד מרגע ההפעלה תופיע כאן.</p>
    </div>
  );
}

interface ViewProps {
  report: ReportState;
  filters?: GrowthFilters;
  onChange?: (filters: GrowthFilters) => void;
}

export function GrowthReportView({ report, filters = defaults, onChange }: ViewProps) {
  const loading = report === undefined;
  const refresh = () => onChange?.({ ...filters });
  return (
    <section dir="rtl" className="gr-dashboard" aria-label="שיווק וצמיחה">
      <div className="gr-header">
        <div>
          <h2>שיווק וצמיחה</h2>
          {report && report !== "disabled" && <p>המדידה פעילה · מ־{date.format(new Date(report.since))} עד {date.format(new Date(report.asOf))} · שעון ישראל</p>}
        </div>
        <div className="gr-controls">
          <label>תקופה
            <select value={filters.days} onChange={e => onChange?.({ ...filters, days: Number(e.target.value) as GrowthFilters["days"] })}>
              {[7, 14, 30, 60].map(d => <option key={d} value={d}>{d} ימים</option>)}
            </select>
          </label>
          <label>מכשיר
            <select value={filters.device} onChange={e => onChange?.({ ...filters, device: e.target.value as GrowthFilters["device"] })}>
              {Object.entries(devices).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label>ערוץ הגעה
            <select value={filters.channel} onChange={e => onChange?.({ ...filters, channel: e.target.value as GrowthFilters["channel"] })}>
              {Object.entries(channels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <button type="button" onClick={refresh} disabled={loading}>
            <RefreshCw aria-hidden size={15} />רענון
          </button>
        </div>
      </div>
      {report === "disabled" ? <MeasurementDisabled /> :
        loading ? <p role="status" className="gr-card gr-state">טוענים את נתוני הצמיחה…</p> :
        report === null ? <div className="gr-card gr-state" role="alert">
          טעינת הנתונים נכשלה. אפשר לנסות שוב או לבדוק את הרשאות הניהול.
          <button type="button" onClick={refresh}>ניסיון נוסף<ArrowLeft aria-hidden size={15} /></button>
        </div> : <Results report={report} days={filters.days} />}
    </section>
  );
}

export default function GrowthDashboard() {
  const [filters, setFilters] = useState(defaults);
  const [report, setReport] = useState<ReportState>();
  useEffect(() => {
    let active = true;
    fetchGrowthReport(filters).then(
      data => { if (active) setReport(data); },
      error => {
        if (active) setReport(error instanceof Error && error.message === "growth_disabled" ? "disabled" : null);
      },
    );
    return () => { active = false; };
  }, [filters]);

  return <GrowthReportView filters={filters} report={report} onChange={next => {
    setReport(undefined);
    setFilters(next);
  }} />;
}
