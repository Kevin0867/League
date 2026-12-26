// Facility booking windows. A court block is either an AVAILABLE window (open
// for booking) or a BLOCKED window (recurring unavailable time). A day/time is
// bookable when it doesn't fall in a BLOCKED window and — if the facility
// defines any AVAILABLE windows — falls inside one. A facility with no
// AVAILABLE windows stays unconstrained (any day/time), for backward
// compatibility.

export type Window = { dayOfWeek: string; startTime: string; endTime: string; kind?: string | null };

/** Index 0 = Sunday, matching Date.getUTCDay(). */
export const DOW = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export function withinAnyWindow(windows: Window[], dow: string, startTime: string): boolean {
  return windows.some((b) => b.dayOfWeek === dow && startTime >= b.startTime && startTime <= b.endTime);
}

/** Whether [start, end] fits inside the day's open windows. Windows that touch count
 *  as one, so 5–7 and 7–9 together allow 6–8. */
function fitsWindows(windows: Window[], dow: string, startTime: string, endTime: string): boolean {
  let open: { start: string; end: string } | null = null;
  for (const w of windows.filter((b) => b.dayOfWeek === dow).sort((a, b) => a.startTime.localeCompare(b.startTime))) {
    if (open && w.startTime <= open.end) { if (w.endTime > open.end) open.end = w.endTime; }
    else open = { start: w.startTime, end: w.endTime };
    if (startTime >= open.start && endTime <= open.end) return true;
  }
  return false;
}

/** With `endTime`, the whole booking has to fit; without it, only the start is checked. */
export function isBookable(
  blocks: Window[],
  dow: string,
  startTime: string,
  endTime?: string,
): { ok: boolean; reason?: "blocked" | "outside" } {
  const blocked = blocks.filter((b) => b.kind === "BLOCKED");
  if (blocked.some((b) => b.dayOfWeek === dow && startTime >= b.startTime && startTime < b.endTime)) {
    return { ok: false, reason: "blocked" };
  }
  const available = blocks.filter((b) => (b.kind ?? "AVAILABLE") === "AVAILABLE");
  if (available.length && !(endTime && endTime > startTime ? fitsWindows(available, dow, startTime, endTime) : withinAnyWindow(available, dow, startTime))) {
    return { ok: false, reason: "outside" };
  }
  return { ok: true };
}
