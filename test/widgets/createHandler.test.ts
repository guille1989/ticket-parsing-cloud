import type { APIGatewayProxyWithCognitoAuthorizerEvent } from "aws-lambda";

// La guardia de tenant activo tiene cobertura de integración independiente.
jest.mock("../../src/shared/auth", () => ({
  resolveActiveTenantFromEvent: async (event: APIGatewayProxyWithCognitoAuthorizerEvent) => {
    const tenantId = event.requestContext?.authorizer?.claims?.["custom:tenantId"];
    return tenantId ? { tenantId, userViews: { "own-user": { suggestedPrompts: [{ q: "¿Cuánto vendí hoy?", label: "Hoy" }] } } } : undefined;
  },
  resolveUserIdFromEvent: (event: APIGatewayProxyWithCognitoAuthorizerEvent) => event.requestContext?.authorizer?.claims?.sub,
}));

const mockDdbSend = jest.fn();

jest.mock("../../src/shared/dynamo", () => {
  const actual = jest.requireActual("../../src/shared/dynamo");
  return { ...actual, ddb: { send: (...args: unknown[]) => mockDdbSend(...args) }, WIDGETS_TABLE: "TestWidgets" };
});

import { handler, validateBody } from "../../src/widgets/createHandler";

function eventWith(body: unknown, tenantId = "t1"): APIGatewayProxyWithCognitoAuthorizerEvent {
  return {
    requestContext: { authorizer: { claims: tenantId ? { "custom:tenantId": tenantId } : {} } },
    body: body === undefined ? null : JSON.stringify(body),
  } as unknown as APIGatewayProxyWithCognitoAuthorizerEvent;
}

beforeEach(() => {
  mockDdbSend.mockReset();
  mockDdbSend.mockResolvedValue({});
});

test("crea un KPI válido sin groupBy", async () => {
  const result = await handler(
    eventWith({ name: "Total vendido", visualization: "kpi", metric: { field: "total", aggregation: "sum" } }),
  );

  expect(result.statusCode).toBe(201);
  const body = JSON.parse(result.body);
  expect(body.tenantId).toBe("t1");
  expect(body.widgetId).toBeTruthy();
  expect(body.name).toBe("Total vendido");
  expect(mockDdbSend).toHaveBeenCalledTimes(1);
});

test("crea un KPI con segunda métrica (plata + unidades de un producto)", async () => {
  const result = await handler(
    eventWith({
      name: "Agua 5 L",
      visualization: "kpi",
      metric: { field: "subtotal", aggregation: "sum" },
      secondaryMetric: { field: "quantity", aggregation: "sum" },
      filters: { descriptionContains: "5 litros" },
    }),
  );

  expect(result.statusCode).toBe(201);
  expect(JSON.parse(result.body).secondaryMetric).toEqual({ field: "quantity", aggregation: "sum" });
});

test("rechaza secondaryMetric en un widget que no es kpi", async () => {
  const result = await handler(
    eventWith({
      name: "X",
      visualization: "bar",
      metric: { field: "subtotal", aggregation: "sum" },
      secondaryMetric: { field: "quantity", aggregation: "sum" },
      groupBy: "description",
    }),
  );

  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("rechaza una secondaryMetric de ticket con filtro por descripción", async () => {
  const result = await handler(
    eventWith({
      name: "X",
      visualization: "kpi",
      metric: { field: "subtotal", aggregation: "sum" },
      secondaryMetric: { field: "total", aggregation: "sum" },
      filters: { descriptionContains: "agua" },
    }),
  );

  expect(result.statusCode).toBe(400);
});

test("crea un widget de barras con groupBy y filtros", async () => {
  const result = await handler(
    eventWith({
      name: "Ventas por producto",
      visualization: "bar",
      metric: { field: "subtotal", aggregation: "sum" },
      groupBy: "description",
      filters: { dateFrom: "2026-07-01", port: "COM3" },
    }),
  );

  expect(result.statusCode).toBe(201);
  const body = JSON.parse(result.body);
  expect(body.groupBy).toBe("description");
  expect(body.filters).toEqual({ dateFrom: "2026-07-01", port: "COM3" });
});

test("crea un widget de línea con agrupación temporal diaria", async () => {
  const result = await handler(
    eventWith({
      name: "Ventas por puerto",
      visualization: "line",
      metric: { field: "total", aggregation: "sum" },
      groupBy: "day",
    }),
  );

  expect(result.statusCode).toBe(201);
  const body = JSON.parse(result.body);
  expect(body.visualization).toBe("line");
  expect(body.groupBy).toBe("day");
});

test("crea una tabla de ventas por día (groupBy temporal)", async () => {
  const result = await handler(
    eventWith({ name: "Facturación día a día", visualization: "table", metric: { field: "total", aggregation: "sum" }, groupBy: "day" }),
  );
  expect(result.statusCode).toBe(201);
  const body = JSON.parse(result.body);
  expect(body.visualization).toBe("table");
  expect(body.groupBy).toBe("day");
});

test("crea una tabla agrupada por categoría y rechaza una tabla sin groupBy", async () => {
  const ok = await handler(
    eventWith({ name: "Por sucursal", visualization: "table", metric: { field: "total", aggregation: "sum" }, groupBy: "agent" }),
  );
  expect(ok.statusCode).toBe(201);
  const bad = await handler(
    eventWith({ name: "X", visualization: "table", metric: { field: "total", aggregation: "sum" } }),
  );
  expect(bad.statusCode).toBe(400);
});

test("rechaza una línea agrupada por una categoría", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "line", metric: { field: "total", aggregation: "sum" }, groupBy: "port" }),
  );
  expect(result.statusCode).toBe(400);
});

test("rechaza un kpi con groupBy (no tiene sentido, no hay nada que agrupar)", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "kpi", metric: { field: "total", aggregation: "sum" }, groupBy: "port" }),
  );
  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("rechaza bar/line/donut sin groupBy", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "bar", metric: { field: "total", aggregation: "sum" } }),
  );
  expect(result.statusCode).toBe(400);
});

// Un ticket real de 3 ítems y $3600 devolvía $10800 en el widget antes de
// este fix — total/discount/tip vienen repetidos por ítem, agruparlos por
// description no tiene una respuesta correcta posible.
test("rechaza agrupar un campo de TICKET (total/discount/tip) por description", async () => {
  const result = await handler(
    eventWith({
      name: "X",
      visualization: "bar",
      metric: { field: "total", aggregation: "sum" },
      groupBy: "description",
    }),
  );
  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("permite agrupar un campo de TICKET (total) por un campo que no es description", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "bar", metric: { field: "total", aggregation: "sum" }, groupBy: "port" }),
  );
  expect(result.statusCode).toBe(201);
});

test("rechaza un metric.field fuera de la lista blanca", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "kpi", metric: { field: "password", aggregation: "sum" } }),
  );
  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("rechaza una aggregation inválida", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "kpi", metric: { field: "total", aggregation: "median" } }),
  );
  expect(result.statusCode).toBe(400);
});

test("rechaza un groupBy fuera de la lista blanca", async () => {
  const result = await handler(
    eventWith({ name: "X", visualization: "bar", metric: { field: "total", aggregation: "sum" }, groupBy: "'; --" }),
  );
  expect(result.statusCode).toBe(400);
});

test("rechaza name vacío", async () => {
  const result = await handler(
    eventWith({ name: "  ", visualization: "kpi", metric: { field: "total", aggregation: "sum" } }),
  );
  expect(result.statusCode).toBe(400);
});

test("rechaza filters.port con caracteres fuera de lo permitido", async () => {
  const result = await handler(
    eventWith({
      name: "X",
      visualization: "kpi",
      metric: { field: "total", aggregation: "sum" },
      filters: { port: "COM3; DROP TABLE" },
    }),
  );
  expect(result.statusCode).toBe(400);
});

test("crea un KPI filtrado por sucursal (filters.agentId)", async () => {
  const agentId = "3f2b8c1e-5d4a-4b7e-9c10-2a6f8e1d7b90";
  const result = await handler(
    eventWith({
      name: "Ventas — Madrid Centro",
      visualization: "kpi",
      metric: { field: "total", aggregation: "sum" },
      filters: { agentId },
    }),
  );

  expect(result.statusCode).toBe(201);
  expect(JSON.parse(result.body).filters).toEqual({ agentId });
});

test("rechaza filters.agentId con caracteres fuera de lo permitido", async () => {
  const result = await handler(
    eventWith({
      name: "X",
      visualization: "kpi",
      metric: { field: "total", aggregation: "sum" },
      filters: { agentId: "abc' OR '1'='1" },
    }),
  );
  expect(result.statusCode).toBe(400);
});

test("crea un KPI de un producto (filters.descriptionContains, recortado)", async () => {
  const result = await handler(
    eventWith({
      name: "Café con leche",
      visualization: "kpi",
      metric: { field: "subtotal", aggregation: "sum" },
      filters: { descriptionContains: "  cafe con leche " },
    }),
  );

  expect(result.statusCode).toBe(201);
  expect(JSON.parse(result.body).filters).toEqual({ descriptionContains: "cafe con leche" });
});

test.each([
  ["campo del ticket", { field: "total", aggregation: "sum" }, "cafe"],
  ["texto vacío", { field: "subtotal", aggregation: "sum" }, "  "],
  ["texto demasiado largo", { field: "subtotal", aggregation: "sum" }, "x".repeat(51)],
])("rechaza filters.descriptionContains: %s", async (_caso, metric, descriptionContains) => {
  const result = await handler(eventWith({ name: "X", visualization: "kpi", metric, filters: { descriptionContains } }));
  expect(result.statusCode).toBe(400);
});

test("crea un KPI por medio de pago (filters.paymentMethod) normalizando al valor exacto; sirve con total", async () => {
  const result = await handler(
    eventWith({
      name: "Ventas en QR",
      visualization: "kpi",
      metric: { field: "total", aggregation: "sum" },
      filters: { paymentMethod: "qr" },
    }),
  );

  expect(result.statusCode).toBe(201);
  expect(JSON.parse(result.body).filters).toEqual({ paymentMethod: "QR" });
});

test.each([["bitcoin"], [""], [7], ["Otro medio"]])("rechaza filters.paymentMethod inválido: %p", async (paymentMethod) => {
  const result = await handler(
    eventWith({ name: "X", visualization: "kpi", metric: { field: "total", aggregation: "sum" }, filters: { paymentMethod } }),
  );
  expect(result.statusCode).toBe(400);
});

test("sin sesión de Cognito (sin claim de tenantId): 403, no toca DynamoDB", async () => {
  const result = await handler(eventWith({}, ""));
  expect(result.statusCode).toBe(403);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("body no es JSON válido: 400", async () => {
  const result = await handler({
    requestContext: { authorizer: { claims: { "custom:tenantId": "t1" } } },
    body: "esto no es json",
  } as unknown as APIGatewayProxyWithCognitoAuthorizerEvent);
  expect(result.statusCode).toBe(400);
});

test.each([
  { dateFrom: "2026-02-31" },
  { dateTo: "2026-10-20T25:00:00Z" },
  { dateFrom: "2026-10-20", dateTo: "2026-10-19" },
  { dateFrom: 123 },
])("rechaza fechas imposibles e intervalos invertidos antes de guardar: %j", async (filters) => {
  const result = await handler(eventWith({ name: "Ventas", visualization: "kpi", metric: { field: "total", aggregation: "sum" }, filters }));
  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

describe("vista propia por persona", () => {
  const body = { name: "Mi KPI", visualization: "kpi", metric: { field: "total", aggregation: "sum" } };
  const withSub = (sub: string) => ({ requestContext: { authorizer: { claims: { "custom:tenantId": "t1", sub } } }, body: JSON.stringify(body) }) as unknown as APIGatewayProxyWithCognitoAuthorizerEvent;

  test("quien tiene vista propia crea el widget con su userId", async () => {
    const result = await handler(withSub("own-user"));
    expect(JSON.parse(result.body).userId).toBe("own-user");
    expect(mockDdbSend.mock.calls[0][0].input.Item.userId).toBe("own-user");
  });

  test("el resto del negocio crea widgets compartidos, sin userId", async () => {
    const result = await handler(withSub("alguien-mas"));
    expect(JSON.parse(result.body).userId).toBeUndefined();
  });
});

describe("agregación daily_avg", () => {
  const base = { name: "Promedio de ventas", metric: { field: "total", aggregation: "daily_avg" } };

  test("se acepta en un KPI", () => {
    expect(validateBody({ ...base, visualization: "kpi" })).toMatchObject({ ok: true });
  });

  test("se rechaza en gráficas agrupadas", () => {
    expect(validateBody({ ...base, visualization: "bar", groupBy: "agent" })).toEqual({
      ok: false,
      error: expect.stringContaining("solo está disponible para widgets kpi"),
    });
  });
});
