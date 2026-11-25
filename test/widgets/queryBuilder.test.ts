import { buildWidgetQuery, DESCRIPTION_SEARCH_EXPR, DEFAULT_YEAR_LOOKBACK, undatedQueryCoverage } from "../../src/widgets/queryBuilder";
import type { WidgetRecord } from "../../src/shared/types";

// Sin `dateFrom`/`dateTo` explícitos, el año por default sale de "ahora"
// (ver DEFAULT_YEAR_LOOKBACK en queryBuilder.ts) — se calcula acá igual
// que en el código para no hardcodear un año que se rompería con el
// tiempo.
const CURRENT_YEAR = new Date().getUTCFullYear();
const DEFAULT_FROM_YEAR = String(CURRENT_YEAR - DEFAULT_YEAR_LOOKBACK);
const DEFAULT_TO_YEAR = String(CURRENT_YEAR);

function widget(overrides: Partial<WidgetRecord> = {}): WidgetRecord {
  return {
    tenantId: "t1",
    widgetId: "w1",
    name: "Ventas por producto",
    visualization: "bar",
    metric: { field: "subtotal", aggregation: "sum" },
    groupBy: "description",
    createdAt: "2026-07-29T20:00:00.000Z",
    ...overrides,
  };
}

test("KPI sin groupBy, campo por ítem: una sola fila, agregación directa sin sub-consulta", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ visualization: "kpi", groupBy: undefined, metric: { field: "subtotal", aggregation: "sum" } }),
  );

  expect(sql).toBe("SELECT SUM(subtotal) AS value FROM ticket_analytics.ticket_items WHERE tenant = ? AND CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR) AND COALESCE(doctype, 'sale') IN ('sale', 'credit_note') AND status IN ('parsed', 'needs_review') AND COALESCE(voided, false) = false");
  expect(params).toEqual(["t1", DEFAULT_FROM_YEAR, DEFAULT_TO_YEAR]);
});

// total/discount/tip vienen repetidos una vez por ítem del ticket al que
// pertenecen (ver fields.ts) — sumarlos/promediarlos directo los cuenta de
// más. Se ve exactamente en este caso: un ticket real de $3600 con 3 ítems
// devolvía $10800 antes de este fix (probado contra Athena real).
test("KPI sin groupBy, campo de TICKET (total/discount/tip): colapsa por ticketid antes de sumar", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ visualization: "kpi", groupBy: undefined, metric: { field: "total", aggregation: "sum" } }),
  );

  expect(sql).toBe(
    "SELECT SUM(total) AS value FROM (SELECT ticketid, MAX(total) AS total FROM ticket_analytics.ticket_items " +
      "WHERE tenant = ? AND CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR) AND COALESCE(doctype, 'sale') IN ('sale', 'credit_note') AND status IN ('parsed', 'needs_review') GROUP BY ticketid)",
  );
  expect(params).toEqual(["t1", DEFAULT_FROM_YEAR, DEFAULT_TO_YEAR]);
});

test("bar/donut con groupBy y campo de TICKET: colapsa por (ticketid, groupBy) antes de agrupar afuera", () => {
  const { sql } = buildWidgetQuery(
    widget({ metric: { field: "total", aggregation: "sum" }, groupBy: "port" }),
  );

  expect(sql).toBe(
    "SELECT port AS label, SUM(total) AS value FROM (SELECT ticketid, port, MAX(total) AS total " +
      "FROM ticket_analytics.ticket_items WHERE tenant = ? AND CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR) AND COALESCE(doctype, 'sale') IN ('sale', 'credit_note') AND status IN ('parsed', 'needs_review') GROUP BY ticketid, port) " +
      "GROUP BY port ORDER BY value DESC LIMIT 200",
  );
});

test("rechaza agrupar un campo de ticket (total/discount/tip) por description — no hay forma correcta de repartirlo por ítem", () => {
  expect(() => buildWidgetQuery(widget({ metric: { field: "total", aggregation: "sum" }, groupBy: "description" }))).toThrow(
    /no se puede agrupar/,
  );
  expect(() => buildWidgetQuery(widget({ metric: { field: "discount", aggregation: "sum" }, groupBy: "description" }))).toThrow(
    /no se puede agrupar/,
  );
  expect(() => buildWidgetQuery(widget({ metric: { field: "tip", aggregation: "sum" }, groupBy: "description" }))).toThrow(
    /no se puede agrupar/,
  );
});

test("agrupar un campo de ticket por un campo NO-description (port/status/parsedBy) sí es válido", () => {
  expect(() => buildWidgetQuery(widget({ metric: { field: "total", aggregation: "sum" }, groupBy: "status" }))).not.toThrow();
});

test("bar/donut con groupBy: agrupa, ordena por value y limita a 200", () => {
  const { sql } = buildWidgetQuery(widget());

  expect(sql).toContain("SELECT description AS label, SUM(subtotal) AS value");
  expect(sql).toContain("GROUP BY description");
  expect(sql).toContain("ORDER BY value DESC");
  expect(sql).toContain("LIMIT 200");
});

test("maxGroups recorta las categorías (lo usa el asistente) sin tocar el tope temporal", () => {
  expect(buildWidgetQuery(widget(), 50).sql).toMatch(/LIMIT 50$/);
  expect(buildWidgetQuery(widget({ metric: { field: "total", aggregation: "sum" }, groupBy: "port" }), 50).sql).toMatch(/LIMIT 50$/);
  expect(buildWidgetQuery(widget({ metric: { field: "total", aggregation: "sum" }, groupBy: "day" }), 50).sql).toMatch(/LIMIT 800$/);
});

test("line temporal agrupa por día y ordena cronológicamente", () => {
  const { sql } = buildWidgetQuery(
    widget({ visualization: "line", metric: { field: "total", aggregation: "sum" }, groupBy: "day" }),
  );

  expect(sql).toContain("substr(capturedat, 1, 10) AS group_label");
  expect(sql).toContain("SELECT group_label AS label, SUM(total) AS value");
  expect(sql).toContain("GROUP BY group_label ORDER BY label ASC");
  expect(sql).toContain("ORDER BY label ASC");
  expect(sql.match(/capturedat/g)).toHaveLength(2);
});

test("event_count siempre es COUNT(DISTINCT ticketid), sin importar la agregación elegida", () => {
  const { sql } = buildWidgetQuery(widget({ metric: { field: "event_count", aggregation: "avg" } }));
  expect(sql).toContain("COUNT(DISTINCT ticketid) AS value");
  expect(sql).not.toContain("AVG");
});

test("cada filtro presente agrega su condición y su parámetro, en orden — el año sale de dateFrom/dateTo", () => {
  const { sql, params } = buildWidgetQuery(
    widget({
      filters: { dateFrom: "2026-07-01", dateTo: "2026-07-31", port: "COM3", status: "parsed" },
    }),
  );

  expect(sql).toContain("tenant = ? AND CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR) AND capturedat >= ? AND capturedat <= ? AND COALESCE(doctype, 'sale') IN ('sale', 'credit_note') AND port = ? AND status = ?");
  // dateTo de solo fecha se lleva al final del día — si no, los tickets del 31 quedaban afuera.
  expect(params).toEqual(["t1", "2026", "2026", "2026-07-01", "2026-07-31T23:59:59.999Z", "COM3", "parsed"]);
});

test("dateTo con hora se respeta tal cual", () => {
  const { params } = buildWidgetQuery(widget({ filters: { dateTo: "2026-07-31T12:00:00.000Z" } }));
  expect(params).toContain("2026-07-31T12:00:00.000Z");
});

test("descriptionContains filtra por nombre de producto sin distinguir mayúsculas, como parámetro", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ metric: { field: "subtotal", aggregation: "sum" }, filters: { descriptionContains: "Horne" } }),
  );
  expect(sql).toContain(`strpos(${DESCRIPTION_SEARCH_EXPR}, ?) > 0`);
  expect(sql).not.toContain("Horne");
  expect(params.at(-1)).toBe("horne");
});

test("descriptionContains se normaliza sin tildes: 'Café' y 'cafe' buscan lo mismo", () => {
  const { params } = buildWidgetQuery(
    widget({ metric: { field: "subtotal", aggregation: "sum" }, filters: { descriptionContains: "Café" } }),
  );
  expect(params.at(-1)).toBe("cafe");
});

test("customerContains filtra por cliente sin tildes ni mayúsculas, también con 'total' (dato del ticket)", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ metric: { field: "total", aggregation: "sum" }, groupBy: undefined, filters: { customerContains: "Distribuidora Ñandú" } }),
  );
  expect(sql).toContain("strpos(regexp_replace(normalize(lower(customername), NFD), '\\p{M}', ''), ?) > 0");
  expect(sql).not.toContain("Ñandú");
  expect(params.at(-1)).toBe("distribuidora nandu");
});

test("descriptionContains con un campo del ticket (total) se rechaza: sumaría tickets enteros, no el producto", () => {
  expect(() =>
    buildWidgetQuery(widget({ metric: { field: "total", aggregation: "sum" }, filters: { descriptionContains: "empa" } })),
  ).toThrow(/usá "subtotal"/);
});

// Acota la proyección de particiones de Athena a un rango chico (ver el
// comentario sobre DEFAULT_YEAR_LOOKBACK) — sin esto, un tenant nuevo con
// un solo ticket de hoy obligaba a Athena a barrer ~4500 particiones
// proyectadas (2024-2035 × 12 × 31) y tardaba más de 20s.
test("filters.agentId filtra por sucursal con un parámetro (nunca interpolado) y se combina con total de ticket", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ metric: { field: "total", aggregation: "sum" }, groupBy: undefined, filters: { agentId: "agent-1" } }),
  );

  expect(sql).toContain("AND agentid = ?");
  expect(sql).not.toContain("agent-1");
  expect(params).toContain("agent-1");
  // total es del ticket: sigue colapsando por ticket antes de sumar.
  expect(sql).toContain("MAX(total) AS total");
});

test("sin filtros explícitos, igual acota por año (para no barrer toda la proyección de Athena)", () => {
  const { sql, params } = buildWidgetQuery(widget({ filters: undefined }));
  expect(sql).toContain("WHERE tenant = ? AND CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR)");
  expect(sql).not.toMatch(/capturedat|port =/);
  expect(sql).toContain("status IN ('parsed', 'needs_review')");
  expect(params).toEqual(["t1", DEFAULT_FROM_YEAR, DEFAULT_TO_YEAR]);
});

test("undatedQueryCoverage: sin fechas expone coverageFrom y lookbackYears; con fechas no", () => {
  expect(undatedQueryCoverage(undefined)).toEqual({
    coverageFrom: `${CURRENT_YEAR - DEFAULT_YEAR_LOOKBACK}-01-01`,
    lookbackYears: DEFAULT_YEAR_LOOKBACK,
  });
  expect(undatedQueryCoverage({})).toEqual({
    coverageFrom: `${CURRENT_YEAR - DEFAULT_YEAR_LOOKBACK}-01-01`,
    lookbackYears: DEFAULT_YEAR_LOOKBACK,
  });
  expect(undatedQueryCoverage({ dateFrom: "2026-01-01" })).toBeUndefined();
  expect(undatedQueryCoverage({ dateTo: "2026-12-31" })).toBeUndefined();
  expect(undatedQueryCoverage({ dateFrom: "2026-01-01", dateTo: "2026-12-31" })).toBeUndefined();
});

test("los VALORES de los filtros nunca se interpolan directo en el SQL — siempre van como parámetro", () => {
  const malicious = "COM3'; DROP TABLE ticket_items; --";
  const { sql, params } = buildWidgetQuery(widget({ filters: { port: malicious } }));

  expect(sql).not.toContain(malicious);
  expect(sql).toContain("port = ?");
  expect(params).toContain(malicious);
});

test("un metric.field fuera de la lista blanca nunca llega a generar SQL", () => {
  expect(() =>
    buildWidgetQuery(widget({ metric: { field: "'; DROP TABLE ticket_items; --", aggregation: "sum" } as never })),
  ).toThrow(/campo de métrica inválido/);
});

test("una aggregation fuera de la lista blanca nunca llega a generar SQL", () => {
  expect(() => buildWidgetQuery(widget({ metric: { field: "subtotal", aggregation: "median" as never } }))).toThrow(
    /agregación inválida/,
  );
});

test("un groupBy fuera de la lista blanca nunca llega a generar SQL", () => {
  expect(() => buildWidgetQuery(widget({ groupBy: "1=1; --" }))).toThrow(/campo de agrupación inválido/);
});

test("los distintos campos de agregación producen la función SQL correcta", () => {
  expect(buildWidgetQuery(widget({ visualization: "kpi", groupBy: undefined, metric: { field: "total", aggregation: "avg" } })).sql).toContain(
    "AVG(total)",
  );
  expect(buildWidgetQuery(widget({ visualization: "kpi", groupBy: undefined, metric: { field: "total", aggregation: "max" } })).sql).toContain(
    "MAX(total)",
  );
  expect(buildWidgetQuery(widget({ visualization: "kpi", groupBy: undefined, metric: { field: "total", aggregation: "min" } })).sql).toContain(
    "MIN(total)",
  );
});

// --- groupBy "hour" y zona horaria ---

test("groupBy hour sin zona: recorta el ISO a la hora en UTC, orden cronológico", () => {
  const { sql } = buildWidgetQuery(widget({ visualization: "line", groupBy: "hour", metric: { field: "subtotal", aggregation: "sum" } }));

  expect(sql).toContain("replace(substr(capturedat, 1, 13), 'T', ' ') AS label");
  expect(sql).toContain("ORDER BY label ASC");
});

test("groupBy hour con zona: convierte con at_timezone y la zona va inlineada", () => {
  const { sql } = buildWidgetQuery(
    widget({ visualization: "line", groupBy: "hour", metric: { field: "subtotal", aggregation: "sum" } }),
    undefined,
    "America/Bogota",
  );

  expect(sql).toContain("format_datetime(at_timezone(from_iso8601_timestamp(capturedat), 'America/Bogota'), 'yyyy-MM-dd HH')");
});

// --- groupBy "hourOfDay" / "weekday": la hora/día de la semana juntando todos los días ---

test("groupBy hourOfDay con zona: hora 00–23 local, UNA fila por hora del día (no por fecha) y orden por etiqueta", () => {
  const { sql } = buildWidgetQuery(
    widget({ visualization: "bar", groupBy: "hourOfDay", metric: { field: "event_count", aggregation: "count" } }),
    50,
    "America/Bogota",
  );

  expect(sql).toContain("format_datetime(at_timezone(from_iso8601_timestamp(capturedat), 'America/Bogota'), 'HH') AS label");
  expect(sql).not.toContain("yyyy-MM-dd");
  expect(sql).toContain("GROUP BY format_datetime(at_timezone(from_iso8601_timestamp(capturedat), 'America/Bogota'), 'HH') ORDER BY label ASC");
});

test("groupBy hourOfDay sin zona: la hora UTC del ISO", () => {
  const { sql } = buildWidgetQuery(widget({ visualization: "bar", groupBy: "hourOfDay", metric: { field: "subtotal", aggregation: "sum" } }));

  expect(sql).toContain("substr(capturedat, 12, 2) AS label");
  expect(sql).toContain("ORDER BY label ASC");
});

test("groupBy hourOfDay con una métrica de ticket (total): la sub-consulta usa alias (la expresión necesita capturedat) y suma cada ticket una vez", () => {
  const { sql } = buildWidgetQuery(
    widget({ visualization: "bar", groupBy: "hourOfDay", metric: { field: "total", aggregation: "sum" } }),
    50,
    "America/Bogota",
  );

  expect(sql).toContain("'HH') AS group_label, MAX(total) AS total FROM");
  expect(sql).toContain("GROUP BY ticketid,");
  expect(sql).toContain("SELECT group_label AS label, SUM(total) AS value");
  expect(sql).toContain("GROUP BY group_label ORDER BY label ASC");
});

test("groupBy weekday: día ISO de la semana ('e': 1 = lunes) en la zona del negocio", () => {
  const { sql } = buildWidgetQuery(
    widget({ visualization: "bar", groupBy: "weekday", metric: { field: "event_count", aggregation: "count" } }),
    50,
    "America/Bogota",
  );

  expect(sql).toContain("format_datetime(at_timezone(from_iso8601_timestamp(capturedat), 'America/Bogota'), 'e') AS label");
  expect(sql).toContain("ORDER BY label ASC");
});

test("hourOfDay/weekday con una zona inválida: se rechaza antes de generar SQL", () => {
  const w = widget({ visualization: "bar", groupBy: "hourOfDay", metric: { field: "subtotal", aggregation: "sum" } });
  expect(() => buildWidgetQuery(w, undefined, "America/Bogota'); DROP TABLE x;--")).toThrow(/zona horaria inválida/);
});

test("groupBy day con zona: fecha local, y los filtros de fecha comparan la fecha local", () => {
  const { sql, params } = buildWidgetQuery(
    widget({
      groupBy: "day",
      metric: { field: "subtotal", aggregation: "sum" },
      filters: { dateFrom: "2026-10-19", dateTo: "2026-10-19" },
    }),
    undefined,
    "America/Bogota",
  );

  expect(sql).toContain("'America/Bogota'), 'yyyy-MM-dd') >= ?");
  expect(sql).toContain("'America/Bogota'), 'yyyy-MM-dd') <= ?");
  expect(params.slice(-2)).toEqual(["2026-10-19", "2026-10-19"]);
});

test("zona horaria inválida o con intento de inyección: se rechaza antes de generar SQL", () => {
  const w = widget({ groupBy: "hour", metric: { field: "subtotal", aggregation: "sum" } });

  expect(() => buildWidgetQuery(w, undefined, "x'); DROP TABLE t;--")).toThrow(/zona horaria inválida/);
  expect(() => buildWidgetQuery(w, undefined, "Mars/Olympus")).toThrow(/zona horaria inválida/);
});

test("groupBy volume: agrupa por la medida del nombre, filtra anulados y no agrega placeholders", () => {
  const { sql, params } = buildWidgetQuery(widget({ groupBy: "volume", metric: { field: "quantity", aggregation: "sum" } }));

  expect(sql).toContain("regexp_extract(lower(description)");
  expect(sql).toContain("COALESCE(voided, false) = false");
  expect(sql).toMatch(/GROUP BY concat\(.*\) ORDER BY value DESC LIMIT 200$/);
  // Cada `?` del SQL es un parámetro: la regex inlineada no puede traer ninguno.
  expect((sql.match(/\?/g) ?? []).length).toBe(params.length);
});

test("groupBy volume con un valor por ticket (total) se rechaza, igual que description", () => {
  expect(() => buildWidgetQuery(widget({ groupBy: "volume", metric: { field: "total", aggregation: "sum" } }))).toThrow(/un valor por ítem/);
});

test("filtro docType credit_note: cuenta solo notas crédito (no ventas)", () => {
  const { sql, params } = buildWidgetQuery(
    widget({ visualization: "kpi", groupBy: undefined, metric: { field: "event_count", aggregation: "count" }, filters: { docType: "credit_note" } }),
  );

  expect(sql).toContain("COALESCE(doctype, 'sale') = ?");
  expect(sql).not.toContain("IN ('sale', 'credit_note')");
  expect(sql).not.toContain("COALESCE(doctype, 'sale') = 'sale'");
  expect(params).toContain("credit_note");
});
