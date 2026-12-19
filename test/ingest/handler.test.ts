import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import type { APIGatewayProxyEvent } from "aws-lambda";

const mockDdbSend = jest.fn();
const mockS3Send = jest.fn();
const mockResolveTenantByApiKeyId = jest.fn();
const mockResolveAgentByApiKeyId = jest.fn();
const mockGetTenant = jest.fn();

jest.mock("../../src/shared/dynamo", () => {
  const actual = jest.requireActual("../../src/shared/dynamo");
  return {
    ...actual,
    ddb: { send: (...args: unknown[]) => mockDdbSend(...args) },
    TICKETS_TABLE: "TestTickets",
    RAW_BUCKET: "test-bucket",
  };
});

jest.mock("../../src/shared/tenant", () => ({
  resolveTenantByApiKeyId: (...args: unknown[]) => mockResolveTenantByApiKeyId(...args),
  getTenant: (...args: unknown[]) => mockGetTenant(...args),
}));

// Mockeado aparte (no solo vía `ddb`) para no meter una llamada extra a
// mockDdbSend en cada test existente — la mayoría de los tests de este
// archivo simulan la api-key COMPARTIDA del tenant, no la de un agente, así
// que por defecto esto resuelve "no es un agente" y cae al camino de
// siempre. Los tests específicos del camino de agente lo pisan.
jest.mock("../../src/shared/agent", () => ({
  resolveAgentByApiKeyId: (...args: unknown[]) => mockResolveAgentByApiKeyId(...args),
}));

jest.mock("@aws-sdk/client-s3", () => {
  const actual = jest.requireActual("@aws-sdk/client-s3");
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockS3Send(...args) })),
  };
});

import { handler } from "../../src/ingest/handler";

const VALID_BODY = {
  ticketId: "5f2b9c3a-1111-4444-8888-abcdefabcdef",
  port: "COM3",
  capturedAt: "2026-07-27T23:00:00.000Z",
  rawText: "un ticket cualquiera",
};

function eventWith(apiKeyId: string | undefined, body: unknown): APIGatewayProxyEvent {
  return {
    requestContext: { identity: { apiKeyId } },
    body: body === undefined ? null : JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent;
}

const validTenant = { tenantId: "t1", businessName: "Negocio", parserId: "example-38col", apiKeyId: "key1", createdAt: "2026-01-01T00:00:00.000Z" };

beforeEach(() => {
  mockDdbSend.mockReset();
  mockS3Send.mockReset();
  mockResolveTenantByApiKeyId.mockReset();
  mockResolveAgentByApiKeyId.mockReset();
  mockGetTenant.mockReset();
  mockResolveAgentByApiKeyId.mockResolvedValue(undefined);
  // Por defecto, el tenant que resuelve un agente no está bloqueado — los
  // tests de bloqueo lo pisan explícitamente.
  mockGetTenant.mockResolvedValue({ status: "active" });
});

test("sin API key: 403, no toca S3 ni DynamoDB", async () => {
  const result = await handler(eventWith(undefined, VALID_BODY));
  expect(result.statusCode).toBe(403);
  expect(mockS3Send).not.toHaveBeenCalled();
});

test("API key no asociada a ningún tenant: 403", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(undefined);
  const result = await handler(eventWith("key-desconocida", VALID_BODY));
  expect(result.statusCode).toBe(403);
});

test("body que no es JSON válido: 400", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  const event = { requestContext: { identity: { apiKeyId: "key1" } }, body: "{esto no es json" } as unknown as APIGatewayProxyEvent;
  const result = await handler(event);
  expect(result.statusCode).toBe(400);
});

test("body inválido (falla validateBody): 400, no toca S3", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  const result = await handler(eventWith("key1", { ...VALID_BODY, ticketId: "no-es-uuid" }));
  expect(result.statusCode).toBe(400);
  expect(mockS3Send).not.toHaveBeenCalled();
});

test("request válido: guarda en S3, escritura condicional en DynamoDB, responde 202", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(result.statusCode).toBe(202);
  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });

  expect(mockS3Send).toHaveBeenCalledTimes(1);
  const s3Call = mockS3Send.mock.calls[0][0].input;
  expect(s3Call.Key).toBe(`tenants/t1/${VALID_BODY.ticketId}.txt`);
  expect(s3Call.Body).toBe(VALID_BODY.rawText);

  // 2 escrituras: el marcador de deduplicación de contenido y el ticket en sí.
  expect(mockDdbSend).toHaveBeenCalledTimes(2);
  const dedupCall = mockDdbSend.mock.calls[0][0].input;
  expect(dedupCall.ConditionExpression).toBe("attribute_not_exists(pk) OR #ttl < :now");
  expect(dedupCall.Item.sk).toMatch(/^DEDUP#/);
  const ddbCall = mockDdbSend.mock.calls[1][0].input;
  expect(ddbCall.ConditionExpression).toBe("attribute_not_exists(pk)");
  expect(ddbCall.Item.status).toBe("pending");
});

// Loggro (POS de Empanadas Típicas) reenvía a veces el mismo ticket como un
// job de impresión de Windows nuevo segundos después del original, aunque
// la impresora solo sacó un papel — sin esto se facturaba la venta dos
// veces. Ver DEDUP_WINDOW_SECONDS en el handler.
test("contenido idéntico al de un ticket reciente del mismo puerto: se descarta, no toca S3 ni crea otro ticket", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockDdbSend.mockRejectedValue(
    new ConditionalCheckFailedException({ message: "ya existe", $metadata: {} }),
  );

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(result.statusCode).toBe(202);
  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, duplicate: true });
  expect(mockS3Send).not.toHaveBeenCalled();
  expect(mockDdbSend).toHaveBeenCalledTimes(1);
});

// DynamoDB borra los ítems vencidos por TTL en segundo plano y puede tardar
// días. Un marcador de 5 minutos que ya venció pero sigue en la tabla no debe
// seguir descartando contenido idéntico.
test("el marcador de dedup solo bloquea si no venció: la condición compara ttl con la hora actual", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  const before = Math.floor(Date.now() / 1000);
  await handler(eventWith("key1", VALID_BODY));
  const after = Math.floor(Date.now() / 1000);

  const dedupCall = mockDdbSend.mock.calls[0][0].input;
  expect(dedupCall.ConditionExpression).toBe("attribute_not_exists(pk) OR #ttl < :now");
  expect(dedupCall.ExpressionAttributeNames).toEqual({ "#ttl": "ttl" });
  expect(dedupCall.ExpressionAttributeValues[":now"]).toBeGreaterThanOrEqual(before);
  expect(dedupCall.ExpressionAttributeValues[":now"]).toBeLessThanOrEqual(after);
  // El marcador nuevo vence 5 minutos después de ese mismo instante.
  expect(dedupCall.Item.ttl - dedupCall.ExpressionAttributeValues[":now"]).toBe(300);
});

test("la condición de vencimiento también aplica al marcador de una factura electrónica", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  const xml = readFileSync(join(process.cwd(), "fixtures", "ubl", "fe-erp-38267.xml"));
  const { rawText: _drop, ...bodyNoText } = VALID_BODY;
  await handler(eventWith("key1", { ...bodyNoText, rawBase64: xml.toString("base64"), rawEncoding: "ubl" }));

  const dedupCall = mockDdbSend.mock.calls[0][0].input;
  expect(dedupCall.ConditionExpression).toBe("attribute_not_exists(pk) OR #ttl < :now");
});

// Dos cajas del mismo negocio pueden llamar igual a su puerto y emitir un ticket
// idéntico: no son el mismo envío duplicado.
describe("la huella de texto/ESC-POS incluye al agente", () => {
  const agent = (agentId: string) => ({
    tenantId: "t1",
    agentId,
    name: agentId,
    apiKeyId: `key-${agentId}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const markerSk = async (apiKeyId: string, body: unknown, resolved: unknown) => {
    mockResolveAgentByApiKeyId.mockResolvedValue(resolved);
    mockDdbSend.mockClear();
    await handler(eventWith(apiKeyId, body));
    return mockDdbSend.mock.calls[0][0].input.Item.sk as string;
  };

  test("mismo puerto y mismo contenido desde dos agentes distintos: huellas distintas", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const a = await markerSk("key-a1", VALID_BODY, agent("a1"));
    const b = await markerSk("key-a2", VALID_BODY, agent("a2"));

    expect(a).not.toBe(b);
  });

  test("mismo agente reenviando el mismo contenido: misma huella (sigue deduplicando el reenvío de Loggro)", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const first = await markerSk("key-a1", VALID_BODY, agent("a1"));
    const again = await markerSk("key-a1", { ...VALID_BODY, ticketId: "6a3c0d4b-2222-4444-8888-abcdefabcdef" }, agent("a1"));

    expect(again).toBe(first);
  });

  test("también en ESC/POS", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const bytes = Buffer.from("\x1b@VENTA\x1dV\x00", "latin1");
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    const escpos = { ...bodyNoText, rawBase64: bytes.toString("base64"), rawEncoding: "escpos" };

    const a = await markerSk("key-a1", escpos, agent("a1"));
    const b = await markerSk("key-a2", escpos, agent("a2"));

    expect(a).not.toBe(b);
  });

  test("una factura electrónica sigue deduplicando entre agentes: el número de factura es global", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const xml = readFileSync(join(process.cwd(), "fixtures", "ubl", "fe-erp-38267.xml"));
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    const ubl = { ...bodyNoText, rawBase64: xml.toString("base64"), rawEncoding: "ubl" };

    const a = await markerSk("key-a1", ubl, agent("a1"));
    const b = await markerSk("key-a2", ubl, agent("a2"));

    expect(a).toBe(b);
  });
});

// La huella codifica cada campo con su longitud: concatenarlos a secas hacía que
// (puerto "COM", texto "3ABC") y (puerto "COM3", texto "ABC") dieran la misma.
describe("huella de texto/ESC-POS: sin colisiones entre campos", () => {
  const sk = async (body: unknown) => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockReset();
    mockDdbSend.mockResolvedValue({});
    await handler(eventWith("key1", body));
    return mockDdbSend.mock.calls[0][0].input.Item.sk as string;
  };

  test("puerto COM + texto 3ABC no colisiona con puerto COM3 + texto ABC", async () => {
    const a = await sk({ ...VALID_BODY, port: "COM", rawText: "3ABC" });
    const b = await sk({ ...VALID_BODY, port: "COM3", rawText: "ABC" });
    expect(a).not.toBe(b);
  });

  test("los mismos bytes como texto y como ESC/POS no son el mismo envío", async () => {
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    const text = await sk({ ...VALID_BODY, rawText: "ABC" });
    const escpos = await sk({ ...bodyNoText, rawBase64: Buffer.from("ABC").toString("base64"), rawEncoding: "escpos" });
    expect(text).not.toBe(escpos);
  });

  test("el mismo puerto y contenido sigue dando la misma huella (el reenvío de Loggro se deduplica)", async () => {
    const a = await sk(VALID_BODY);
    const b = await sk({ ...VALID_BODY, ticketId: "6a3c0d4b-2222-4444-8888-abcdefabcdef" });
    expect(a).toBe(b);
  });
});

// `capturedAt` compone la clave del ticket en DynamoDB. Si el reintento de un
// mismo envío (mismo ticketId) llegara con otra fecha, sería otra clave y un
// segundo registro de la misma venta: se reusa la fecha del primer intento,
// guardada en el marcador.
describe("reintento propio: la fecha del primer intento manda", () => {
  const FIRST = "2026-07-27T23:00:00.000Z";
  const LATER = "2026-07-28T09:30:00.000Z";
  const conflictWith = (item: Record<string, unknown>) =>
    new ConditionalCheckFailedException({ message: "ya existe", $metadata: {}, Item: marshall(item) as never });

  test("el marcador guarda capturedAt", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    await handler(eventWith("key1", { ...VALID_BODY, capturedAt: FIRST }));

    expect(mockDdbSend.mock.calls[0][0].input.Item.capturedAt).toBe(FIRST);
  });

  test("mismo ticketId con otra fecha: el registro se crea con la fecha del marcador, no con la nueva", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend
      .mockRejectedValueOnce(conflictWith({ pk: "TENANT#t1", sk: "DEDUP#x", ticketId: VALID_BODY.ticketId, capturedAt: FIRST }))
      .mockResolvedValue({});

    const result = await handler(eventWith("key1", { ...VALID_BODY, capturedAt: LATER }));

    expect(result.statusCode).toBe(202);
    const record = mockDdbSend.mock.calls[1][0].input.Item;
    expect(record.capturedAt).toBe(FIRST);
    expect(record.sk).toBe(`TICKET#${FIRST}#${VALID_BODY.ticketId}`);
    expect(record.gsi1sk).toContain(FIRST);
    expect(JSON.stringify(record)).not.toContain(LATER);
  });

  test("marcador anterior sin capturedAt: se usa la fecha del envío", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend
      .mockRejectedValueOnce(conflictWith({ pk: "TENANT#t1", sk: "DEDUP#x", ticketId: VALID_BODY.ticketId }))
      .mockResolvedValue({});

    await handler(eventWith("key1", { ...VALID_BODY, capturedAt: LATER }));

    expect(mockDdbSend.mock.calls[1][0].input.Item.capturedAt).toBe(LATER);
  });

  test("un capturedAt inválido en el marcador no se usa para armar la clave", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend
      .mockRejectedValueOnce(conflictWith({ pk: "TENANT#t1", sk: "DEDUP#x", ticketId: VALID_BODY.ticketId, capturedAt: "no es una fecha" }))
      .mockResolvedValue({});

    await handler(eventWith("key1", { ...VALID_BODY, capturedAt: LATER }));

    expect(mockDdbSend.mock.calls[1][0].input.Item.capturedAt).toBe(LATER);
  });

  test("sin reintento (primer envío): la fecha es la del envío", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    await handler(eventWith("key1", { ...VALID_BODY, capturedAt: LATER }));

    expect(mockDdbSend.mock.calls[1][0].input.Item.capturedAt).toBe(LATER);
  });

  test("otro ticketId con ese marcador sigue siendo un duplicado, con cualquier fecha", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockRejectedValueOnce(conflictWith({ pk: "TENANT#t1", sk: "DEDUP#x", ticketId: "otro-id", capturedAt: FIRST }));

    const result = await handler(eventWith("key1", { ...VALID_BODY, capturedAt: LATER }));

    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, duplicate: true });
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

// El marcador se escribe antes que S3 y el ticket: si S3 falla, el agente
// reintenta con el MISMO ticketId y choca con su propio marcador. Descartarlo
// como duplicado (202) hace que el agente lo dé por enviado y se pierda.
test("reintento del agente (mismo ticketId) tras un fallo de S3, texto: no lo toma por duplicado", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockRejectedValueOnce(markerConflict(VALID_BODY.ticketId)).mockResolvedValue({});

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(result.statusCode).toBe(202);
  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
  expect(mockS3Send).toHaveBeenCalledTimes(1);
  // marcador (rechazado) + ticket
  expect(mockDdbSend).toHaveBeenCalledTimes(2);
  expect(mockDdbSend.mock.calls[1][0].input.Item.status).toBe("pending");
});

test("reintento del agente (mismo ticketId) tras un fallo de S3, ESC/POS: no lo toma por duplicado", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockRejectedValueOnce(markerConflict(VALID_BODY.ticketId)).mockResolvedValue({});

  const bytes = Buffer.from("\x1b@VENTA\x1dV\x00", "latin1");
  const { rawText: _drop, ...bodyNoText } = VALID_BODY;
  const result = await handler(
    eventWith("key1", { ...bodyNoText, rawBase64: bytes.toString("base64"), rawEncoding: "escpos" }),
  );

  expect(result.statusCode).toBe(202);
  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
  expect(mockS3Send).toHaveBeenCalledTimes(1);
  expect(mockDdbSend).toHaveBeenCalledTimes(2);
});

test("mismo contenido con OTRO ticketId (reenvío de Loggro): sigue siendo duplicado", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockDdbSend.mockRejectedValueOnce(markerConflict("otro-ticket-id"));

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, duplicate: true });
  expect(mockS3Send).not.toHaveBeenCalled();
  expect(mockDdbSend).toHaveBeenCalledTimes(1);
});

test("captura de spool (rawBase64/escpos): guarda los BYTES en S3 como .escpos y marca rawKind", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  const bytes = Buffer.from("\x1b@VENTA\x1dV\x00", "latin1");
  const { rawText: _drop, ...bodyNoText } = VALID_BODY;
  const result = await handler(
    eventWith("key1", { ...bodyNoText, rawBase64: bytes.toString("base64"), rawEncoding: "escpos" }),
  );

  expect(result.statusCode).toBe(202);
  const s3Call = mockS3Send.mock.calls[0][0].input;
  expect(s3Call.Key).toBe(`tenants/t1/${VALID_BODY.ticketId}.escpos`);
  expect(s3Call.ContentType).toBe("application/octet-stream");
  expect(Buffer.isBuffer(s3Call.Body)).toBe(true);
  expect((s3Call.Body as Buffer).equals(bytes)).toBe(true);

  const ddbItem = mockDdbSend.mock.calls[1][0].input.Item;
  expect(ddbItem.rawKind).toBe("escpos");
  expect(ddbItem.rawS3Key).toBe(`tenants/t1/${VALID_BODY.ticketId}.escpos`);
});

test("captura de texto: rawKind queda en 'text' y la key sigue siendo .txt", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  await handler(eventWith("key1", VALID_BODY));

  const s3Call = mockS3Send.mock.calls[0][0].input;
  expect(s3Call.Key).toBe(`tenants/t1/${VALID_BODY.ticketId}.txt`);
  expect(mockDdbSend.mock.calls[1][0].input.Item.rawKind).toBe("text");
});

// El caso central del fix de idempotencia: el agente reintenta con el
// MISMO ticketId (no sabe si el fallo anterior fue antes o después de que
// el servidor procesara el pedido). Antes, esto generaba un ticketId
// nuevo cada vez y duplicaba el registro.
test("reintento con el mismo ticketId (ConditionalCheckFailedException): sigue respondiendo 202, no explota", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  // El marcador de deduplicación de contenido pasa (ej. el reintento llegó
  // después de que expiró la ventana), pero el ticket en sí ya existía con
  // ese mismo id — es el caso que este test cubre.
  mockDdbSend
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new ConditionalCheckFailedException({ message: "ya existe", $metadata: {} }));

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(result.statusCode).toBe(202);
  expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
});

test("un error de DynamoDB que NO es de condición se propaga (no se traga silenciosamente)", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockRejectedValue(new Error("DynamoDB no disponible"));

  await expect(handler(eventWith("key1", VALID_BODY))).rejects.toThrow("DynamoDB no disponible");
});

// Un robot activado por código (ver agents/activateHandler.ts) sube con su
// propia api-key, no la del tenant — pero igual hace falta consultar
// Tenants para saber si está bloqueado (el registro del agente no trae ese
// dato), ver el test de bloqueo más abajo.
test("api-key de un agente: resuelve el tenantId del agente, sin usar la api-key compartida", async () => {
  mockResolveAgentByApiKeyId.mockResolvedValue({ tenantId: "t-agente", agentId: "a1", name: "Robot 1", apiKeyId: "agent-key-1", createdAt: "2026-01-01T00:00:00.000Z" });
  mockS3Send.mockResolvedValue({});
  mockDdbSend.mockResolvedValue({});

  const result = await handler(eventWith("agent-key-1", VALID_BODY));

  expect(result.statusCode).toBe(202);
  expect(mockResolveTenantByApiKeyId).not.toHaveBeenCalled();
  expect(mockGetTenant).toHaveBeenCalledWith("t-agente");
  const s3Call = mockS3Send.mock.calls[0][0].input;
  expect(s3Call.Key).toBe(`tenants/t-agente/${VALID_BODY.ticketId}.txt`);
  const ddbCall = mockDdbSend.mock.calls[1][0].input;
  expect(ddbCall.Item.tenantId).toBe("t-agente");
});

test("api-key que no es de ningún agente NI de ningún tenant: 403", async () => {
  mockResolveAgentByApiKeyId.mockResolvedValue(undefined);
  mockResolveTenantByApiKeyId.mockResolvedValue(undefined);

  const result = await handler(eventWith("key-huerfana", VALID_BODY));

  expect(result.statusCode).toBe(403);
  expect(mockS3Send).not.toHaveBeenCalled();
});

test("tenant bloqueado (resuelto por api-key de agente): 403, no llega a S3 ni DynamoDB", async () => {
  mockResolveAgentByApiKeyId.mockResolvedValue({ tenantId: "t-agente", agentId: "a1", name: "Robot 1", apiKeyId: "agent-key-1", createdAt: "2026-01-01T00:00:00.000Z" });
  mockGetTenant.mockResolvedValue({ status: "blocked" });

  const result = await handler(eventWith("agent-key-1", VALID_BODY));

  expect(result.statusCode).toBe(403);
  expect(JSON.parse(result.body).error).toContain("bloqueado");
  expect(mockS3Send).not.toHaveBeenCalled();
  expect(mockDdbSend).not.toHaveBeenCalled();
});

test("tenant bloqueado (resuelto por api-key compartida del tenant): 403", async () => {
  mockResolveTenantByApiKeyId.mockResolvedValue({ ...validTenant, status: "blocked" });

  const result = await handler(eventWith("key1", VALID_BODY));

  expect(result.statusCode).toBe(403);
  expect(JSON.parse(result.body).error).toContain("bloqueado");
  expect(mockS3Send).not.toHaveBeenCalled();
});

// Como lo devuelve DynamoDB ante una escritura condicional fallida con ALL_OLD: el ítem existente va en el error.
function markerConflict(existingTicketId: string): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    message: "ya existe",
    $metadata: {},
    Item: marshall({ pk: "TENANT#t1", sk: "DEDUP#x", ticketId: existingTicketId }) as never,
  });
}

describe("factura electrónica (rawEncoding ubl)", () => {
  const FIXTURES = join(process.cwd(), "fixtures", "ubl");
  const xmlBody = (file: string) => {
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    return {
      ...bodyNoText,
      port: "Carpeta UNFE",
      rawBase64: readFileSync(join(FIXTURES, file)).toString("base64"),
      rawEncoding: "ubl",
    };
  };

  test("venta: guarda el XML como .xml, marca rawKind ubl y deduplica por número + emisor", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const result = await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    expect(result.statusCode).toBe(202);
    const s3Call = mockS3Send.mock.calls[0][0].input;
    expect(s3Call.Key).toBe(`tenants/t1/${VALID_BODY.ticketId}.xml`);
    expect(s3Call.ContentType).toBe("application/xml");
    expect(mockDdbSend.mock.calls[1][0].input.Item.rawKind).toBe("ubl");

    // El marcador no depende de los bytes: la copia firmada es la misma factura.
    const hashErp = mockDdbSend.mock.calls[0][0].input.Item.sk;
    mockDdbSend.mockClear();
    await handler(eventWith("key1", xmlBody("fe-firmada-38267.xml")));
    expect(mockDdbSend.mock.calls[0][0].input.Item.sk).toBe(hashErp);
  });

  test("el marcador de una factura dura mucho más que los 5 minutos de un ticket de impresora", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    const ttl = mockDdbSend.mock.calls[0][0].input.Item.ttl as number;
    expect(ttl - Math.floor(Date.now() / 1000)).toBeGreaterThan(300 * 24 * 60 * 60);
  });

  test("la misma factura por segunda vez (otra copia): 202 duplicate, sin tocar S3", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockRejectedValueOnce(markerConflict("otro-ticket-id"));

    const result = await handler(eventWith("key1", xmlBody("fe-firmada-38267.xml")));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, duplicate: true });
    expect(mockS3Send).not.toHaveBeenCalled();
    // Una sola llamada a DynamoDB, y es una escritura: este Lambda no puede leer la tabla.
    expect(mockDdbSend).toHaveBeenCalledTimes(1);
  });

  test("regresión: nunca lee la tabla de tickets (el rol de ingest solo puede escribir)", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockRejectedValueOnce(markerConflict("otro-ticket-id")).mockResolvedValue({});

    await handler(eventWith("key1", xmlBody("fe-firmada-38267.xml")));
    mockDdbSend.mockClear();
    mockDdbSend.mockRejectedValueOnce(markerConflict(VALID_BODY.ticketId)).mockResolvedValue({});
    await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    for (const call of mockDdbSend.mock.calls) {
      expect(call[0].constructor.name).toBe("PutCommand");
    }
  });

  test("el marcador se escribe pidiendo el ítem existente si hay conflicto", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    expect(mockDdbSend.mock.calls[0][0].input.ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD");
  });

  test("conflicto sin ítem en el error: se trata como duplicado, no como reintento propio", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockRejectedValueOnce(new ConditionalCheckFailedException({ message: "ya existe", $metadata: {} }));

    const result = await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, duplicate: true });
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  test("reintento del agente (mismo ticketId) tras un fallo de S3: no lo toma por duplicado", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockRejectedValueOnce(markerConflict(VALID_BODY.ticketId)).mockResolvedValueOnce({});

    const result = await handler(eventWith("key1", xmlBody("fe-erp-38267.xml")));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });

  test("documento soporte (una compra): se ignora con 202, no crea ticket ni toca S3", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);

    const result = await handler(eventWith("key1", xmlBody("documento-soporte-DECS1.xml")));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, ignored: true });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockDdbSend).not.toHaveBeenCalled();
  });

  test("nota crédito: se acepta (el parser la guarda en negativo), no se ignora", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const result = await handler(eventWith("key1", xmlBody("nota-credito-NE18430.xml")));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });

  test("ajuste a un documento soporte (DC, tipo 95): es una compra, se ignora", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);

    const result = await handler(eventWith("key1", xmlBody("nota-ajuste-documento-soporte-DC88.xml")));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, ignored: true });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockDdbSend).not.toHaveBeenCalled();
  });

  test("XML que no se puede leer: 400", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;

    const result = await handler(
      eventWith("key1", { ...bodyNoText, rawBase64: Buffer.from("<Invoice><ID>").toString("base64"), rawEncoding: "ubl" }),
    );

    expect(result.statusCode).toBe(400);
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

describe("PDF de factura (rawEncoding pdftext) — vendedor", () => {
  const FIXTURES = join(process.cwd(), "fixtures", "ubl");
  const pdfText = (seller: string, number = "FVA38267") =>
    [
      "                              |      FACTURA ELECTRONICA DE VENTA      |",
      "                 NIT.: 900528724-6                         +------------+",
      `                 CRA 36 10 549 BODEGA 5                    | Numero: ${number}   |`,
      "| Cliente : CLIENTE DE PRUEBA SAS                          | Forma de Pago: CREDITO |",
      "| NIT.      :       890323309-6 Codigo: 890323309          +-----------+",
      `| Direccion : CRA 36 10 107                                | Vendedor: ${seller} |`,
    ].join("\n");
  const pdfBody = (text: string) => {
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    return { ...bodyNoText, port: "Carpeta PDF", rawBase64: Buffer.from(text, "utf-8").toString("base64"), rawEncoding: "pdftext" };
  };

  test("guarda el vendedor en un registro SELLER#, sin tocar S3 ni crear un ticket", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockResolvedValue({});

    const result = await handler(eventWith("key1", pdfBody(pdfText("1144047585    RIOS NOREÑA DANIELA     "))));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, seller: true });
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockDdbSend).toHaveBeenCalledTimes(1);
    const item = mockDdbSend.mock.calls[0][0].input.Item;
    expect(item.pk).toBe("TENANT#t1");
    expect(item.sk).toMatch(/^SELLER#[0-9a-f]{64}$/);
    expect(item).toMatchObject({
      tenantId: "t1",
      documentNumber: "FVA38267",
      issuerId: "900528724",
      sellerId: "1144047585",
      sellerName: "RIOS NOREÑA DANIELA",
    });
    expect(item.rawKind).toBeUndefined();
    expect(item.ttl).toBeGreaterThan(Date.now() / 1000);
  });

  test("el registro del vendedor lleva el mismo hash que el marcador DEDUP# del XML de esa factura", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({});
    mockDdbSend.mockResolvedValue({});

    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    await handler(
      eventWith("key1", {
        ...bodyNoText,
        port: "Carpeta UNFE",
        rawBase64: readFileSync(join(FIXTURES, "fe-erp-38267.xml")).toString("base64"),
        rawEncoding: "ubl",
      }),
    );
    const dedupSk: string = mockDdbSend.mock.calls[0][0].input.Item.sk;
    mockDdbSend.mockClear();

    await handler(eventWith("key1", pdfBody(pdfText("66760465      FERNANDEZ ROJAS MARIA CLAUDIA     "))));
    const sellerSk: string = mockDdbSend.mock.calls[0][0].input.Item.sk;

    expect(dedupSk).toMatch(/^DEDUP#/);
    expect(sellerSk.replace("SELLER#", "")).toBe(dedupSk.replace("DEDUP#", ""));
  });

  test("una nota crédito guarda su propio vendedor bajo el número de la nota", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockResolvedValue({});
    const text = pdfText("66760465      FERNANDEZ ROJAS MARIA CLAUDIA     ")
      .replace("FACTURA ELECTRONICA DE VENTA", "Nota Credito de la Factura Electronica")
      .replace("Numero: FVA38267", "Nt_CRD: NE1846");

    mockS3Send.mockResolvedValue({});

    const result = await handler(eventWith("key1", pdfBody(text)));

    // El ERP puede no dejar el XML de la nota: el texto de su PDF se guarda como ticket (`pdfnote`).
    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId });
    const puts = mockDdbSend.mock.calls.map((c) => c[0].input.Item);
    expect(puts[0]).toMatchObject({ documentNumber: "NE1846", sellerId: "66760465" }); // SELLER#, por si su XML llega primero
    expect(puts[1].sk).toMatch(/^DEDUP#[0-9a-f]{64}$/);
    expect(puts[2]).toMatchObject({ rawKind: "pdfnote", status: "pending" });
    expect(mockS3Send).toHaveBeenCalledTimes(1);
    expect(mockS3Send.mock.calls[0][0].input.Key).toMatch(/\.txt$/);
  });

  test("la nota por PDF y la misma nota por XML comparten huella: la segunda es duplicado", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    mockDdbSend.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({});
    mockS3Send.mockResolvedValue({});
    const text = pdfText("66760465      FERNANDEZ ROJAS MARIA CLAUDIA     ")
      .replace("FACTURA ELECTRONICA DE VENTA", "Nota Credito de la Factura Electronica")
      .replace("Numero: FVA38267", "Nt_CRD: NE18430");
    await handler(eventWith("key1", pdfBody(text)));
    const pdfHash = mockDdbSend.mock.calls[1][0].input.Item.sk;

    mockDdbSend.mockClear();
    mockDdbSend.mockResolvedValue({});
    const { rawText: _drop, ...bodyNoText } = VALID_BODY;
    const xml = { ...bodyNoText, port: "Carpeta UNFE", rawEncoding: "ubl", rawBase64: readFileSync(join(FIXTURES, "nota-credito-NE18430.xml")).toString("base64") };
    await handler(eventWith("key1", xml));
    // Mismo número (NE18430) y mismo emisor (900528724): el marcador del XML tiene la misma clave.
    expect(mockDdbSend.mock.calls[0][0].input.Item.sk).toBe(pdfHash);
  });

  test("una nota débito se ignora con 202 y no escribe nada", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    const text = pdfText("900528724 INDUSTRIA ALIMENTICIA ALAMO SAS").replace("FACTURA ELECTRONICA DE VENTA", "Nota Debito de la Factura Electronica");

    const result = await handler(eventWith("key1", pdfBody(text)));

    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ ticketId: VALID_BODY.ticketId, ignored: true });
    expect(mockDdbSend).not.toHaveBeenCalled();
  });

  test("un texto que no trae el vendedor es un 400 con el motivo", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue(validTenant);
    const text = pdfText("x").replace(/Vendedor:.*$/m, "");

    const result = await handler(eventWith("key1", pdfBody(text)));

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatch(/no trae el vendedor/);
    expect(mockDdbSend).not.toHaveBeenCalled();
  });

  test("un tenant bloqueado tampoco puede subir PDFs", async () => {
    mockResolveTenantByApiKeyId.mockResolvedValue({ ...validTenant, status: "blocked" });

    const result = await handler(eventWith("key1", pdfBody(pdfText("1 PEPE"))));

    expect(result.statusCode).toBe(403);
    expect(mockDdbSend).not.toHaveBeenCalled();
  });
});
