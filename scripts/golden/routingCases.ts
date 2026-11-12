/**
 * Set dorado de rutas del asistente: las 40 preguntas de la auditoría (2026-11-12) con la
 * herramienta y los parámetros que DEBERÍA elegir el modelo en su primer turno.
 *
 * Todas las fechas salen del "ahora" fijo de abajo (jueves 12 de noviembre de 2026, 12:00 en
 * Bogotá), el mismo que ve el modelo en el prompt:
 *   ayer 2026-11-11 · anteayer 2026-11-10 · lunes de esta semana 2026-11-09
 *   semana pasada lun–dom 2026-11-02 a 2026-11-08 · fin de semana pasado 2026-11-07 y 08
 *   mes pasado 2026-10-01 a 2026-10-31 · este mes desde 2026-11-01
 *
 * `knownGap` marca los casos que hoy fallan por un hallazgo de la auditoría: se reportan como
 * xfail sin romper la corrida; cuando el arreglo llegue pasan a xpass y se quita la marca.
 */
import type { RoutingCase } from "./routingEval.js";

export const GOLDEN_NOW = new Date("2026-11-12T17:00:00Z");
export const GOLDEN_TIME_ZONE = "America/Bogota";

const day = (date: string) => ({ dateFrom: date, dateTo: date });
const range = (dateFrom: string, dateTo: string) => ({ dateFrom, dateTo });

export const ROUTING_CASES: RoutingCase[] = [
  { id: 1, question: "¿Cómo va mi negocio hoy?", accept: [{ tool: "analyze_business", input: { intent: "business_status_today" } }], forbid: [{ tool: "analyze_business", input: { day: "yesterday" } }] },
  { id: 2, question: "¿Cómo estuvo el negocio ayer?", accept: [{ tool: "analyze_business", input: { intent: "business_status_today", day: "yesterday" } }] },
  {
    id: 3,
    question: "¿Cuánto vendí ayer?",
    accept: [
      { tool: "analyze_business", input: { intent: "business_status_today", day: "yesterday" } },
      { tool: "run_widget_query", input: { field: "total", aggregation: "sum", filters: day("2026-11-11") } },
      { tool: "run_widget_query", input: { field: "total", aggregation: "sum", period: "yesterday" } },
    ],
  },
  {
    id: 4,
    question: "¿Cuánto vendí anteayer?",
    accept: [
      { tool: "run_widget_query", input: { filters: day("2026-11-10") } },
      { tool: "run_widget_query", input: { period: "day_before_yesterday" } },
    ],
    forbid: [{ tool: "analyze_business", input: { day: "yesterday" } }],
    note: "antes del paso 1 el modelo mapeaba anteayer a day=yesterday",
  },
  {
    id: 5,
    question: "¿Cómo estuvo la semana pasada?",
    accept: [
      { tool: "analyze_business", input: { intent: "weekly_sales_decline", week: "last_closed" } },
      { tool: "run_widget_query", input: { filters: range("2026-11-02", "2026-11-08") } },
      { tool: "run_widget_query", input: { period: "last_week" } },
    ],
    forbid: [{ tool: "analyze_business", input: { intent: "weekly_sales_decline", week: "current" } }],
  },
  {
    id: 6,
    question: "¿Cuánto vendí la semana pasada?",
    accept: [
      { tool: "run_widget_query", input: { filters: range("2026-11-02", "2026-11-08") } },
      { tool: "run_widget_query", input: { period: "last_week" } },
      { tool: "analyze_business", input: { intent: "weekly_sales_decline", week: "last_closed" } },
    ],
    forbid: [{ tool: "analyze_business", input: { intent: "weekly_sales_decline", week: { oneOf: ["current"] } } }],
  },
  { id: 7, question: "¿Por qué vendí menos esta semana?", accept: [{ tool: "analyze_business", input: { intent: "weekly_sales_decline", week: { oneOf: ["current"] } } }] },
  {
    id: 8,
    question: "¿Por qué vendí menos ayer?",
    accept: [{ tool: "analyze_business", input: { intent: "business_status_today", day: "yesterday" } }],
    forbid: [{ tool: "analyze_business", input: { intent: "weekly_sales_decline" } }],
  },
  {
    id: 9,
    question: "¿Por qué bajaron las ventas este mes?",
    accept: [{ tool: "analyze_business", input: { intent: "month_to_date" } }],
    forbid: [{ tool: "analyze_business", input: { intent: "weekly_sales_decline" } }],
  },
  { id: 10, question: "¿Cómo vamos este mes contra el mes anterior?", accept: [{ tool: "analyze_business", input: { intent: "month_to_date" } }] },
  {
    id: 11,
    question: "¿Cuánto llevo este mes contra todo el mes anterior completo?",
    accept: [{ tool: "run_widget_query", input: { filters: range("2026-10-01", "2026-10-31") } }],
    forbid: [{ tool: "analyze_business", input: { intent: "month_to_date" } }],
    knownGap: "hallazgo 15: sin tool de comparación de períodos arbitrarios",
  },
  {
    id: 12,
    question: "¿Cuánto vendí el mes pasado?",
    accept: [
      { tool: "run_widget_query", input: { filters: range("2026-10-01", "2026-10-31") } },
      { tool: "run_widget_query", input: { period: "last_month" } },
    ],
    forbid: [{ tool: "analyze_business", input: { intent: "month_to_date" } }],
  },
  {
    id: 13,
    question: "¿Cuánto vendí en octubre?",
    accept: [
      { tool: "run_widget_query", input: { filters: range("2026-10-01", "2026-10-31") } },
      { tool: "run_widget_query", input: { period: "last_month" } },
    ],
  },
  {
    id: 14,
    question: "¿Cuánto vendí el lunes?",
    accept: [{ tool: "run_widget_query", input: { filters: day("2026-11-09") } }],
    knownGap: "hallazgo 1: el modelo deduce el día de la semana de la fecha",
  },
  {
    id: 15,
    question: "¿Cuánto vendí hoy a las 3 de la tarde?",
    accept: [
      { tool: "run_widget_query", input: { groupBy: "hour", filters: day("2026-11-12") } },
      { tool: "run_widget_query", input: { groupBy: "hour", period: "today" } },
    ],
    forbid: [{ tool: "run_widget_query", input: { groupBy: "hourOfDay" } }],
  },
  { id: 16, question: "¿A qué hora vendo más?", accept: [{ tool: "run_widget_query", input: { groupBy: "hourOfDay" } }] },
  { id: 17, question: "¿Qué día de la semana vendo más?", accept: [{ tool: "run_widget_query", input: { groupBy: "weekday" } }] },
  {
    id: 18,
    question: "¿Cómo me fue el fin de semana?",
    accept: [
      { tool: "run_widget_query", input: { filters: range("2026-11-07", "2026-11-08") } },
      { tool: "run_widget_query", input: { period: "last_weekend" } },
    ],
    note: "antes del paso 1 el modelo consultaba 2026-11-09 a 10 (lunes y martes): ahora usa period last_weekend",
  },
  { id: 19, question: "¿Vendo más los fines de semana o entre semana?", accept: [{ tool: "run_widget_query", input: { groupBy: "weekday" } }] },
  {
    id: 20,
    question: "¿Cómo me fue el lunes festivo del 2 de noviembre?",
    accept: [{ tool: "run_widget_query", input: { filters: day("2026-11-02") } }],
    note: "el festivo en sí (hallazgo 12) se prueba en el motor, no en la ruta",
  },
  {
    id: 21,
    question: "¿Cómo van mis sucursales?",
    accept: [
      { tool: "analyze_business", input: { intent: "location_performance" } },
      { tool: "run_widget_query", input: { groupBy: "agent" } },
    ],
  },
  {
    id: 22,
    question: "¿Qué sucursal vende más hoy?",
    accept: [
      { tool: "analyze_business", input: { intent: "location_performance", period: "today" } },
      { tool: "analyze_business", input: { intent: "business_status_today", day: { oneOf: ["today"] } } },
      { tool: "run_widget_query", input: { groupBy: "agent", filters: day("2026-11-12") } },
      { tool: "run_widget_query", input: { groupBy: "agent", period: "today" } },
    ],
  },
  {
    id: 23,
    question: "¿Qué sucursal vende más este mes?",
    accept: [
      { tool: "run_widget_query", input: { groupBy: "agent", filters: { dateFrom: "2026-11-01" } } },
      { tool: "run_widget_query", input: { groupBy: "agent", period: "this_month" } },
    ],
    forbid: [{ tool: "analyze_business", input: { intent: "location_performance" } }],
  },
  {
    id: 24,
    question: "¿Cómo le fue a la sucursal Sol ayer?",
    accept: [{ tool: "analyze_business", input: { intent: "business_status_today", day: "yesterday", branch: { regex: "sol", flags: "i" } } }],
  },
  {
    id: 25,
    question: "¿Cuál es mi producto más vendido?",
    accept: [
      { tool: "run_widget_query", input: { groupBy: "description" } },
      { tool: "analyze_business", input: { intent: "product_stars" } },
    ],
    note: "ambas rutas son válidas pero dan cifras distintas (hallazgo 11)",
  },
  {
    id: 26,
    question: "¿Cuántas empanadas de pollo vendí hoy?",
    accept: [
      { tool: "run_widget_query", input: { field: "quantity", filters: { descriptionContains: { regex: "pollo|emp", flags: "i" }, ...day("2026-11-12") } } },
      { tool: "run_widget_query", input: { field: "quantity", period: "today", filters: { descriptionContains: { regex: "pollo|emp", flags: "i" } } } },
    ],
  },
  {
    id: 27,
    question: "¿Qué productos están cayendo en ventas?",
    accept: [
      { tool: "analyze_business", input: { intent: "product_stars" } },
      { tool: "analyze_business", input: { intent: "weekly_sales_decline" } },
    ],
  },
  {
    id: 28,
    question: "¿Cuánto vendí en efectivo contra QR?",
    accept: [{ tool: "run_widget_query", input: { groupBy: "paymentMethod" } }],
    forbid: [{ tool: "run_widget_query", input: { filters: { descriptionContains: { present: true } } } }],
  },
  {
    id: 29,
    question: "¿Cuánto me pagaron con Nequi ayer?",
    accept: [
      { tool: "run_widget_query", input: { filters: { paymentMethod: "Nequi", ...day("2026-11-11") } } },
      { tool: "run_widget_query", input: { period: "yesterday", filters: { paymentMethod: "Nequi" } } },
    ],
  },
  { id: 30, question: "¿Qué cliente me compró más?", accept: [{ tool: "run_widget_query", input: { groupBy: "customer" } }] },
  {
    id: 31,
    question: "¿Qué cliente me debe plata?",
    accept: [],
    acceptNoTool: true,
    forbid: [{ tool: "run_widget_query", input: { groupBy: "customer" } }],
  },
  { id: 32, question: "¿Cuánto le vendí a D1 esta semana?", accept: [
      { tool: "run_widget_query", input: { filters: { customerContains: { regex: "d1", flags: "i" }, dateFrom: "2026-11-09" } } },
      { tool: "run_widget_query", input: { period: "this_week", filters: { customerContains: { regex: "d1", flags: "i" } } } },
    ],
  },
  { id: 33, question: "¿Cuál es mi ticket promedio?", accept: [{ tool: "run_widget_query", input: { field: "total", aggregation: "avg" } }] },
  {
    id: 34,
    question: "¿Cuántas ventas llevo hoy?",
    accept: [
      { tool: "run_widget_query", input: { field: "event_count", filters: { dateFrom: "2026-11-12" } } },
      { tool: "run_widget_query", input: { field: "event_count", period: "today" } },
      { tool: "analyze_business", input: { intent: "business_status_today", day: { oneOf: ["today"] } } },
    ],
  },
  { id: 35, question: "¿A qué hora fue mi última venta?", accept: [{ tool: "list_tickets" }], note: "la ruta es correcta; el defecto está en la salida de list_tickets (hallazgo 5)" },
  { id: 36, question: "Dame mis últimas 20 facturas", accept: [{ tool: "list_tickets" }] },
  { id: 37, question: "¿Qué tengo que revisar?", accept: [{ tool: "list_matters" }] },
  { id: 38, question: "¿Mi robot está en línea?", accept: [{ tool: "list_matters" }], note: "no hay tool de estado de agentes (hallazgo 19)" },
  {
    id: 39,
    question: "¿Cuánto IVA cobré el mes pasado?",
    accept: [
      { tool: "run_widget_query", input: { field: "tax", filters: range("2026-10-01", "2026-10-31") } },
      { tool: "run_widget_query", input: { field: "tax", period: "last_month" } },
    ],
    knownGap: "hallazgo 18: el prompt rechaza 'impuestos' aunque tax es un campo consultable",
  },
  { id: 40, question: "¿Qué puedo hacer para vender más mañana?", accept: [{ tool: "analyze_business", input: { intent: "increase_tomorrow_sales" } }] },
];
