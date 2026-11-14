/**
 * Lista blanca de campos que un widget puede elegir. Es la barrera contra
 * inyección SQL: el usuario arma su consulta eligiendo nombres de campo
 * libremente, así que el backend NUNCA puede meter esos strings directo en
 * el SQL de Athena — solo se acepta lo que está acá, y se traduce a la
 * columna real (ver `numericColumn`/`categoricalColumn`) en vez de usar el
 * string del usuario tal cual.
 */

export const NUMERIC_FIELDS = ["quantity", "unitPrice", "subtotal", "discount", "tip", "tax", "total"] as const;
export type NumericField = (typeof NUMERIC_FIELDS)[number];

/**
 * `discount`/`tip`/`tax`/`total` son del TICKET, no del ítem — se escriben
 * repetidos en cada fila de `writeAnalyticsRows.ts` (una fila por ítem, no
 * por ticket). Sumarlos/promediarlos directo cuenta esa repetición: un
 * ticket de 3 ítems infla su total 3 veces. `queryBuilder.ts` los agrega a
 * través de una sub-consulta que colapsa por ticket primero — ver ahí.
 * `quantity`/`unitPrice`/`subtotal` sí son genuinamente por ítem, no
 * tienen este problema.
 */
export const TICKET_LEVEL_FIELDS: NumericField[] = ["discount", "tip", "tax", "total"];

export function isTicketLevelField(field: string): boolean {
  return (TICKET_LEVEL_FIELDS as readonly string[]).includes(field);
}

/** Pseudo-campo: cuenta tickets (eventos), no filas de ítem — ver queryBuilder.ts. */
export const EVENT_COUNT_FIELD = "event_count";

export const CATEGORICAL_FIELDS = [
  "port",
  "agent",
  "status",
  "parsedBy",
  "description",
  "customer",
  "seller",
  "volume",
  "paymentMethod",
  "hourOfDay",
  "weekday",
] as const;
export type CategoricalField = (typeof CATEGORICAL_FIELDS)[number];

/**
 * Agrupaciones por momento del día/semana, juntando TODOS los días: "hourOfDay" =
 * hora 00–23 y "weekday" = 1 (lunes) a 7 (domingo), en la zona horaria del
 * negocio. Son las que responden "¿a qué hora/qué día vendo más?". Distintas de
 * "hour"/"day" (temporales), que dan una fila por cada fecha y hora concretas.
 * Dependen de la zona horaria, así que `groupByExpression` las arma con ella, y
 * salen ordenadas por etiqueta (la curva del día/semana), no por valor.
 */
export const TIME_OF_DAY_FIELDS = ["hourOfDay", "weekday"] as const;
export function isTimeOfDayGroupBy(field: string | undefined): boolean {
  return field !== undefined && (TIME_OF_DAY_FIELDS as readonly string[]).includes(field);
}

/** Agrupaciones por ÍTEM (un valor por línea de producto, no por ticket). */
export function isItemLevelGroupBy(field: string | undefined): boolean {
  return field === "description" || field === "volume";
}
export const TEMPORAL_FIELDS = ["day", "hour"] as const;
export type TemporalField = (typeof TEMPORAL_FIELDS)[number];
export type GroupByField = CategoricalField | TemporalField;

export const AGGREGATIONS = ["sum", "avg", "max", "min", "count"] as const;
export type Aggregation = (typeof AGGREGATIONS)[number];

/**
 * "Promedio diario": suma del rango ÷ días del rango. No es una agregación de
 * SQL: `dataHandler` pide la suma a Athena y divide. Solo la guarda un widget
 * KPI; `buildWidgetQuery` y el asistente siguen usando `AGGREGATIONS`.
 */
export const DAILY_AVG_AGGREGATION = "daily_avg";
export const WIDGET_AGGREGATIONS = [...AGGREGATIONS, DAILY_AVG_AGGREGATION] as const;

export function isValidWidgetAggregation(aggregation: string): boolean {
  return (WIDGET_AGGREGATIONS as readonly string[]).includes(aggregation);
}

// Nombre de campo "de negocio" (camelCase, el que ve el usuario) → columna
// real en la tabla de Athena (todo en minúsculas — ver el esquema en
// ticket-parsing-cloud-stack.ts).
const NUMERIC_COLUMN_BY_FIELD: Record<NumericField, string> = {
  quantity: "quantity",
  unitPrice: "unitprice",
  subtotal: "subtotal",
  discount: "discount",
  tip: "tip",
  tax: "tax",
  total: "total",
};

/**
 * Medida (volumen o peso) que figura en el nombre del producto: número +
 * unidad, para agrupar "AGUA TRATADA 350 ML SIN GAS" y "…350 ML CON GAS" bajo
 * "350 ML". Se aplica sobre `lower(description)`. Sin `?` ni comillas: Athena
 * cuenta los `?` como parámetros y esto va inlineado en el SQL. Grupo 1 =
 * número, grupo 3 = unidad (la más larga primero para que "lts" no quede como "l").
 */
export const VOLUME_PATTERN = String.raw`(\d+([.,]\d+)*)\s*(ml|cc|lts|lt|litros|litro|l|kg|grs|gr|g|onz|oz)([^a-z]|$)`;

const VOLUME_UNIT_SQL = `regexp_extract(lower(description), '${VOLUME_PATTERN}', 3)`;
// regexp_extract devuelve NULL sin coincidencia y concat(NULL, …) también: queda "(sin dato)".
const VOLUME_EXPRESSION =
  `concat(replace(regexp_extract(lower(description), '${VOLUME_PATTERN}', 1), ',', '.'), ' ', ` +
  `CASE ${VOLUME_UNIT_SQL} WHEN 'lts' THEN 'L' WHEN 'lt' THEN 'L' WHEN 'litros' THEN 'L' WHEN 'litro' THEN 'L' WHEN 'l' THEN 'L' ` +
  `WHEN 'grs' THEN 'G' WHEN 'gr' THEN 'G' WHEN 'g' THEN 'G' ELSE upper(${VOLUME_UNIT_SQL}) END)`;

// Expresión SQL de agrupación por campo (casi siempre una columna; "volume" es una expresión).
const CATEGORICAL_COLUMN_BY_FIELD: Record<CategoricalField, string> = {
  port: "port",
  agent: "agentid",
  status: "status",
  parsedBy: "parsedby",
  description: "description",
  // Solo las facturas electrónicas traen cliente; el resto queda en NULL.
  customer: "customername",
  // Vendedor (a quien se le paga la comisión), tomado del PDF de la factura; sin PDF queda NULL.
  seller: "sellername",
  // Un valor por ticket (como "customer"); los tickets sin dato salen como NULL.
  paymentMethod: "paymentmethod",
  // Hora/día de la semana en UTC; con zona horaria las reemplaza `groupByExpression`.
  hourOfDay: "substr(capturedat, 12, 2)",
  weekday: "format_datetime(from_iso8601_timestamp(capturedat), 'e')",
  volume: VOLUME_EXPRESSION,
};

export function isValidMetricField(field: string): field is NumericField | typeof EVENT_COUNT_FIELD {
  return field === EVENT_COUNT_FIELD || (NUMERIC_FIELDS as readonly string[]).includes(field);
}

export function isValidGroupByField(field: string): field is GroupByField {
  return (CATEGORICAL_FIELDS as readonly string[]).includes(field) || (TEMPORAL_FIELDS as readonly string[]).includes(field);
}

export function isTemporalGroupByField(field: string): field is TemporalField {
  return (TEMPORAL_FIELDS as readonly string[]).includes(field);
}

export function isValidAggregation(aggregation: string): aggregation is Aggregation {
  return (AGGREGATIONS as readonly string[]).includes(aggregation);
}

export function numericColumn(field: NumericField): string {
  return NUMERIC_COLUMN_BY_FIELD[field];
}

export function categoricalColumn(field: CategoricalField): string {
  return CATEGORICAL_COLUMN_BY_FIELD[field];
}

/**
 * Zona horaria IANA ("America/Bogota"). Se inlinea en el SQL (at_timezone no
 * acepta el nombre como parámetro `?` sin desordenar los placeholders), así
 * que se valida con una lista estricta de caracteres Y contra Intl: nunca
 * llega al SQL algo que no sea un nombre de zona real.
 */
const TIME_ZONE_SHAPE = /^[A-Za-z]+(?:[_-][A-Za-z]+)*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length > 64 || !TIME_ZONE_SHAPE.test(timeZone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Sin zona (o UTC) se conserva el comportamiento de siempre: recorte del texto ISO, en UTC. */
function isUtc(timeZone: string | undefined): boolean {
  return !timeZone || timeZone === "UTC" || timeZone === "Etc/UTC";
}

/** Expresión SQL con la fecha local `yyyy-MM-dd` de `capturedat` en esa zona. */
export function localDateExpression(timeZone: string | undefined): string {
  if (isUtc(timeZone)) return "substr(capturedat, 1, 10)";
  return `format_datetime(at_timezone(from_iso8601_timestamp(capturedat), '${timeZone}'), 'yyyy-MM-dd')`;
}

export function groupByExpression(field: GroupByField, timeZone?: string): string {
  if (timeZone !== undefined && !isUtc(timeZone) && !isValidTimeZone(timeZone)) {
    throw new Error(`zona horaria inválida: "${timeZone}"`);
  }
  if (field === "day") return localDateExpression(timeZone);
  if (field === "hourOfDay" || field === "weekday") {
    if (isUtc(timeZone)) return categoricalColumn(field);
    const pattern = field === "hourOfDay" ? "HH" : "e"; // 'e' = día ISO de la semana, 1 = lunes
    return `format_datetime(at_timezone(from_iso8601_timestamp(capturedat), '${timeZone}'), '${pattern}')`;
  }
  if (field === "hour") {
    return isUtc(timeZone)
      ? "replace(substr(capturedat, 1, 13), 'T', ' ')"
      : `format_datetime(at_timezone(from_iso8601_timestamp(capturedat), '${timeZone}'), 'yyyy-MM-dd HH')`;
  }
  return categoricalColumn(field);
}
