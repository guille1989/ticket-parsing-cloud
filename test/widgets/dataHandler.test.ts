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
const mockRunWidgetQuery = jest.fn();

jest.mock("../../src/shared/dynamo", () => {
  const actual = jest.requireActual("../../src/shared/dynamo");
  return {
    ...actual,
    ddb: { send: (...args: unknown[]) => mockDdbSend(...args) },
    WIDGETS_TABLE: "TestWidgets",
    ATHENA_WORKGROUP: "test-workgroup",
  };
});

jest.mock("../../src/widgets/athenaQuery", () => ({
  runWidgetQuery: (...args: unknown[]) => mockRunWidgetQuery(...args),
}));

import { handler } from "../../src/widgets/dataHandler";

const validWidget = {
  tenantId: "t1",
  widgetId: "w1",
  name: "Ventas por producto",
  visualization: "bar",
  metric: { field: "subtotal", aggregation: "sum" },
  groupBy: "description",
  createdAt: "2026-07-29T20:00:00.000Z",
};

function eventWith(widgetId: string | undefined, query?: Record<string, string>): APIGatewayProxyWithCognitoAuthorizerEvent {
  return {
    requestContext: { authorizer: { claims: { "custom:tenantId": "t1" } } },
    pathParameters: widgetId ? { widgetId } : null,
    queryStringParameters: query ?? null,
  } as unknown as APIGatewayProxyWithCognitoAuthorizerEvent;
}

beforeEach(() => {
  mockDdbSend.mockReset();
  mockRunWidgetQuery.mockReset();
});

describe("zona horaria de las horas del dashboard", () => {
  const hourlyWidget = { ...validWidget, visualization: "line", metric: { field: "total", aggregation: "sum" }, groupBy: "hour" };

  /** widgets -> el widget; tenants (nombre de tabla vacío en el test) -> el tenant dado. */
  function mockStores(tenant: Record<string, unknown>) {
    mockDdbSend.mockImplementation(async (command: { input: { TableName: string } }) =>
      command.input.TableName === "TestWidgets" ? { Item: hourlyWidget } : { Item: { tenantId: "t1", ...tenant } },
    );
    mockRunWidgetQuery.mockResolvedValue([]);
  }

  test("con zona del negocio, agrupa por hora en esa zona aunque el navegador mande otra (dueño en Colombia mirando desde Europa)", async () => {
    mockStores({ advisor: { timeZone: "America/Bogota" } });

    const result = await handler(eventWith("w1", { tz: "Europe/Madrid" }));

    expect(result.statusCode).toBe(200);
    const sql = mockRunWidgetQuery.mock.calls[0][0] as string;
    expect(sql).toContain("America/Bogota");
    expect(sql).not.toContain("Europe/Madrid");
  });

  test("sin zona del negocio usa la del navegador (?tz=), como siempre", async () => {
    mockStores({});

    await handler(eventWith("w1", { tz: "Europe/Madrid" }));

    expect(mockRunWidgetQuery.mock.calls[0][0]).toContain("Europe/Madrid");
  });

  test("sin ninguna de las dos, UTC", async () => {
    mockStores({});

    await handler(eventWith("w1"));

    const sql = mockRunWidgetQuery.mock.calls[0][0] as string;
    expect(sql).not.toContain("at_timezone");
    expect(sql).toContain("substr(capturedat, 1, 13)");
  });
});

test("corre la consulta de Athena para el widget guardado y devuelve los datos", async () => {
  mockDdbSend.mockResolvedValue({ Item: validWidget });
  mockRunWidgetQuery.mockResolvedValue([
    { label: "Café", value: 1800 },
    { label: "Medialuna", value: 900 },
  ]);

  const result = await handler(eventWith("w1"));

  expect(result.statusCode).toBe(200);
  const body = JSON.parse(result.body);
  expect(body.widgetId).toBe("w1");
  expect(body.visualization).toBe("bar");
  expect(body.data).toHaveLength(2);

  // El workgroup viaja tal cual lo expone el módulo de dynamo compartido.
  expect(mockRunWidgetQuery).toHaveBeenCalledWith(expect.any(String), expect.any(Array), "test-workgroup");
});

test("widget inexistente: 404, nunca llega a llamar a Athena", async () => {
  mockDdbSend.mockResolvedValue({ Item: undefined });

  const result = await handler(eventWith("no-existe"));

  expect(result.statusCode).toBe(404);
  expect(mockRunWidgetQuery).not.toHaveBeenCalled();
});

test("un widget con config corrupta (campo fuera de la lista blanca) da 500 en vez de generar SQL inseguro", async () => {
  mockDdbSend.mockResolvedValue({ Item: { ...validWidget, metric: { field: "'; DROP TABLE ticket_items; --", aggregation: "sum" } } });

  const result = await handler(eventWith("w1"));

  expect(result.statusCode).toBe(500);
  expect(mockRunWidgetQuery).not.toHaveBeenCalled();
});

test("sin widgetId en el path: 400", async () => {
  const result = await handler(eventWith(undefined));
  expect(result.statusCode).toBe(400);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("sin sesión de Cognito (sin claim de tenantId): 403, no toca DynamoDB", async () => {
  const result = await handler({
    requestContext: { authorizer: { claims: {} } },
    pathParameters: { widgetId: "w1" },
  } as unknown as APIGatewayProxyWithCognitoAuthorizerEvent);
  expect(result.statusCode).toBe(403);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("con dateFrom/dateTo el rango viaja a la consulta de Athena (dateTo inclusivo)", async () => {
  mockDdbSend.mockResolvedValue({ Item: validWidget });
  mockRunWidgetQuery.mockResolvedValue([{ label: "Café", value: 3 }]);

  const result = await handler(eventWith("w1", { dateFrom: "2026-10-01", dateTo: "2026-10-19" }));

  expect(result.statusCode).toBe(200);
  const [sql, params] = mockRunWidgetQuery.mock.calls[0];
  expect(sql).toContain("capturedat");
  expect(params).toContain("2026-10-01");
  expect(params).toContain("2026-10-19T23:59:59.999Z");
});

test("sin rango la consulta no filtra por fecha (comportamiento previo)", async () => {
  mockDdbSend.mockResolvedValue({ Item: validWidget });
  mockRunWidgetQuery.mockResolvedValue([]);

  await handler(eventWith("w1"));

  expect(mockRunWidgetQuery.mock.calls[0][1].some((p: string) => /^\d{4}-\d{2}-\d{2}/.test(String(p)))).toBe(false);
});

test("fechas inválidas o invertidas: 400 y nunca llega a Athena", async () => {
  mockDdbSend.mockResolvedValue({ Item: validWidget });

  expect((await handler(eventWith("w1", { dateFrom: "ayer" }))).statusCode).toBe(400);
  expect((await handler(eventWith("w1", { dateFrom: "2026-10-19", dateTo: "2026-10-01" }))).statusCode).toBe(400);
  expect((await handler(eventWith("w1", { dateTo: "2026-02-31x" }))).statusCode).toBe(400);
  expect((await handler(eventWith("w1", { dateTo: "2026-02-31" }))).statusCode).toBe(400);
  expect(mockRunWidgetQuery).not.toHaveBeenCalled();
});

test("rechaza un rango invertido después de combinarlo con filtros guardados", async () => {
  mockDdbSend.mockResolvedValue({ Item: { ...validWidget, filters: { dateFrom: "2026-10-20" } } });
  const result = await handler(eventWith("w1", { dateTo: "2026-10-19" }));
  expect(result.statusCode).toBe(400);
  expect(mockRunWidgetQuery).not.toHaveBeenCalled();
});

describe("vista propia por persona", () => {
  const withSub = (sub: string) => ({ requestContext: { authorizer: { claims: { "custom:tenantId": "t1", sub } } }, pathParameters: { widgetId: "w1" }, queryStringParameters: null }) as unknown as APIGatewayProxyWithCognitoAuthorizerEvent;

  test("un widget de otra persona no se puede consultar (404)", async () => {
    mockDdbSend.mockResolvedValue({ Item: { ...validWidget, userId: "otra" } });
    expect((await handler(withSub("own-user"))).statusCode).toBe(404);
    expect((await handler(withSub("alguien-mas"))).statusCode).toBe(404);
    expect(mockRunWidgetQuery).not.toHaveBeenCalled();
  });

  test("un widget compartido no se consulta desde una vista propia (404)", async () => {
    mockDdbSend.mockResolvedValue({ Item: validWidget });
    expect((await handler(withSub("own-user"))).statusCode).toBe(404);
  });
});

describe("promedio diario (suma ÷ días del rango)", () => {
  const dailyWidget = { ...validWidget, visualization: "kpi", metric: { field: "total", aggregation: "daily_avg" }, groupBy: undefined };

  function mockWidget(widget: Record<string, unknown>) {
    mockDdbSend.mockImplementation(async (command: { input: { TableName: string } }) =>
      command.input.TableName === "TestWidgets" ? { Item: widget } : { Item: { tenantId: "t1" } },
    );
  }

  test("divide la suma entre los días de calendario del rango (octubre = 31)", async () => {
    mockWidget(dailyWidget);
    mockRunWidgetQuery.mockResolvedValue([{ value: 3100 }]);

    const result = await handler(eventWith("w1", { dateFrom: "2026-10-01", dateTo: "2026-10-31" }));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data).toEqual([{ value: 100 }]);
    // Pide una suma a Athena y no hace la consulta de días: el rango ya los da.
    expect(mockRunWidgetQuery).toHaveBeenCalledTimes(1);
    expect(mockRunWidgetQuery.mock.calls[0][0]).toContain("SUM(");
  });

  test("un solo día (período Hoy) no divide", async () => {
    mockWidget(dailyWidget);
    mockRunWidgetQuery.mockResolvedValue([{ value: 500 }]);

    const result = await handler(eventWith("w1", { dateFrom: "2026-11-13", dateTo: "2026-11-13" }));

    expect(JSON.parse(result.body).data).toEqual([{ value: 500 }]);
  });

  test("sin rango (período Todo) divide entre los días de la primera a la última venta", async () => {
    mockWidget(dailyWidget);
    mockRunWidgetQuery.mockImplementation(async (sql: string) => (sql.includes("date_diff") ? [{ value: 10 }] : [{ value: 1000 }]));

    const result = await handler(eventWith("w1"));

    expect(JSON.parse(result.body).data).toEqual([{ value: 100 }]);
    expect(mockRunWidgetQuery).toHaveBeenCalledTimes(2);
  });

  test("sin ventas queda sin dato, no en 0", async () => {
    mockWidget(dailyWidget);
    mockRunWidgetQuery.mockResolvedValue([{ value: null }]);

    const result = await handler(eventWith("w1", { dateFrom: "2026-10-01", dateTo: "2026-10-31" }));

    expect(JSON.parse(result.body).data).toEqual([{ value: null }]);
  });

  test("una agregación normal no se toca", async () => {
    mockWidget({ ...dailyWidget, metric: { field: "total", aggregation: "sum" } });
    mockRunWidgetQuery.mockResolvedValue([{ value: 3100 }]);

    const result = await handler(eventWith("w1", { dateFrom: "2026-10-01", dateTo: "2026-10-31" }));

    expect(JSON.parse(result.body).data).toEqual([{ value: 3100 }]);
  });
});
