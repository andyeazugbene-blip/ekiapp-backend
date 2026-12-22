/** Handbook M08 and M16: the occasions a seasonal page can be for, with a starting date and words the seller can change. */
import { addDays } from "../home-cook/kitchen-calendar";

export const OCCASIONS = ["CHRISTMAS", "NEW_YEAR", "EASTER", "EID_AL_FITR", "EID_AL_ADHA", "CUSTOM"] as const;
export type Occasion = (typeof OCCASIONS)[number];

/** Easter Sunday in the western churches (the anonymous Gregorian method). */
export function easterSunday(year: number): string {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The next day the Umm al-Qura calendar shows this Islamic month and day. The real date depends on the moon. */
function islamicDay(from: string, month: number, day: number): string | null {
  const format = new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn", { month: "numeric", day: "numeric", timeZone: "UTC" });
  for (let ahead = 0; ahead <= 400; ahead += 1) {
    const date = addDays(from, ahead);
    const parts = format.formatToParts(new Date(`${date}T12:00:00Z`));
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    if (read("month") === month && read("day") === day) return date;
  }
  return null;
}

export interface OccasionStart { occasion: Occasion; label: string; date: string | null; dateNote: string | null; title: string; intro: string }

export function occasionStarts(today: string): OccasionStart[] {
  const year = Number(today.slice(0, 4));
  const next = (dates: string[]) => dates.find((date) => date >= today) ?? null;
  const moon = "Expected date. It depends on the moon, so check it before you publish.";
  const rows: OccasionStart[] = [
    { occasion: "CHRISTMAS", label: "Christmas", date: next([`${year}-12-25`, `${year + 1}-12-25`]), dateNote: null, title: "Christmas orders are open", intro: "Food for your Christmas table. Order before the closing date." },
    { occasion: "NEW_YEAR", label: "New Year", date: next([`${year}-01-01`, `${year + 1}-01-01`]), dateNote: null, title: "New Year orders are open", intro: "Start the year with good food. Order before the closing date." },
    { occasion: "EASTER", label: "Easter", date: next([easterSunday(year), easterSunday(year + 1)]), dateNote: null, title: "Easter orders are open", intro: "Food for your Easter table. Order before the closing date." },
    { occasion: "EID_AL_FITR", label: "Eid al-Fitr", date: islamicDay(today, 10, 1), dateNote: moon, title: "Eid orders are open", intro: "Eid Mubarak. Order your Eid food before the closing date." },
    { occasion: "EID_AL_ADHA", label: "Eid al-Adha", date: islamicDay(today, 12, 10), dateNote: moon, title: "Eid al-Adha orders are open", intro: "Eid Mubarak. Order your Eid food before the closing date." },
  ];
  rows.sort((a, b) => (a.date ?? "9").localeCompare(b.date ?? "9"));
  return [...rows, { occasion: "CUSTOM", label: "Something else", date: null, dateNote: null, title: "", intro: "" }];
}
