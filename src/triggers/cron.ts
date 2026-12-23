/**
 * Minimal 5-field cron parser and next-fire-time solver.
 *
 * Supported syntax per field: `*`, `n`, `a-b`, `a-b/s`, `*\/s`, and comma
 * lists of those. No named months/weekdays and no `@daily` shorthands — the
 * surface stays small so a malformed expression fails loudly at registration
 * instead of silently never firing.
 *
 * Field order: minute hour day-of-month month day-of-week (0 and 7 = Sunday).
 */

export type CronSchedule = {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** True when day-of-month and day-of-week are both restricted (OR semantics). */
  dayFieldsRestricted: boolean;
};

const FIELD_RANGES: ReadonlyArray<{ name: string; min: number; max: number }> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
];

function parseField(raw: string, field: { name: string; min: number; max: number }): Set<number> {
  const value = raw.trim();
  if (!value) throw new Error(`Cron ${field.name} field is empty`);
  const out = new Set<number>();
  for (const part of value.split(",")) {
    const piece = part.trim();
    if (!piece) throw new Error(`Cron ${field.name} field has an empty list item`);
    const [rangePart, stepPart] = piece.split("/");
    if (stepPart !== undefined) {
      const step = Number(stepPart);
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new Error(`Cron ${field.name} step must be a positive integer: ${piece}`);
      }
      const [start, end] = parseRange(rangePart!, field);
      for (let value2 = start; value2 <= end; value2 += step) out.add(value2);
      continue;
    }
    const [start, end] = parseRange(rangePart!, field);
    for (let value2 = start; value2 <= end; value2 += 1) out.add(value2);
  }
  if (field.name === "day-of-week" && out.has(7)) {
    out.delete(7);
    out.add(0);
  }
  return out;
}

function parseRange(raw: string, field: { name: string; min: number; max: number }): [number, number] {
  const value = raw.trim();
  if (value === "*") return [field.min, field.max];
  const dash = value.indexOf("-");
  if (dash === -1) {
    const single = Number(value);
    if (!Number.isSafeInteger(single) || single < field.min || single > field.max) {
      throw new Error(`Cron ${field.name} value out of range (${field.min}-${field.max}): ${value}`);
    }
    return [single, single];
  }
  const start = Number(value.slice(0, dash));
  const end = Number(value.slice(dash + 1));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
    throw new Error(`Cron ${field.name} range is invalid: ${value}`);
  }
  if (start < field.min || end > field.max) {
    throw new Error(`Cron ${field.name} range out of bounds (${field.min}-${field.max}): ${value}`);
  }
  return [start, end];
}

export function parseCron(expression: string): CronSchedule {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (minute hour day month weekday), got ${parts.length}`);
  }
  const minutes = parseField(parts[0]!, FIELD_RANGES[0]!);
  const hours = parseField(parts[1]!, FIELD_RANGES[1]!);
  const daysOfMonth = parseField(parts[2]!, FIELD_RANGES[2]!);
  const months = parseField(parts[3]!, FIELD_RANGES[3]!);
  const daysOfWeek = parseField(parts[4]!, FIELD_RANGES[4]!);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayFieldsRestricted: parts[2]!.trim() !== "*" && parts[4]!.trim() !== "*",
  };
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
  if (!schedule.months.has(date.getMonth() + 1)) return false;
  const domMatch = schedule.daysOfMonth.has(date.getDate());
  const dowMatch = schedule.daysOfWeek.has(date.getDay());
  // Standard cron: when both day fields are restricted, either may match.
  return schedule.dayFieldsRestricted ? domMatch || dowMatch : domMatch && dowMatch;
}

const MAX_DAYS_AHEAD = 366;

/**
 * First fire time strictly after `from` (local time), or `undefined` when the
 * schedule never matches inside the look-ahead window (for example 31 February).
 */
export function nextCronFire(schedule: CronSchedule, from: Date): Date | undefined {
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  for (let day = 0; day < MAX_DAYS_AHEAD; day += 1) {
    if (day > 0) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
    }
    if (!dayMatches(schedule, cursor)) continue;
    const startHour = day === 0 ? cursor.getHours() : 0;
    for (let hour = startHour; hour < 24; hour += 1) {
      if (!schedule.hours.has(hour)) continue;
      const startMinute = day === 0 && hour === startHour ? cursor.getMinutes() : 0;
      for (let minute = startMinute; minute < 60; minute += 1) {
        if (!schedule.minutes.has(minute)) continue;
        const candidate = new Date(cursor.getTime());
        candidate.setHours(hour, minute, 0, 0);
        if (candidate.getTime() > from.getTime()) return candidate;
      }
    }
  }
  return undefined;
}

/** Human-readable schedule for tool output. */
export function describeCron(expression: string): string {
  return `cron(${expression.trim().split(/\s+/).join(" ")})`;
}
