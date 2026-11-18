import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { example38ColParser } from "../../src/parsing/parsers/example38col";
import type { ParsedTicket } from "../../src/parsing/types";
import type { WidgetRecord } from "../../src/shared/types";
import { buildWidgetQuery, DESCRIPTION_SEARCH_EXPR, normalizeSearchText } from "../../src/widgets/queryBuilder";

// Ejecuta el subconjunto SQL compartido por Athena/SQLite sobre filas reales.
// Así se comprueban resultados económicos y deduplicación, no solo el SQL.
let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.function("strpos", (value, search) => String(value).indexOf(String(search)) + 1);
  // SQLite no tiene normalize/regexp_replace de Trino: se emula la misma regla.
  db.function("strip_accents", (value) => normalizeSearchText(String(value)));
  db.exec("ATTACH DATABASE ':memory:' AS ticket_analytics");
  db.exec(`CREATE TABLE ticket_analytics.ticket_items (
    tenant TEXT, year TEXT, ticketid TEXT, capturedat TEXT, port TEXT,
    agentid TEXT, parsedby TEXT, status TEXT, description TEXT,
    quantity REAL, unitprice REAL, subtotal REAL, voided INTEGER,
    total REAL, discount REAL, tip REAL, tax REAL, doctype TEXT, customername TEXT, paymentmethod TEXT
  )`);
});
afterEach(() => db.close());

function addTicket(ticketid: string, parsed: ParsedTicket, status = "parsed", capturedat = "2026-07-01T12:00:00.000Z") {
  const insert = db.prepare("INSERT INTO ticket_analytics.ticket_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const item of parsed.items) {
    insert.run("t1", capturedat.slice(0, 4), ticketid, capturedat, "COM3", "a1", "deterministic", status,
      item.description, item.quantity, item.unitPrice, item.subtotal, item.voided ? 1 : 0,
      parsed.total, parsed.discount ?? null, parsed.tip ?? null, parsed.tax ?? null, parsed.docType ?? null, parsed.customerName ?? null, parsed.paymentMethod ?? null);
  }
}

function query(field: string, aggregation: "sum" | "avg" | "count" = "sum", extras: Partial<WidgetRecord> = {}) {
  const widget: WidgetRecord = {
    tenantId: "t1", widgetId: "w1", name: "Métrica", createdAt: "2026-07-01T00:00:00.000Z", visualization: "kpi",
    metric: { field, aggregation }, filters: { dateFrom: "2026-01-01", dateTo: "2026-12-31" }, ...extras,
  };
  const { sql, params } = buildWidgetQuery(widget);
  return db.prepare(sql.replaceAll(DESCRIPTION_SEARCH_EXPR, "strip_accents(description)")).all(...params);
}

test("fixture con anulación: ventas 5250, tres unidades y ningún comprador de la hamburguesa anulada", () => {
  const parsed = example38ColParser.parse(readFileSync(join(process.cwd(), "fixtures/sample-tickets/05-item-anulado.txt"), "utf8"))!;
  addTicket("confirmado", parsed);

  expect(query("subtotal")).toEqual([{ value: 5250 }]);
  expect(query("quantity")).toEqual([{ value: 3 }]);
  expect(query("total")).toEqual([{ value: 5250 }]);
  expect(query("event_count")).toEqual([{ value: 1 }]);
  expect(query("event_count", "count", { filters: { descriptionContains: "Hamburguesa" } })).toEqual([{ value: 0 }]);
  expect(query("event_count", "count", { groupBy: "description" }).map((row) => row.label)).not.toContain("Hamburguesa Compl.");
});

test("descriptionContains encuentra 'Café solo' buscando 'cafe' (sin tildes ni mayúsculas)", () => {
  addTicket("cafe", { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [{ description: "Café solo", quantity: 2, unitPrice: 5, subtotal: 10 }] });

  expect(query("quantity", "sum", { filters: { dateFrom: "2026-01-01", dateTo: "2026-12-31", descriptionContains: "cafe" } })).toEqual([{ value: 2 }]);
  expect(query("quantity", "sum", { filters: { dateFrom: "2026-01-01", dateTo: "2026-12-31", descriptionContains: "CAFÉ" } })).toEqual([{ value: 2 }]);
});

test("las métricas por defecto cuentan parsed y needs_review; el filtro de estado y los diagnósticos los separan", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [{ description: "Café", quantity: 1, unitPrice: 10, subtotal: 10 }] };
  addTicket("confirmado", ticket);
  addTicket("revisar", { ...ticket, total: 100 }, "needs_review");

  expect(query("total")).toEqual([{ value: 110 }]);
  expect(query("total", "sum", { filters: { status: "needs_review" } })).toEqual([{ value: 100 }]);
  expect(query("total", "sum", { filters: { status: "parsed" } })).toEqual([{ value: 10 }]);
  expect(query("event_count", "count", { groupBy: "status" })).toHaveLength(2);
  expect(query("event_count", "count", { groupBy: "parsedBy" })).toEqual([{ label: "deterministic", value: 2 }]);
});

test("AVG temporal transporta los pesos por ticket: 100 y 10 en días de 1 y 99 tickets producen 10,9", () => {
  const ticket: ParsedTicket = { total: 100, timestamp: "2026-07-01T12:00:00.000Z", items: [
    { description: "A", quantity: 1, unitPrice: 50, subtotal: 50 },
    { description: "B", quantity: 1, unitPrice: 50, subtotal: 50 },
  ] };
  addTicket("caro", ticket);
  for (let n = 0; n < 99; n++) addTicket(`normal-${n}`, { ...ticket, total: 10 }, "parsed", "2026-07-02T12:00:00.000Z");
  const daily = query("total", "avg", { groupBy: "day" });
  expect(daily).toEqual([
    { label: "2026-07-01", value: 100, sample_count: 1 },
    { label: "2026-07-02", value: 10, sample_count: 99 },
  ]);
  const weighted = daily.reduce((sum, row) => sum + Number(row.value) * Number(row.sample_count), 0) /
    daily.reduce((sum, row) => sum + Number(row.sample_count), 0);
  expect(weighted).toBe(10.9);
  expect(query("total", "avg")).toEqual([{ value: 10.9, sample_count: 100 }]);
});

test("sin observaciones SUM/AVG siguen siendo NULL, mientras opcionales ausentes son cero por ticket observado", () => {
  expect(query("total")).toEqual([{ value: null }]);
  expect(query("discount", "avg")).toEqual([{ value: null, sample_count: 0 }]);
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [{ description: "Café", quantity: 1, unitPrice: 10, subtotal: 10 }] };
  addTicket("sin-descuento", ticket);
  addTicket("con-descuento", { ...ticket, discount: 2 });
  expect(query("discount", "avg")).toEqual([{ value: 1, sample_count: 2 }]);
  expect(query("tip")).toEqual([{ value: 0 }]);
  expect(query("tax")).toEqual([{ value: 0 }]);
});

test("fechas inclusivas y filtro histórico: un límite único antiguo no genera particiones invertidas", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2024-01-01T00:00:00.000Z", items: [{ description: "Café", quantity: 1, unitPrice: 10, subtotal: 10 }] };
  addTicket("ultimo-segundo", ticket, "parsed", "2024-01-31T23:59:59.999Z");
  addTicket("dia-siguiente", ticket, "parsed", "2024-02-01T00:00:00.000Z");
  expect(query("total", "sum", { filters: { dateTo: "2024-01-31" } })).toEqual([{ value: 10 }]);
});

test("un ticket descartado o fallido nunca cuenta en las métricas por defecto", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [{ description: "Café", quantity: 1, unitPrice: 10, subtotal: 10 }] };
  addTicket("ok", ticket);
  addTicket("descartado", { ...ticket, total: 999 }, "discarded");
  addTicket("fallido", { ...ticket, total: 888 }, "failed");

  expect(query("total")).toEqual([{ value: 10 }]);
});

test("las compras no cuentan; las notas crédito restan en las sumas y no cuentan como ventas; las filas sin docType (anteriores al campo) son ventas", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [{ description: "Agua", quantity: 1, unitPrice: 10, subtotal: 10 }] };
  addTicket("legacy", ticket); // docType NULL: fila escrita antes de existir el campo
  addTicket("venta", { ...ticket, docType: "sale" });
  addTicket("compra", { ...ticket, total: 500, docType: "purchase" });
  // Una nota crédito se guarda en negativo: devolvieron 4 de las 20 vendidas.
  addTicket("nota", { ...ticket, total: -4, docType: "credit_note", items: [{ description: "Agua", quantity: -1, unitPrice: 10, subtotal: -4 }] });

  // Las sumas quedan netas: 10 + 10 − 4.
  expect(query("total")).toEqual([{ value: 16 }]);
  expect(query("subtotal", "sum", { groupBy: "description" })).toEqual([{ label: "Agua", value: 16 }]);
  expect(query("quantity")).toEqual([{ value: 1 }]);
  // Pero la nota no es una venta: ni se cuenta ni mueve el ticket promedio.
  expect(query("event_count")).toEqual([{ value: 2 }]);
  expect(query("total", "avg")).toEqual([{ value: 10, sample_count: 2 }]);
});

test("agrupar por medio de pago suma cada ticket una sola vez (aunque tenga varios ítems) y deja sin dato a los viejos", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [
    { description: "Agua", quantity: 1, unitPrice: 5, subtotal: 5 },
    { description: "Hielo", quantity: 1, unitPrice: 5, subtotal: 5 },
  ] };
  addTicket("q1", { ...ticket, paymentMethod: "QR" });
  addTicket("q2", { ...ticket, total: 30, paymentMethod: "QR" });
  addTicket("e1", { ...ticket, total: 7, paymentMethod: "Efectivo" });
  addTicket("viejo", { ...ticket, total: 3 });

  expect(query("total", "sum", { groupBy: "paymentMethod" })).toEqual(expect.arrayContaining([
    { label: "QR", value: 40 },
    { label: "Efectivo", value: 7 },
    { label: null, value: 3 },
  ]));
  expect(query("event_count", "count", { groupBy: "paymentMethod" })).toEqual(expect.arrayContaining([
    { label: "QR", value: 2 },
    { label: "Efectivo", value: 1 },
    { label: null, value: 1 },
  ]));
});

test("filtrar por medio de pago: valor exacto, un ticket una vez, y un medio sin ventas da NULL (no el total)", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [
    { description: "Agua", quantity: 1, unitPrice: 5, subtotal: 5 },
    { description: "Hielo", quantity: 1, unitPrice: 5, subtotal: 5 },
  ] };
  addTicket("q1", { ...ticket, paymentMethod: "QR" });
  addTicket("q2", { ...ticket, total: 30, paymentMethod: "QR" });
  addTicket("e1", { ...ticket, total: 7, paymentMethod: "Efectivo" });
  addTicket("viejo", { ...ticket, total: 3 });

  expect(query("total", "sum", { filters: { paymentMethod: "QR" } })).toEqual([{ value: 40 }]);
  expect(query("event_count", "count", { filters: { paymentMethod: "QR" } })).toEqual([{ value: 2 }]);
  expect(query("subtotal", "sum", { filters: { paymentMethod: "Efectivo" } })).toEqual([{ value: 10 }]);
  // El caso del bug: "datafono" no existe en los datos -> sin ventas, NO el total de todo (50).
  expect(query("total", "sum", { filters: { paymentMethod: "Datafono" } })).toEqual([{ value: null }]);
  expect(query("total", "sum")).toEqual([{ value: 50 }]);
});

test("agrupar por cliente reparte el total por comprador y deja sin dato a las ventas sin cliente", () => {
  const ticket: ParsedTicket = { total: 10, timestamp: "2026-07-01T12:00:00.000Z", items: [
    { description: "Agua", quantity: 1, unitPrice: 5, subtotal: 5 },
    { description: "Hielo", quantity: 1, unitPrice: 5, subtotal: 5 },
  ] };
  addTicket("a1", { ...ticket, customerName: "CLIENTE A" });
  addTicket("a2", { ...ticket, total: 30, customerName: "CLIENTE A" });
  addTicket("b1", { ...ticket, total: 7, customerName: "CLIENTE B" });
  addTicket("sin", { ...ticket, total: 3 });

  const rows = query("total", "sum", { groupBy: "customer" });
  expect(rows).toEqual(expect.arrayContaining([
    { label: "CLIENTE A", value: 40 },
    { label: "CLIENTE B", value: 7 },
    { label: null, value: 3 },
  ]));
  expect(rows).toHaveLength(3);
});
