import { buildCalendarBlock, resolvePeriod, type PeriodName } from "../../src/assistant/periods";

const BOGOTA = "America/Bogota";
// Jueves 12 de noviembre de 2026, 12:00 en Bogotá.
const THURSDAY = new Date("2026-11-12T17:00:00Z");

function range(period: PeriodName, now: Date, zone: string | undefined | null = BOGOTA): [string, string] {
  const { dateFrom, dateTo } = resolvePeriod(period, now, zone ?? undefined);
  return [dateFrom, dateTo];
}

describe("resolvePeriod", () => {
  test("un jueves: hoy, ayer, anteayer, semana, fin de semana y meses", () => {
    expect(range("today", THURSDAY)).toEqual(["2026-11-12", "2026-11-12"]);
    expect(range("yesterday", THURSDAY)).toEqual(["2026-11-11", "2026-11-11"]);
    expect(range("day_before_yesterday", THURSDAY)).toEqual(["2026-11-10", "2026-11-10"]);
    expect(range("this_week", THURSDAY)).toEqual(["2026-11-09", "2026-11-12"]);
    expect(range("last_week", THURSDAY)).toEqual(["2026-11-02", "2026-11-08"]);
    expect(range("last_weekend", THURSDAY)).toEqual(["2026-11-07", "2026-11-08"]);
    expect(range("this_month", THURSDAY)).toEqual(["2026-11-01", "2026-11-12"]);
    expect(range("last_month", THURSDAY)).toEqual(["2026-10-01", "2026-10-31"]);
    expect(range("last_7_days", THURSDAY)).toEqual(["2026-11-05", "2026-11-11"]);
    expect(range("last_30_days", THURSDAY)).toEqual(["2026-10-13", "2026-11-11"]);
  });

  test("usa el día local del negocio, no el UTC", () => {
    const lateEvening = new Date("2026-11-13T03:00:00Z"); // 22:00 del jueves 12 en Bogotá
    expect(range("today", lateEvening)).toEqual(["2026-11-12", "2026-11-12"]);
    expect(range("today", lateEvening, "UTC")).toEqual(["2026-11-13", "2026-11-13"]);
    expect(range("today", lateEvening, null)).toEqual(["2026-11-13", "2026-11-13"]);
  });

  test("un domingo: el último fin de semana es el anterior (nunca el que está en curso) y la semana llega hasta hoy", () => {
    const sunday = new Date("2026-11-15T17:00:00Z");
    expect(range("last_weekend", sunday)).toEqual(["2026-11-07", "2026-11-08"]);
    expect(range("this_week", sunday)).toEqual(["2026-11-09", "2026-11-15"]);
  });

  test("un lunes: la semana pasada es la ISO recién cerrada y esta semana es solo hoy", () => {
    const monday = new Date("2026-11-16T17:00:00Z");
    expect(range("last_week", monday)).toEqual(["2026-11-09", "2026-11-15"]);
    expect(range("this_week", monday)).toEqual(["2026-11-16", "2026-11-16"]);
  });

  test("cambio de año y febrero (incluido bisiesto)", () => {
    const newYear = new Date("2027-01-01T17:00:00Z");
    expect(range("yesterday", newYear)).toEqual(["2026-12-31", "2026-12-31"]);
    expect(range("last_month", newYear)).toEqual(["2026-12-01", "2026-12-31"]);
    expect(range("last_month", new Date("2027-03-01T17:00:00Z"))).toEqual(["2027-02-01", "2027-02-28"]);
    expect(range("last_month", new Date("2028-03-01T17:00:00Z"))).toEqual(["2028-02-01", "2028-02-29"]);
  });

  test("el rótulo nombra el rango para que el modelo lo repita", () => {
    expect(resolvePeriod("yesterday", THURSDAY, BOGOTA).label).toBe("ayer (miércoles 2026-11-11)");
    expect(resolvePeriod("last_month", THURSDAY, BOGOTA).label).toContain("2026-10-01 a 2026-10-31");
  });
});

describe("buildCalendarBlock", () => {
  test("lleva el día de la semana de hoy, los períodos y la última fecha de cada día de la semana", () => {
    const block = buildCalendarBlock(THURSDAY, BOGOTA);
    expect(block).toContain("Hoy es jueves 2026-11-12");
    expect(block).toContain("Ayer: 2026-11-11 · Anteayer: 2026-11-10");
    expect(block).toContain("Semana pasada (lunes a domingo): 2026-11-02 a 2026-11-08");
    expect(block).toContain("Último fin de semana (sábado y domingo): 2026-11-07 a 2026-11-08");
    expect(block).toContain("Mes pasado completo: 2026-10-01 a 2026-10-31");
    expect(block).toContain("lunes 2026-11-09");
    expect(block).toContain("jueves 2026-11-12 (hoy)");
    expect(block).toContain("viernes 2026-11-06");
  });
});
