import { GetCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyResult, APIGatewayProxyWithCognitoAuthorizerEvent } from "aws-lambda";

import { resolveActiveTenantFromEvent, resolveUserIdFromEvent } from "../shared/auth.js";
import { getBusinessTimeZone } from "../shared/businessTimeZone.js";
import { ATHENA_WORKGROUP, ddb, WIDGETS_TABLE, widgetKey } from "../shared/dynamo.js";
import { jsonResponse } from "../shared/http.js";
import type { WidgetRecord } from "../shared/types.js";
import { userViewFor, widgetVisibleTo } from "../shared/userView.js";
import { runWidgetQuery, type WidgetDataPoint } from "./athenaQuery.js";
import { DAILY_AVG_AGGREGATION, isValidTimeZone } from "./fields.js";
import { buildDaySpanQuery, buildWidgetQuery } from "./queryBuilder.js";
import { calendarDaysInRange, dateFilterError } from "./dateFilters.js";

/**
 * Rango opcional (`?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD`) que el dashboard manda
 * cuando el usuario filtra una gráfica por fechas. Se suma a los filtros que el
 * widget ya trae guardados; sin parámetros el comportamiento es el de siempre.
 */
function parseDateRange(event: APIGatewayProxyWithCognitoAuthorizerEvent): { dateFrom?: string; dateTo?: string } | { error: string } {
  const range: { dateFrom?: string; dateTo?: string } = {};
  for (const key of ["dateFrom", "dateTo"] as const) {
    const value = event.queryStringParameters?.[key];
    if (value === undefined) continue;
    range[key] = value;
  }
  const error = dateFilterError(range, true);
  if (error) return { error };
  return range;
}

export async function handler(event: APIGatewayProxyWithCognitoAuthorizerEvent): Promise<APIGatewayProxyResult> {
  const tenant = await resolveActiveTenantFromEvent(event);
  if (!tenant) {
    return jsonResponse(403, { error: "no autenticado" });
  }
  const tenantId = tenant.tenantId;
  const userId = resolveUserIdFromEvent(event);
  const ownView = userViewFor(tenant, userId) !== undefined;

  const widgetId = event.pathParameters?.widgetId;
  if (!widgetId) {
    return jsonResponse(400, { error: "falta widgetId en el path" });
  }

  const range = parseDateRange(event);
  if ("error" in range) {
    return jsonResponse(400, { error: range.error });
  }

  const result = await ddb.send(new GetCommand({ TableName: WIDGETS_TABLE, Key: widgetKey(tenantId, widgetId) }));
  const widget = result.Item as WidgetRecord | undefined;
  if (!widget || !widgetVisibleTo(widget, userId, ownView)) {
    return jsonResponse(404, { error: "widget no encontrado" });
  }
  const mergedFilters = { ...widget.filters, ...range };
  const mergedDateError = dateFilterError(mergedFilters);
  if (mergedDateError) return jsonResponse(400, { error: mergedDateError });

  // "Promedio diario" no es SQL: se pide la suma y se divide por los días.
  const sqlMetric = (metric: WidgetRecord["metric"]) =>
    metric.aggregation === DAILY_AVG_AGGREGATION ? { ...metric, aggregation: "sum" as const } : metric;
  const dailyAvgMetrics = [widget.metric, widget.secondaryMetric].map((metric) => metric?.aggregation === DAILY_AVG_AGGREGATION);
  if (widget.visualization !== "kpi" && dailyAvgMetrics.some(Boolean)) {
    return jsonResponse(500, { error: "el widget tiene una configuración inválida" });
  }

  let query;
  let secondaryQuery;
  let calendarDays: number | undefined;
  let daySpanQuery: ReturnType<typeof buildDaySpanQuery> | undefined;
  // Zona del NEGOCIO (si la tiene configurada): las horas del dashboard son las del local, no las del
  // navegador de quien mira (que puede estar en otro país). Sin zona del negocio, `?tz=` (navegador).
  const businessTimeZone = await getBusinessTimeZone(tenantId);
  try {
    // `?tz=America/Bogota`: agrupa y filtra por día/hora local. Inválida o ausente → UTC.
    const tzParam = event.queryStringParameters?.tz;
    const timeZone = businessTimeZone ?? (tzParam && isValidTimeZone(tzParam) ? tzParam : undefined);
    query = buildWidgetQuery({ ...widget, metric: sqlMetric(widget.metric), filters: mergedFilters }, undefined, timeZone);
    if (widget.secondaryMetric) {
      secondaryQuery = buildWidgetQuery({ ...widget, metric: sqlMetric(widget.secondaryMetric), filters: mergedFilters }, undefined, timeZone);
    }
    if (dailyAvgMetrics.some(Boolean)) {
      calendarDays = calendarDaysInRange(mergedFilters);
      if (calendarDays === undefined) {
        daySpanQuery = buildDaySpanQuery({ ...widget, filters: mergedFilters }, timeZone);
      }
    }
  } catch (err) {
    // No debería pasar nunca si createHandler validó bien al guardar, pero
    // si un registro corrupto llegó hasta acá, mejor un 500 claro que
    // dejarlo generar SQL con un campo fuera de la lista blanca.
    console.error(`[widgets] el widget ${widgetId} tiene una configuración inválida:`, err);
    return jsonResponse(500, { error: "el widget tiene una configuración inválida" });
  }

  const [rawData, rawSecondaryData, daySpan] = await Promise.all([
    runWidgetQuery(query.sql, query.params, ATHENA_WORKGROUP),
    secondaryQuery ? runWidgetQuery(secondaryQuery.sql, secondaryQuery.params, ATHENA_WORKGROUP) : undefined,
    daySpanQuery ? runWidgetQuery(daySpanQuery.sql, daySpanQuery.params, ATHENA_WORKGROUP) : undefined,
  ]);

  // Sin las dos fechas (período "Todo") los días son los que van de la primera a la última venta.
  const days = calendarDays ?? daySpan?.[0]?.value ?? undefined;
  const perDay = (points: WidgetDataPoint[] | undefined, daily: boolean): WidgetDataPoint[] | undefined =>
    points && daily ? points.map((point) => ({ ...point, value: point.value === null || !days ? null : point.value / days })) : points;
  const data = perDay(rawData, dailyAvgMetrics[0]) ?? rawData;
  const secondaryData = perDay(rawSecondaryData, dailyAvgMetrics[1]);

  return jsonResponse(200, { widgetId, visualization: widget.visualization, data, ...(secondaryData ? { secondaryData } : {}) });
}
