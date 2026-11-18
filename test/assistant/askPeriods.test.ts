import type { APIGatewayProxyWithCognitoAuthorizerEvent } from "aws-lambda";

const mockBedrockSend = jest.fn();
const mockDdbSend = jest.fn();
const mockRunAthenaQuery = jest.fn();

jest.mock("../../src/shared/auth", () => ({
  resolveActiveTenantFromEvent: async (event: APIGatewayProxyWithCognitoAuthorizerEvent) => {
    const tenantId = event.requestContext.authorizer?.claims?.["custom:tenantId"];
    return tenantId ? { tenantId } : undefined;
  },
  resolveUserIdFromEvent: () => "u1",
}));
jest.mock("@aws-sdk/client-bedrock-runtime", () => {
  const actual = jest.requireActual("@aws-sdk/client-bedrock-runtime");
  return { ...actual, BedrockRuntimeClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockBedrockSend(...args) })) };
});
jest.mock("../../src/shared/dynamo", () => {
  const actual = jest.requireActual("../../src/shared/dynamo");
  return { ...actual, ddb: { send: (...args: unknown[]) => mockDdbSend(...args) }, TICKETS_TABLE: "T", AGENTS_TABLE: "A", MATTERS_TABLE: "M", WIDGETS_TABLE: "W" };
});
jest.mock("../../src/widgets/athenaQuery", () => ({
  runWidgetQuery: (...args: unknown[]) => mockRunAthenaQuery(...args),
  AthenaTimeoutError: class AthenaTimeoutError extends Error {},
}));

import { handler } from "../../src/assistant/askHandler";

const event = (body: unknown): APIGatewayProxyWithCognitoAuthorizerEvent =>
  ({ requestContext: { authorizer: { claims: { "custom:tenantId": "t1" } } }, body: JSON.stringify(body) }) as unknown as APIGatewayProxyWithCognitoAuthorizerEvent;
const text = (value: string) => ({ stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: value }] } } });
const toolUse = (name: string, input: unknown) => ({
  stopReason: "tool_use",
  output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "tu1", name, input } }] } },
});

/** Resultado que Bedrock recibió de la primera herramienta. */
function toolResult() {
  const block = mockBedrockSend.mock.calls[1][0].input.messages[2].content[0].toolResult;
  return {
    status: block.status as string | undefined,
    json: block.content[0].json as Record<string, unknown> | undefined,
    text: block.content[0].text as string | undefined,
  };
}

const ASK = { question: "q", timeZone: "America/Bogota" };

beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-11-12T17:00:00Z") }); // jueves 12:00 en Bogotá
  mockBedrockSend.mockReset();
  mockDdbSend.mockReset().mockResolvedValue({});
  mockRunAthenaQuery.mockReset();
  process.env.BEDROCK_MODEL_ID = "m";
  process.env.ATHENA_WORKGROUP = "wg";
  process.env.ASSISTANT_USAGE_TABLE = "u";
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("el prompt lleva el calendario con el día de la semana de hoy y las reglas de fechas", async () => {
  mockBedrockSend.mockResolvedValue(text("ok"));
  await handler(event(ASK));
  const system = joinSystem(mockBedrockSend.mock.calls[0][0].input.system);
  expect(system).toContain("Hoy es jueves 2026-11-12");
  expect(system).toContain("Último fin de semana (sábado y domingo): 2026-11-07 a 2026-11-08");
  expect(system).toContain("Mes pasado completo: 2026-10-01 a 2026-10-31");
  expect(system).toContain('"anteayer" NO es "ayer"');
  expect(system).toContain("NO uses analyze_business month_to_date");
});

test("period last_week: el servidor fija lunes a domingo y se lo dice al modelo en range", async () => {
  mockBedrockSend.mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", period: "last_week" })).mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([{ value: 1000 }]);
  await handler(event(ASK));

  const [, params] = mockRunAthenaQuery.mock.calls[0];
  expect(params).toEqual(expect.arrayContaining(["2026-11-02", "2026-11-08"]));
  const { status, json } = toolResult();
  expect(status).toBeUndefined();
  expect(json?.range).toEqual({ dateFrom: "2026-11-02", dateTo: "2026-11-08", label: expect.stringContaining("la semana pasada") });
  expect(json?.partialDay).toBeUndefined();
});

test("un rango que incluye hoy avisa partialDay y hasta qué hora llega el día en curso", async () => {
  mockBedrockSend.mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", period: "this_month" })).mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([{ value: 1000 }]);
  await handler(event(ASK));
  const { json } = toolResult();
  expect(json?.partialDay).toBe(true);
  expect(json?.asOf).toBe("2026-11-12 12:00");
});

test("dateFrom/dateTo a mano también marcan partialDay si llegan hasta hoy, y no si el último día está cerrado", async () => {
  mockBedrockSend
    .mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", filters: { dateFrom: "2026-11-09", dateTo: "2026-11-12" } }))
    .mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([{ value: 1 }]);
  await handler(event(ASK));
  expect(toolResult().json?.partialDay).toBe(true);

  mockBedrockSend.mockReset();
  mockBedrockSend
    .mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", filters: { dateFrom: "2026-11-09", dateTo: "2026-11-11" } }))
    .mockResolvedValueOnce(text("ok"));
  await handler(event(ASK));
  expect(toolResult().json?.partialDay).toBeUndefined();
});

test("period junto con dateFrom/dateTo es un error para el modelo, no una elección silenciosa", async () => {
  mockBedrockSend
    .mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", period: "yesterday", filters: { dateFrom: "2026-11-01" } }))
    .mockResolvedValueOnce(text("ok"));
  await handler(event(ASK));
  const { status, text: message } = toolResult();
  expect(status).toBe("error");
  expect(message).toContain("period O dateFrom/dateTo");
  expect(mockRunAthenaQuery).not.toHaveBeenCalled();
});

test("period inválido lista los válidos", async () => {
  mockBedrockSend.mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", period: "anteayer" })).mockResolvedValueOnce(text("ok"));
  await handler(event(ASK));
  const { status, text: message } = toolResult();
  expect(status).toBe("error");
  expect(message).toContain("day_before_yesterday");
});

test("groupBy day con period: los días sin tickets vuelven con value null y se cuentan", async () => {
  mockBedrockSend
    .mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", groupBy: "day", period: "last_week" }))
    .mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([
    { label: "2026-11-03", value: 500 },
    { label: "2026-11-05", value: 200 },
  ]);
  await handler(event(ASK));
  const { json } = toolResult();
  const data = json?.data as Array<{ label: string; value: number | null }>;
  expect(data.map((row) => row.label)).toEqual(["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08"]);
  expect(data.map((row) => row.value)).toEqual([null, 500, null, 200, null, null, null]);
  expect(json?.daysWithoutTickets).toBe(5);
  // El total de grupos lo calcula el servidor sobre lo que de verdad existe, no sobre los huecos.
  expect(json?.groupsTotal).toBe(700);
});

test("groupBy day sin rango no rellena nada", async () => {
  mockBedrockSend.mockResolvedValueOnce(toolUse("run_widget_query", { field: "total", aggregation: "sum", groupBy: "day" })).mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([{ label: "2026-11-03", value: 500 }]);
  await handler(event(ASK));
  const { json } = toolResult();
  // El servidor agrega el día de la semana (2026-11-03 fue martes) para que el modelo no lo calcule.
  expect(json?.data).toEqual([{ label: "2026-11-03", value: 500, weekday: "martes" }]);
  expect(json?.daysWithoutTickets).toBeUndefined();
});

test("build_report: el period de una sección se resuelve a fechas y el KPI se compara con el periodo anterior", async () => {
  mockBedrockSend
    .mockResolvedValueOnce(toolUse("build_report", { title: "Semana pasada", sections: [{ heading: "Ventas", field: "total", aggregation: "sum", period: "last_week" }] }))
    .mockResolvedValueOnce(text("ok"));
  mockRunAthenaQuery.mockResolvedValue([{ value: 1000 }]);
  await handler(event(ASK));

  expect(mockRunAthenaQuery).toHaveBeenCalledTimes(2);
  const calls = mockRunAthenaQuery.mock.calls.map(([, params]) => params as string[]);
  expect(calls[0]).toEqual(expect.arrayContaining(["2026-11-02", "2026-11-08"]));
  expect(calls[1]).toEqual(expect.arrayContaining(["2026-10-26", "2026-11-01"]));
  expect(toolResult().status).toBeUndefined();
});

/** Une los bloques de `system` (texto fijo + contexto variable separados por el cachePoint). */
function joinSystem(blocks: Array<{ text?: string }>): string {
  return blocks.map((b) => b.text ?? "").filter(Boolean).join("\n\n");
}
