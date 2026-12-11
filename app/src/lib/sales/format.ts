// Formatting of dates, durations and people on the sales pages. Shared by
// server and browser code, so no database or config imports.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-18" (Berlin date) -> "18 Nov 2026". */
export function dayText(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : date;
}

/** "2026-11-18" -> "Nov 2026". */
export function monthText(date: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(date);
  return m ? `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : date;
}

/** Seconds -> "55 min", rounded to the nearest minute. */
export function minutesText(sec: number): string {
  return `${Math.round(sec / 60)} min`;
}

/**
 * Avatar colour by employee id, stable across pages. The order makes Anna blue,
 * Julia green, Paul yellow and Leo lilac, matching the design mock-up.
 */
const AVATAR_COLORS = ["c-lilac", "c-yellow", "c-green", "c-blue", "c-pink"];
export function avatarColor(employeeId: number): string {
  return AVATAR_COLORS[employeeId % AVATAR_COLORS.length];
}

/** First letter of the name for the avatar. */
export function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}
