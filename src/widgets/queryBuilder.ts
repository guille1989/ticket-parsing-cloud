import {
  DAILY_AVG_AGGREGATION,
  EVENT_COUNT_FIELD,
  groupByExpression,
  isItemLevelGroupBy,
  isTemporalGroupByField,
  isTicketLevelField,
  isTimeOfDayGroupBy,
  isValidAggregation,
  isValidGroupByField,
  isValidMetricField,
  isValidTimeZone,
  localDateExpression,
  numericColumn,
} from "./fields.js";
import type { WidgetRecord } from "../shared/types.js";
import { SALES_AND_CREDIT_NOTES_FILTER, SALES_ONLY_FILTER } from "../shared/salesFilters.js";
import { dateFilterError, isDateOnly, normalizeDateFilter } from "./dateFilters.js";

// Deben coincidir con `analyticsDatabaseName`/`analyticsTableName` en
// ticket-parsing-cloud-stack.ts.
const ANALYTICS_DATABASE = "ticket_analytics";
const ANALYTICS_TABLE = "ticket_items";

/**
 * Descripción del ítem en minúsculas y sin tildes (NFD + quitar marcas
 * combinantes), para buscar por nombre de producto sin importar mayúsculas ni
 * acentos: "cafe" tiene que encontrar "Café solo". Debe coincidir con
 * `normalizeSearchText`, que normaliza el texto buscado.
 */
export const DESCRIPTION_SEARCH_EXPR = "regexp_replace(normalize(lower(description), NFD), '\\p{M}', '')";

/** Igual que `DESCRIPTION_SEARCH_EXPR` pero sobre el nombre del cliente (un valor por ticket, repetido en sus filas). */
export const CUSTOMER_SEARCH_EXPR = "regexp_replace(normalize(lower(customername), NFD), '\\p{M}', '')";

export function normalizeSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

// Tope de categorías de un widget (barras/dona). El dashboard las muestra
// todas con scroll, así que tiene que cubrir el catálogo de un negocio:
// con 50, el widget por producto de Empanadas Típicas ya llegaba justo al
// tope. El asistente pide menos (ASSISTANT_MAX_GROUPS en askHandler.ts)
// porque cada fila le llega a Bedrock como tokens de entrada.
export const MAX_GROUPS = 200;
const MAX_TIME_POINTS = 800;

const AGG_SQL: Record<string, string> = { sum: "SUM", avg: "AVG", max: "MAX", min: "MIN", count: "COUNT" };

export interface AthenaQuery {
  sql: string;
  params: string[];
}

/**
 * Arma el SQL de Athena para un widget. Los IDENTIFICADORES (columna de
 * métrica, columna de agrupación) salen únicamente de la lista blanca de
 * `fields.ts` — nunca de un string del usuario concatenado directo, ni
 * siquiera el que ya pasó la validación al guardar el widget (esta función
 * vuelve a validar, es la última línea de defensa antes de generar SQL de
 * verdad). Los VALORES (tenantId, fechas, texto de filtros) viajan como
 * `ExecutionParameters` de Athena (placeholders `?`), nunca interpolados.
 */
export function buildWidgetQuery(widget: WidgetRecord, maxGroups: number = MAX_GROUPS, timeZone?: string): AthenaQuery {
  if (!isValidMetricField(widget.metric.field)) {
    throw new Error(`campo de métrica inválido: "${widget.metric.field}"`);
  }
  if (!isValidAggregation(widget.metric.aggregation)) {
    throw new Error(`agregación inválida: "${widget.metric.aggregation}"`);
  }
  if (widget.groupBy !== undefined && !isValidGroupByField(widget.groupBy)) {
    throw new Error(`campo de agrupación inválido: "${widget.groupBy}"`);
  }
  // "total"/"discount"/"tip" son del ticket, no del ítem — no hay forma
  // correcta de repartirlos entre las descripciones de un mismo ticket.
  // Para desglosar por producto existe "subtotal", que sí es por ítem.
  if (isItemLevelGroupBy(widget.groupBy) && isTicketLevelField(widget.metric.field)) {
    throw new Error(
      `no se puede agrupar "${widget.metric.field}" (un valor por ticket) por "${widget.groupBy}" (un valor por ítem) — usá "subtotal" para desglosar por producto`,
    );
  }
  // Mismo motivo que arriba: filtrar ítems por descripción y después sumar
  // el total del ticket daría el total de los tickets que tienen ese
  // producto, no lo que se vendió de él.
  if (widget.filters?.descriptionContains && isTicketLevelField(widget.metric.field)) {
    throw new Error(
      `no se puede filtrar "${widget.metric.field}" (un valor por ticket) por descripción de producto — usá "subtotal" (o "quantity" para unidades)`,
    );
  }

  if (timeZone !== undefined && timeZone !== "UTC" && !isValidTimeZone(timeZone)) {
    throw new Error(`zona horaria inválida: "${timeZone}"`);
  }
  const dateError = dateFilterError(widget.filters ?? {});
  if (dateError) throw new Error(dateError);

  const { whereClause, params } = buildWhere(widget, timeZone);
  const from = `${ANALYTICS_DATABASE}.${ANALYTICS_TABLE}`;

  // "event_count" cuenta tickets, no filas — la tabla tiene una fila por
  // ÍTEM, así que un ticket con 3 ítems no puede contar como 3 eventos. La
  // agregación elegida no aplica acá, se ignora a propósito.
  if (widget.metric.field === EVENT_COUNT_FIELD) {
    return buildDirectQuery(from, whereClause, params, "COUNT(DISTINCT ticketid)", widget.groupBy, maxGroups, timeZone);
  }

  const column = numericColumn(widget.metric.field);
  const aggSql = AGG_SQL[widget.metric.aggregation];

  // total/discount/tip vienen repetidos en cada fila del ticket al que
  // pertenecen (ver `fields.ts`) — sumarlos/promediarlos directo cuenta esa
  // repetición una vez por ítem. Se resuelve colapsando a un valor por
  // ticket ANTES de agregar: MAX(columna) agrupado por ticketid da lo
  // mismo que el valor único ya que está duplicado, así que no altera el
  // dato, solo elimina las copias antes de que la agregación de afuera las
  // vuelva a contar.
  if (isTicketLevelField(widget.metric.field)) {
    return buildTicketLevelQuery(from, whereClause, params, column, aggSql, widget.groupBy, maxGroups, timeZone);
  }

  return buildDirectQuery(from, whereClause, params, `${aggSql}(${column})`, widget.groupBy, maxGroups, timeZone,
    aggSql === "AVG" ? `COUNT(${column})` : undefined);
}

/**
 * Días entre la primera y la última venta que cumplen los filtros del widget
 * (ambos incluidos). Es el denominador del promedio diario cuando el rango no
 * trae las dos fechas (período "Todo"). Devuelve NULL si no hay ventas.
 */
export function buildDaySpanQuery(widget: WidgetRecord, timeZone?: string): AthenaQuery {
  if (timeZone !== undefined && timeZone !== "UTC" && !isValidTimeZone(timeZone)) {
    throw new Error(`zona horaria inválida: "${timeZone}"`);
  }
  const dateError = dateFilterError(widget.filters ?? {});
  if (dateError) throw new Error(dateError);
  const { whereClause, params } = buildWhere(widget, timeZone);
  const day = `CAST(${localDateExpression(timeZone)} AS date)`;
  return {
    sql:
      `SELECT date_diff('day', MIN(${day}), MAX(${day})) + 1 AS value ` +
      `FROM ${ANALYTICS_DATABASE}.${ANALYTICS_TABLE} WHERE ${whereClause}`,
    params,
  };
}

// `capturedat` (usado en los filtros de fecha de abajo) es una columna
// normal, no una de partición — filtrar solo por ella no le dice nada a
// Athena sobre qué particiones puede saltear. Sin acotar `year` (columna
// de partición de verdad), la proyección declarada en el stack
// (2024-2035 × 12 meses — ver `analyticsTable` en
// ticket-parsing-cloud-stack.ts) obliga a Athena a barrer ~140
// particiones por tenant así no haya un tenant nuevo con un solo ticket
// de hoy — eso fue justo lo que causó el timeout de 20s la primera vez
// que se probó un widget de verdad. (Hasta 2026-08-09 también existía
// partición por día, que multiplicaba esto x31 — ver PROYECTO.md sección
// 10.1 sobre el costo de S3 que generó.)
//
// `CAST(year AS VARCHAR)`, no `year` a secas: la tabla de Glue declara la
// columna `year` como `string` (`partitionKeys` en el stack), pero la
// proyección de particiones la define con `"projection.year.type":
// "integer"` — Athena arma el plan de la consulta según ESE tipo
// proyectado. El CAST del lado del parámetro (`CAST(? AS VARCHAR)`) era
// para lo mismo visto desde el otro lado: Athena parsea cada parámetro
// como literal SQL y "2025" sin comillas es un integer. Desde 2026-10-16
// athenaQuery.ts manda todos los parámetros entre comillas (ver
// `toSqlStringLiteral`), así que ese CAST ya es redundante — se deja
// porque no cambia el resultado y la consulta ya está probada así contra
// Athena real.
/** Años de partición Athena que se abarcan cuando la consulta no trae dateFrom/dateTo. */
export const DEFAULT_YEAR_LOOKBACK = 1;

/**
 * Meta de cobertura cuando la query no trae fechas explícitas: Athena acota
 * particiones a ~DEFAULT_YEAR_LOOKBACK años hacia atrás. El asistente debe
 * decir esa ventana y no presentar el total como "desde siempre".
 */
export function undatedQueryCoverage(filters?: { dateFrom?: string; dateTo?: string }): {
  coverageFrom: string;
  lookbackYears: number;
} | undefined {
  if (filters?.dateFrom || filters?.dateTo) return undefined;
  const currentYear = new Date().getUTCFullYear();
  const fromYear = currentYear - DEFAULT_YEAR_LOOKBACK;
  return { coverageFrom: `${fromYear}-01-01`, lookbackYears: DEFAULT_YEAR_LOOKBACK };
}

/** Una SUMA (o el promedio diario, que parte de una suma) resta las notas crédito; todo lo demás cuenta solo ventas. */
function netsCreditNotes(widget: WidgetRecord): boolean {
  if (widget.metric.field === EVENT_COUNT_FIELD) return false;
  return widget.metric.aggregation === "sum" || widget.metric.aggregation === DAILY_AVG_AGGREGATION;
}

function buildWhere(widget: WidgetRecord, timeZone?: string): { whereClause: string; params: string[] } {
  const params: string[] = [widget.tenantId];
  const conditions = ["tenant = ?"];

  const dateFrom = widget.filters?.dateFrom ? normalizeDateFilter(widget.filters.dateFrom) : undefined;
  const dateTo = widget.filters?.dateTo ? normalizeDateFilter(widget.filters.dateTo) : undefined;
  // Las particiones son UTC. Un día local de Año Nuevo puede ocupar dos
  // años UTC; ±24h es una cota conservadora para cualquier zona IANA.
  const partitionYear = (value: string, end: boolean): number => {
    const date = new Date(isDateOnly(value) ? `${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z` : value);
    if (isDateOnly(value) && timeZone && timeZone !== "UTC" && timeZone !== "Etc/UTC") {
      date.setUTCDate(date.getUTCDate() + (end ? 1 : -1));
    }
    return date.getUTCFullYear();
  };
  const currentYear = new Date().getUTCFullYear();
  const fromYear = dateFrom ? partitionYear(dateFrom, false) : Math.min(currentYear - DEFAULT_YEAR_LOOKBACK, dateTo ? partitionYear(dateTo, true) : currentYear);
  const toYear = dateTo ? partitionYear(dateTo, true) : Math.max(currentYear, fromYear);
  conditions.push("CAST(year AS VARCHAR) >= CAST(? AS VARCHAR) AND CAST(year AS VARCHAR) <= CAST(? AS VARCHAR)");
  params.push(String(fromYear), String(toYear));

  // Con zona horaria, "desde/hasta" son días LOCALES: se compara la fecha
  // local de cada ticket, no el instante UTC (si no, "hoy" en Bogotá cortaba
  // a las 19:00 locales).
  const dateCol = timeZone ? localDateExpression(timeZone) : "capturedat";
  if (dateFrom) {
    if (timeZone && isDateOnly(dateFrom)) {
      conditions.push(`${dateCol} >= ?`);
    } else {
      conditions.push("capturedat >= ?");
    }
    params.push(dateFrom);
  }
  if (dateTo) {
    if (timeZone && isDateOnly(dateTo)) {
      conditions.push(`${dateCol} <= ?`);
      params.push(dateTo);
    } else {
      conditions.push("capturedat <= ?");
      params.push(inclusiveDateTo(dateTo));
    }
  }
  // Solo ventas. Las filas anteriores al campo no lo traen (NULL = venta).
  // Las compras nunca se mezclan. Las notas crédito (montos en negativo) entran
  // solo cuando la métrica es una SUMA, para que el total quede neto; un conteo,
  // un promedio, un máximo o un mínimo las sacaría de quicio (el "ticket
  // promedio" no es el promedio de ventas y devoluciones juntas).
  // Con docType explícito se consulta solo ese tipo (p. ej. "¿cuántas notas crédito?").
  if (widget.filters?.docType) {
    conditions.push("COALESCE(doctype, 'sale') = ?");
    params.push(widget.filters.docType);
  } else {
    conditions.push(netsCreditNotes(widget) ? SALES_AND_CREDIT_NOTES_FILTER : SALES_ONLY_FILTER);
  }
  if (widget.filters?.port) {
    conditions.push("port = ?");
    params.push(widget.filters.port);
  }
  if (widget.filters?.agentId) {
    conditions.push("agentid = ?");
    params.push(widget.filters.agentId);
  }
  // Valor exacto de PAYMENT_METHODS (se valida al crear el widget / en la
  // consulta del asistente). Es un dato del ticket, igual en todas sus filas.
  if (widget.filters?.paymentMethod) {
    conditions.push("paymentmethod = ?");
    params.push(widget.filters.paymentMethod);
  }
  if (widget.filters?.status) {
    conditions.push("status = ?");
    params.push(widget.filters.status);
  } else if (widget.groupBy !== "status" && widget.groupBy !== "parsedBy") {
    // Las métricas de negocio cuentan las ventas que ya tienen filas de
    // analítica y no fueron descartadas: `parsed` y `needs_review`. Los
    // tickets-imagen (POS que imprimen la factura como bitmap) entran
    // siempre como `needs_review` porque los lee un modelo de visión, y
    // excluirlos dejaba al negocio sin cifras. `discarded` y `failed` no
    // tienen filas. Las agrupaciones de diagnóstico conservan todos los estados.
    conditions.push("status IN ('parsed', 'needs_review')");
  }
  if (!isTicketLevelField(widget.metric.field) &&
      (widget.metric.field !== EVENT_COUNT_FIELD || isItemLevelGroupBy(widget.groupBy) || widget.filters?.descriptionContains)) {
    // NULL corresponde a filas legacy anteriores a la marca de anulación.
    conditions.push("COALESCE(voided, false) = false");
  }
  // strpos y no LIKE: así un "%" o "_" en el texto se busca tal cual, sin
  // tener que escaparlo como comodín.
  if (widget.filters?.descriptionContains) {
    conditions.push(`strpos(${DESCRIPTION_SEARCH_EXPR}, ?) > 0`);
    params.push(normalizeSearchText(widget.filters.descriptionContains));
  }
  // El cliente es un dato del ticket (no del ítem): no afecta cómo se agregan
  // total/descuento/propina, que igual se colapsan por ticket.
  if (widget.filters?.customerContains) {
    conditions.push(`strpos(${CUSTOMER_SEARCH_EXPR}, ?) > 0`);
    params.push(normalizeSearchText(widget.filters.customerContains));
  }

  return { whereClause: conditions.join(" AND "), params };
}

/**
 * `capturedat` es un ISO-8601 con hora y se compara como texto, así que
 * un `dateTo` de solo fecha ("2026-10-31") quedaba por debajo de cualquier
 * ticket de ese mismo día ("2026-10-31T10:00..." > "2026-10-31") y el
 * último día del rango se perdía entero. Se lleva al final del día.
 */
function inclusiveDateTo(dateTo: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateTo) ? `${dateTo}T23:59:59.999Z` : dateTo;
}

/** Métricas por ítem (quantity/unitPrice/subtotal) y event_count: se agregan directo, sin sub-consulta. */
function buildDirectQuery(
  from: string,
  whereClause: string,
  params: string[],
  selectExpr: string,
  groupBy: string | undefined,
  maxGroups: number,
  timeZone?: string,
  sampleCountExpr?: string,
): AthenaQuery {
  const selection = `${selectExpr} AS value${sampleCountExpr ? `, ${sampleCountExpr} AS sample_count` : ""}`;
  if (!groupBy) {
    return { sql: `SELECT ${selection} FROM ${from} WHERE ${whereClause}`, params };
  }
  const groupColumn = groupByExpression(groupBy as never, timeZone);
  // Tiempo (día/hora) y momento del día/semana salen ordenados por etiqueta: es una curva, no un ranking.
  const byLabel = isTemporalGroupByField(groupBy) || isTimeOfDayGroupBy(groupBy);
  const orderBy = byLabel ? "label ASC" : "value DESC";
  const limit = byLabel ? MAX_TIME_POINTS : maxGroups;
  return {
    sql:
      `SELECT ${groupColumn} AS label, ${selection} ` +
      `FROM ${from} WHERE ${whereClause} ` +
      `GROUP BY ${groupColumn} ORDER BY ${orderBy} LIMIT ${limit}`,
    params,
  };
}

/** Métricas de ticket (total/discount/tip): colapsa por ticket en una sub-consulta antes de agregar. */
function buildTicketLevelQuery(
  from: string,
  whereClause: string,
  params: string[],
  column: string,
  aggSql: string,
  groupBy: string | undefined,
  maxGroups: number,
  timeZone?: string,
): AthenaQuery {
  // La ausencia de estos campos significa que el ticket no los aplica;
  // solo se convierte a cero dentro de cada ticket observado, nunca sobre
  // el agregado vacío (que debe seguir devolviendo NULL).
  const ticketValue = column === "total" ? column : `COALESCE(${column}, 0)`;
  const selection = `${aggSql}(${column}) AS value${aggSql === "AVG" ? `, COUNT(${column}) AS sample_count` : ""}`;
  if (!groupBy) {
    const inner = `SELECT ticketid, MAX(${ticketValue}) AS ${column} FROM ${from} WHERE ${whereClause} GROUP BY ticketid`;
    return { sql: `SELECT ${selection} FROM (${inner})`, params };
  }

  const groupColumn = groupByExpression(groupBy as never, timeZone);
  // La expresión de día/hora/momento usa `capturedat`, que la sub-consulta no expone: se le pone alias.
  const byLabel = isTemporalGroupByField(groupBy) || isTimeOfDayGroupBy(groupBy);
  const orderBy = byLabel ? "label ASC" : "value DESC";
  const limit = byLabel ? MAX_TIME_POINTS : maxGroups;
  const innerGroupSelect = byLabel ? `${groupColumn} AS group_label` : groupColumn;
  const outerGroupColumn = byLabel ? "group_label" : groupColumn;
  const inner =
    `SELECT ticketid, ${innerGroupSelect}, MAX(${ticketValue}) AS ${column} ` +
    `FROM ${from} WHERE ${whereClause} GROUP BY ticketid, ${groupColumn}`;
  return {
    sql:
      `SELECT ${outerGroupColumn} AS label, ${selection} FROM (${inner}) ` +
      `GROUP BY ${outerGroupColumn} ORDER BY ${orderBy} LIMIT ${limit}`,
    params,
  };
}
