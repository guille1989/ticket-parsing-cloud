import { localDate, localHour, localMinute } from "../advisor/localTime.js";
import { addDays, isoWeekday } from "../analytics/engine/time.js";

/**
 * Períodos de calendario resueltos por el SERVIDOR en la zona del negocio. El modelo no sabe
 * qué día de la semana es hoy y, calculando fechas a mano, confundía el fin de semana con
 * lunes y martes o "anteayer" con "ayer": se le da el nombre del período y las fechas salen de acá.
 */
export const PERIODS = [
  "today",
  "yesterday",
  "day_before_yesterday",
  "this_week",
  "last_week",
  "last_weekend",
  "this_month",
  "last_month",
  "last_7_days",
  "last_30_days",
] as const;
export type PeriodName = (typeof PERIODS)[number];

export function isPeriodName(value: unknown): value is PeriodName {
  return typeof value === "string" && (PERIODS as readonly string[]).includes(value);
}

export interface ResolvedPeriod {
  period: PeriodName;
  dateFrom: string;
  dateTo: string;
  /** Texto legible para que el modelo nombre el rango tal cual. */
  label: string;
}

const WEEKDAY_NAME = ["", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

export function weekdayName(day: string): string {
  return WEEKDAY_NAME[isoWeekday(day)];
}

function monthStart(day: string): string {
  return `${day.slice(0, 8)}01`;
}

/** Lunes de la semana ISO de un día local. */
function mondayOf(day: string): string {
  return addDays(day, -(isoWeekday(day) - 1));
}

export function resolvePeriod(period: PeriodName, now: Date, timeZone: string | undefined): ResolvedPeriod {
  const zone = timeZone ?? "UTC";
  const today = localDate(now, zone);
  const build = (dateFrom: string, dateTo: string, label: string): ResolvedPeriod => ({ period, dateFrom, dateTo, label });
  const span = (from: string, to: string) => (from === to ? `${weekdayName(from)} ${from}` : `${from} a ${to}`);

  switch (period) {
    case "today":
      return build(today, today, `hoy (${span(today, today)})`);
    case "yesterday": {
      const day = addDays(today, -1);
      return build(day, day, `ayer (${span(day, day)})`);
    }
    case "day_before_yesterday": {
      const day = addDays(today, -2);
      return build(day, day, `anteayer (${span(day, day)})`);
    }
    case "this_week": {
      const from = mondayOf(today);
      return build(from, today, `esta semana, de lunes a hoy (${from} a ${today})`);
    }
    case "last_week": {
      const from = addDays(mondayOf(today), -7);
      const to = addDays(from, 6);
      return build(from, to, `la semana pasada, lunes a domingo (${from} a ${to})`);
    }
    case "last_weekend": {
      // Último domingo ya pasado (nunca hoy): hoy domingo → el de hace 7 días.
      const sunday = addDays(today, -isoWeekday(today));
      const saturday = addDays(sunday, -1);
      return build(saturday, sunday, `el último fin de semana, sábado y domingo (${saturday} a ${sunday})`);
    }
    case "this_month": {
      const from = monthStart(today);
      return build(from, today, `este mes, del día 1 a hoy (${from} a ${today})`);
    }
    case "last_month": {
      const to = addDays(monthStart(today), -1);
      const from = monthStart(to);
      return build(from, to, `el mes pasado completo (${from} a ${to})`);
    }
    case "last_7_days":
      return build(addDays(today, -7), addDays(today, -1), `los últimos 7 días cerrados, sin hoy (${addDays(today, -7)} a ${addDays(today, -1)})`);
    case "last_30_days":
      return build(addDays(today, -30), addDays(today, -1), `los últimos 30 días cerrados, sin hoy (${addDays(today, -30)} a ${addDays(today, -1)})`);
  }
}

/** Hora local "HH:MM" del instante, para decir hasta cuándo llega el día en curso. */
export function localClock(now: Date, timeZone: string | undefined): string {
  const zone = timeZone ?? "UTC";
  return `${String(localHour(now, zone)).padStart(2, "0")}:${String(localMinute(now, zone)).padStart(2, "0")}`;
}

/**
 * Bloque de calendario para el system prompt: hoy con su día de la semana, los períodos ya
 * resueltos y la fecha más reciente de cada día de la semana ("el lunes").
 */
export function buildCalendarBlock(now: Date, timeZone: string | undefined): string {
  const zone = timeZone ?? "UTC";
  const today = localDate(now, zone);
  const range = (name: PeriodName) => {
    const resolved = resolvePeriod(name, now, zone);
    return resolved.dateFrom === resolved.dateTo ? resolved.dateFrom : `${resolved.dateFrom} a ${resolved.dateTo}`;
  };
  // Fecha más reciente de cada día de la semana: hoy cuenta si coincide ("el jueves" siendo jueves = hoy).
  const latest = Array.from({ length: 7 }, (_, i) => addDays(today, -i))
    .sort()
    .map((day) => `${weekdayName(day)} ${day}${day === today ? " (hoy)" : ""}`);

  return [
    "Calendario ya calculado (usá estas fechas tal cual; NUNCA calcules vos fechas ni el día de la semana):",
    `- Hoy es ${weekdayName(today)} ${today}.`,
    `- Ayer: ${range("yesterday")} · Anteayer: ${range("day_before_yesterday")}`,
    `- Esta semana (lunes a hoy): ${range("this_week")} · Semana pasada (lunes a domingo): ${range("last_week")}`,
    `- Último fin de semana (sábado y domingo): ${range("last_weekend")}`,
    `- Este mes (día 1 a hoy): ${range("this_month")} · Mes pasado completo: ${range("last_month")}`,
    `- Último de cada día de la semana: ${latest.join(", ")}`,
  ].join("\n");
}
