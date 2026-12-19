// Semáforo de la consola de operador (spec 2026-12-19 §4 Fase 1), calculado en
// el servidor para que el HTML solo pinte. Funciones puras: `data.ts` les pasa
// lo que leyó de DynamoDB y un reloj.
//
// Horario habitual: se calcula de los tickets de DynamoDB de los últimos 28
// días, por día de semana y en la zona del negocio. No se usa el perfil
// `PROFILE#habits` del advisor porque (1) es por hora pero no por día de
// semana —Alamo no trabaja domingos ni sábados por la tarde y saldría rojo—,
// (2) no trae intervalo entre tickets y (3) no existe para negocios
// bloqueados (el advisor los salta) y vence a los 14 días.
import { localDate, localHour, localMinute } from "../../src/advisor/localTime.js";
import { isColombianHoliday } from "../lib/holidaysCo.js";

export const HISTORY_DAYS = 28;
/** Con menos días con tickets no se sabe cuándo trabaja el negocio: "siempre en horario" (decisión del diseño). */
export const MIN_HISTORY_DAYS = 5;
/** Un día de semana cuenta como hábil si tuvo tickets al menos estas veces en las 4 semanas. */
const MIN_WEEKDAY_SAMPLES = 2;
const MIN_INTERVAL_MIN = 5;
/** "Sin tickets en más de 2× el intervalo habitual", pero nunca menos de 30 min: la facturación llega en ráfagas. */
export const MIN_CAPTURE_GAP_MIN = 30;

/** Heartbeat cada 60 s: pasados 3 min se muestra "desconectado". */
export const ONLINE_WINDOW_MS = 3 * 60 * 1000;
/** Rojo solo pasados 10 min sin ningún agente: un corte de red de un par de minutos queda en amarillo. */
export const RED_SILENCE_MS = 10 * 60 * 1000;
/** `failed` > 20 % en 24 h, con al menos este volumen (1 de 1 no es una tendencia). */
export const FAILED_RATE_LIMIT = 0.2;
export const FAILED_RATE_MIN_TICKETS = 5;

/** Umbrales de versión del agente (ver PROYECTO.md y `print-capture-agent`). */
export const MIN_DIAGNOSTIC_VERSION = "0.5.0";
export const MIN_OTA_VERSION = "0.6.0";
export const MIN_REMOTE_ACTIONS_VERSION = "0.8.0";

const MINUTE_MS = 60_000;
const COLOMBIA_ZONES = new Set(["America/Bogota"]);

export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  if (!version) return false;
  const parse = (v: string) => v.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(version);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

// ---------- fechas locales ----------

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = domingo. */
function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}

function minuteOfDay(instant: Date, timeZone: string): number {
  return localHour(instant, timeZone) * 60 + localMinute(instant, timeZone);
}

function offsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** Instante de un día local + minuto del día en una zona IANA. */
export function zonedInstant(day: string, minutes: number, timeZone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y!, m! - 1, d!, 0, minutes);
  let t = guess - offsetMs(guess, timeZone);
  t = guess - offsetMs(t, timeZone);
  return new Date(t);
}

export function isHoliday(day: string, timeZone: string): boolean {
  return COLOMBIA_ZONES.has(timeZone) && isColombianHoliday(day);
}

const hhmm = (minutes: number) => `${Math.floor(minutes / 60)}:${String(Math.round(minutes % 60)).padStart(2, "0")}`;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const rank = p * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

// ---------- horario habitual ----------

export interface WeekdayWindow {
  /** Minuto local de apertura (percentil 10 del primer ticket del día). */
  open: number;
  /** Minuto local de cierre (percentil 90 del último ticket del día). */
  close: number;
  /** Días de ese día de semana con tickets en la ventana. */
  days: number;
  /** Minutos promedio entre tickets dentro de la jornada. */
  intervalMin?: number;
}

export interface UsualSchedule {
  source: "tickets-28d";
  computedAt: string;
  activeDays: number;
  /** Índice 0 = domingo … 6 = sábado. Ausente = día no hábil. */
  byWeekday: Partial<Record<number, WeekdayWindow>>;
}

/**
 * Horario habitual a partir de los `capturedAt` de los tickets: últimos 28 días
 * COMPLETOS (hoy se excluye, está a medias) y sin festivos. `undefined` = poco
 * historial para saberlo.
 */
export function buildSchedule(capturedAts: string[], now: Date, timeZone: string): UsualSchedule | undefined {
  const today = localDate(now, timeZone);
  const since = addDays(today, -HISTORY_DAYS);
  const byDay = new Map<string, number[]>();
  for (const iso of capturedAts) {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) continue;
    const day = localDate(at, timeZone);
    if (day >= today || day < since || isHoliday(day, timeZone)) continue;
    const list = byDay.get(day) ?? [];
    list.push(minuteOfDay(at, timeZone));
    byDay.set(day, list);
  }
  if (byDay.size < MIN_HISTORY_DAYS) return undefined;

  const perWeekday = new Map<number, Array<{ first: number; last: number; count: number }>>();
  for (const [day, minutes] of byDay) {
    const list = perWeekday.get(weekdayOf(day)) ?? [];
    list.push({ first: Math.min(...minutes), last: Math.max(...minutes), count: minutes.length });
    perWeekday.set(weekdayOf(day), list);
  }

  const byWeekday: UsualSchedule["byWeekday"] = {};
  for (const [weekday, days] of perWeekday) {
    if (days.length < MIN_WEEKDAY_SAMPLES) continue;
    const firsts = days.map((d) => d.first).sort((a, b) => a - b);
    const lasts = days.map((d) => d.last).sort((a, b) => a - b);
    const span = days.reduce((sum, d) => sum + (d.last - d.first), 0);
    const gaps = days.reduce((sum, d) => sum + Math.max(0, d.count - 1), 0);
    byWeekday[weekday] = {
      open: Math.round(percentile(firsts, 0.1)),
      close: Math.round(percentile(lasts, 0.9)),
      days: days.length,
      intervalMin: gaps > 0 ? Math.max(MIN_INTERVAL_MIN, Math.round(span / gaps)) : undefined,
    };
  }
  return { source: "tickets-28d", computedAt: now.toISOString(), activeDays: byDay.size, byWeekday };
}

export interface HoursStatus {
  /** Sin historial suficiente: se vigila a toda hora. */
  alwaysInHours: boolean;
  inHours: boolean;
  holidayToday: boolean;
  /** Jornada de hoy en la zona del negocio ("7:53"–"18:45"); ausente si hoy no es hábil. */
  todayWindow?: { open: string; close: string };
  /** Inicio de la jornada de hoy (instante), si hoy es hábil. */
  todayStart?: Date;
  intervalMin?: number;
  /** Próximo inicio de jornada esperado (solo si está fuera de horario). */
  nextStart?: Date;
}

export function evaluateHours(schedule: UsualSchedule | undefined, now: Date, timeZone: string): HoursStatus {
  const today = localDate(now, timeZone);
  const holidayToday = isHoliday(today, timeZone);
  if (!schedule) return { alwaysInHours: true, inHours: true, holidayToday };

  const window = holidayToday ? undefined : schedule.byWeekday[weekdayOf(today)];
  const nowMin = minuteOfDay(now, timeZone);
  const inHours = !!window && nowMin >= window.open && nowMin <= window.close;
  const status: HoursStatus = {
    alwaysInHours: false,
    inHours,
    holidayToday,
    ...(window
      ? { todayWindow: { open: hhmm(window.open), close: hhmm(window.close) }, todayStart: zonedInstant(today, window.open, timeZone), intervalMin: window.intervalMin }
      : {}),
  };
  if (!inHours) {
    for (let i = 0; i <= 14; i++) {
      const day = addDays(today, i);
      const w = schedule.byWeekday[weekdayOf(day)];
      if (!w || isHoliday(day, timeZone)) continue;
      const start = zonedInstant(day, w.open, timeZone);
      if (start.getTime() > now.getTime()) {
        status.nextStart = start;
        break;
      }
    }
  }
  return status;
}

// ---------- semáforo ----------

export type HealthLevel = "blocked" | "red" | "yellow" | "green";

export interface StatusCounts {
  parsed: number;
  needs_review: number;
  failed: number;
  pending: number;
  discarded: number;
  total: number;
}

export interface HealthAgent {
  agentId: string;
  name: string;
  version?: string;
  lastSeenAt?: string;
  updateStatus?: string;
  updateError?: string;
}

export interface HealthInput {
  now: Date;
  timeZone: string;
  status: "active" | "blocked";
  agents: HealthAgent[];
  /** Último ticket recibido; ausente = el negocio nunca mandó uno. */
  lastTicketAt?: string;
  counts24h: StatusCounts;
  hours: HoursStatus;
  /** Último bloqueo registrado en la auditoría (si lo hay). */
  blocked?: { at?: string; reason?: string };
}

export interface Health {
  level: HealthLevel;
  /** Motivo principal, una frase en español. */
  reason: string;
  /** Otros motivos (amarillos o rojos adicionales). */
  reasons: string[];
  outsideHours: boolean;
  /** ISO del próximo inicio de horario esperado, si está fuera de horario. */
  nextExpectedStart?: string;
  hours: {
    alwaysInHours: boolean;
    inHours: boolean;
    holidayToday: boolean;
    todayWindow?: { open: string; close: string };
    typicalIntervalMin?: number;
  };
  checks: {
    /** El heartbeat no trae el tamaño de la cola local: la regla "cola > 50" no se puede evaluar. */
    queue: { available: false; reason: string };
  };
  /** Solo si está bloqueado: cómo estaría el negocio si estuviera activo. */
  underlying?: { level: Exclude<HealthLevel, "blocked">; reason: string; reasons: string[] };
}

function silenceText(lastSeenAt: string | undefined, now: Date, timeZone: string): string {
  if (!lastSeenAt) return "nunca reportó";
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(lastSeenAt)) / MINUTE_MS));
  if (minutes < 48 * 60) return `sin señal hace ${durationText(minutes)}`;
  return `sin señal desde ${formatDay(new Date(lastSeenAt), timeZone)}`;
}

function lastReportText(lastSeenAt: string | undefined, now: Date, timeZone: string): string {
  if (!lastSeenAt) return "ninguno reportó nunca";
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(lastSeenAt)) / MINUTE_MS));
  if (minutes < 48 * 60) return `el último reportó ${agoText(lastSeenAt, now)}`;
  return `el último reportó el ${formatDay(new Date(lastSeenAt), timeZone)}`;
}

function dateParts(instant: Date, timeZone: string, options: Intl.DateTimeFormatOptions): Record<string, string> {
  const parts = new Intl.DateTimeFormat("es-CO", { timeZone, ...options }).formatToParts(instant);
  return Object.fromEntries(parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value.replace(/\./g, "")]));
}

/** "6 sept 2026" en la zona del negocio. */
export function formatDay(instant: Date, timeZone: string): string {
  const p = dateParts(instant, timeZone, { day: "numeric", month: "short", year: "numeric" });
  return `${p.day} ${p.month} ${p.year}`;
}

/** "jue 17 dic, 8:00" en la zona del negocio. */
export function formatWhen(instant: Date, timeZone: string): string {
  const p = dateParts(instant, timeZone, { weekday: "short", day: "numeric", month: "short" });
  return `${p.weekday} ${p.day} ${p.month}, ${hhmm(minuteOfDay(instant, timeZone))}`;
}

/** Duración legible: "12 min", "2 h 30 min", "9 h". */
function durationText(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  if (minutes < 6 * 60) {
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
  }
  return `${Math.round(minutes / 60)} h`;
}

function agoText(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / MINUTE_MS));
  if (minutes < 48 * 60) return `hace ${durationText(minutes)}`;
  return `hace ${Math.round(minutes / 1440)} d`;
}

const agentLabel = (a: HealthAgent) => `Agente '${a.name}'${a.version ? ` v${a.version}` : ""}`;

function evaluateActive(input: HealthInput): Omit<Health, "checks" | "underlying"> {
  const { now, timeZone, hours, agents, counts24h } = input;
  const red: string[] = [];
  const yellow: string[] = [];
  const silence = (a: HealthAgent) => (a.lastSeenAt ? now.getTime() - Date.parse(a.lastSeenAt) : Number.POSITIVE_INFINITY);
  const online = agents.filter((a) => silence(a) <= ONLINE_WINDOW_MS);
  const habitual = hours.todayWindow && !hours.alwaysInHours ? `, dentro de su horario habitual (${hours.todayWindow.open}–${hours.todayWindow.close})` : "";
  const neverTickets = input.lastTicketAt ? "" : "; 0 tickets desde el alta";

  // Agentes caídos: solo cuentan dentro del horario habitual.
  if (hours.inHours) {
    if (agents.length === 0) {
      red.push(`Sin agentes registrados${neverTickets}`);
    } else if (online.length === 0) {
      const latest = agents.reduce((a, b) => (silence(a) <= silence(b) ? a : b));
      const allLong = agents.every((a) => silence(a) > RED_SILENCE_MS);
      const text = agents.length === 1
        ? `${agentLabel(latest)} ${silenceText(latest.lastSeenAt, now, timeZone)}${habitual}${neverTickets}`
        : `Ningún agente en línea (0/${agents.length}); ${lastReportText(latest.lastSeenAt, now, timeZone)}${habitual}${neverTickets}`;
      (allLong ? red : yellow).push(allLong ? text : `${text} (puede ser un corte breve)`);
    } else {
      for (const a of agents) {
        if (silence(a) > RED_SILENCE_MS) yellow.push(`${agentLabel(a)} ${silenceText(a.lastSeenAt, now, timeZone)}${habitual}`);
      }
    }
  }

  const processed = counts24h.parsed + counts24h.needs_review + counts24h.failed;
  if (processed >= FAILED_RATE_MIN_TICKETS && counts24h.failed / processed > FAILED_RATE_LIMIT) {
    red.push(`${Math.round((counts24h.failed / processed) * 100)} % de los tickets fallaron en 24 h (${counts24h.failed} de ${processed})`);
  }

  for (const a of agents) {
    if (!a.version) yellow.push(`Agente '${a.name}' no reporta versión: sin OTA ni diagnósticos`);
    else if (!versionAtLeast(a.version, MIN_DIAGNOSTIC_VERSION)) yellow.push(`${agentLabel(a)} sin OTA ni diagnósticos remotos (requiere ${MIN_OTA_VERSION}; actualizar a mano)`);
    else if (!versionAtLeast(a.version, MIN_OTA_VERSION)) yellow.push(`${agentLabel(a)} sin OTA (requiere ${MIN_OTA_VERSION}; actualizar a mano)`);
    if (a.updateStatus === "error" || a.updateStatus === "rolled_back") {
      yellow.push(`OTA de '${a.name}' ${a.updateStatus === "error" ? "falló" : "se revirtió"}${a.updateError ? `: ${a.updateError}` : ""}`);
    }
  }

  // Sin tickets en más de 2× el intervalo habitual (solo dentro de la jornada y con agentes vivos).
  if (hours.inHours && !hours.alwaysInHours && hours.intervalMin && online.length > 0) {
    const reference = Math.max(input.lastTicketAt ? Date.parse(input.lastTicketAt) : 0, hours.todayStart?.getTime() ?? 0);
    const gapMin = (now.getTime() - reference) / MINUTE_MS;
    if (gapMin > Math.max(2 * hours.intervalMin, MIN_CAPTURE_GAP_MIN)) {
      const since = input.lastTicketAt ? `Sin tickets ${agoText(input.lastTicketAt, now)}` : "Sin tickets desde el alta";
      yellow.push(`${since}; lo habitual es uno cada ~${hours.intervalMin} min`);
    }
  }

  const outsideHours = !hours.inHours;
  const base = {
    outsideHours,
    ...(outsideHours && hours.nextStart ? { nextExpectedStart: hours.nextStart.toISOString() } : {}),
    hours: {
      alwaysInHours: hours.alwaysInHours,
      inHours: hours.inHours,
      holidayToday: hours.holidayToday,
      ...(hours.todayWindow ? { todayWindow: hours.todayWindow } : {}),
      ...(hours.intervalMin ? { typicalIntervalMin: hours.intervalMin } : {}),
    },
  };

  if (red.length > 0) return { level: "red", reason: red[0]!, reasons: [...red.slice(1), ...yellow], ...base };
  if (yellow.length > 0) return { level: "yellow", reason: yellow[0]!, reasons: yellow.slice(1), ...base };

  let reason: string;
  if (outsideHours) {
    const why = hours.holidayToday ? "Hoy es festivo" : "Fuera de horario";
    const next = hours.nextStart ? `; vuelve a abrir ${formatWhen(hours.nextStart, timeZone)}` : "";
    reason = online.length === 0 && agents.length > 0
      ? `${why}${next}. Que el agente no reporte es normal`
      : `${why}${next}. ${online.length}/${agents.length} agentes en línea`;
  } else {
    const last = input.lastTicketAt ? `, último ticket ${agoText(input.lastTicketAt, now)}` : "";
    reason = `Todo en orden: ${online.length}/${agents.length} agentes en línea${last}`;
  }
  return { level: "green", reason, reasons: [], ...base };
}

export function computeHealth(input: HealthInput): Health {
  const checks: Health["checks"] = {
    queue: { available: false, reason: "el heartbeat del agente no trae el tamaño de la cola local" },
  };
  const active = evaluateActive(input);
  if (input.status !== "blocked") return { ...active, checks };

  const since = input.blocked?.at ? ` desde ${formatDay(new Date(input.blocked.at), input.timeZone)}` : "";
  const why = input.blocked?.reason ? `: ${input.blocked.reason}` : "";
  return {
    ...active,
    level: "blocked",
    reason: `Bloqueado${since}${why}`,
    reasons: [],
    checks,
    underlying: { level: active.level as Exclude<HealthLevel, "blocked">, reason: active.reason, reasons: active.reasons },
  };
}
