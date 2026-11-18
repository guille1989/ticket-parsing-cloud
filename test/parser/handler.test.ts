import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBRecord } from "aws-lambda";

const mockDdbSend = jest.fn();
const mockS3Send = jest.fn();
const mockGetTenant = jest.fn();
const mockBedrockSend = jest.fn();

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
  getTenant: (...args: unknown[]) => mockGetTenant(...args),
}));

jest.mock("@aws-sdk/client-s3", () => {
  const actual = jest.requireActual("@aws-sdk/client-s3");
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockS3Send(...args) })),
  };
});

jest.mock("@aws-sdk/client-bedrock-runtime", () => {
  const actual = jest.requireActual("@aws-sdk/client-bedrock-runtime");
  return {
    ...actual,
    BedrockRuntimeClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockBedrockSend(...args) })),
  };
});

function bedrockTextResponse(text: string) {
  return { output: { message: { content: [{ text }] } } };
}

import { handler, reprocessTicket } from "../../src/parser/handler";

const VALID_TICKET_TEXT = readFileSync(
  join(process.cwd(), "fixtures", "sample-tickets", "01-item-unico.txt"),
  "utf-8",
);

function streamRecord(eventName: "INSERT" | "MODIFY" | "REMOVE", newImage?: Record<string, unknown>): DynamoDBRecord {
  return {
    eventName,
    dynamodb: {
      SequenceNumber: "seq-1",
      NewImage: newImage ? (marshall(newImage) as never) : undefined,
    },
  } as DynamoDBRecord;
}

function pendingTicket(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: "t1",
    ticketId: "tk1",
    port: "COM3",
    capturedAt: "2026-07-27T12:00:00.000Z",
    status: "pending",
    rawS3Key: "tenants/t1/tk1.txt",
    ...overrides,
  };
}

const validTenant = {
  tenantId: "t1",
  businessName: "Negocio de prueba",
  parserId: "example-38col",
  portParsers: {},
  apiKeyId: "key1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  mockDdbSend.mockReset();
  mockS3Send.mockReset();
  mockGetTenant.mockReset();
  mockBedrockSend.mockReset();
  delete process.env.BEDROCK_MODEL_ID;
  delete process.env.ANALYTICS_BUCKET;
});

test("INSERT + pending + texto válido: parsea y actualiza a parsed", async () => {
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
  mockDdbSend.mockResolvedValue({});

  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(result.batchItemFailures).toEqual([]);
  expect(mockDdbSend).toHaveBeenCalledTimes(1);
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("parsed");
  expect(update.ExpressionAttributeValues[":total"]).toBe(3450);
  expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("deterministic");
  expect(mockBedrockSend).not.toHaveBeenCalled();
});

describe("captura de spool — rawKind escpos", () => {
  const LOGGRO_RASTER = readFileSync(
    join(process.cwd(), "fixtures", "escpos", "loggro-factura-raster.escpos"),
  );
  const escposRecord = () => pendingTicket({ rawKind: "escpos", rawS3Key: "tenants/t1/tk1.escpos" });
  const s3Bytes = (buf: Buffer) =>
    mockS3Send.mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array(buf) } });

  test("ticket-imagen sin BEDROCK_MODEL_ID: marca failed indicando que el OCR no está habilitado", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    expect(mockBedrockSend).not.toHaveBeenCalled();
    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ExpressionAttributeValues[":reason"]).toMatch(/OCR|Bedrock/i);
  });

  test("ticket-imagen: reconstruye el raster, se lo pasa a Bedrock vision y marca needs_review", async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockBedrockSend.mockResolvedValue(
      bedrockTextResponse(
        JSON.stringify({
          items: [{ description: "H2O PET 600ML", quantity: 1, unitPrice: 6100, subtotal: 6100, voided: false }],
          total: 6100,
          discount: null,
          tip: null,
          timestamp: "2026-09-09T10:16:24.000Z",
        }),
      ),
    );
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    expect(mockBedrockSend).toHaveBeenCalledTimes(1);
    // se mandó al menos una imagen PNG
    const sentContent = mockBedrockSend.mock.calls[0][0].input.messages[0].content;
    const images = sentContent.filter((block: Record<string, unknown>) => "image" in block);
    expect(images.length).toBeGreaterThan(0);
    expect(images[0].image.format).toBe("png");
    expect(Buffer.isBuffer(images[0].image.source.bytes)).toBe(true);

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("needs_review");
    expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("bedrock-vision");
    expect(update.ExpressionAttributeValues[":total"]).toBe(6100);
  });

  test("ticket-imagen que Bedrock no puede leer (unparseable): marca failed", async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockBedrockSend.mockResolvedValue(bedrockTextResponse(JSON.stringify({ unparseable: true })));
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ExpressionAttributeValues[":reason"]).toMatch(/Bedrock vision|imagen/i);
  });

  test("cierre de caja de Loggro que Bedrock convierte en ítems Efectivo/QR: marca failed como no-venta, sin analítica", async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    process.env.ANALYTICS_BUCKET = "test-analytics";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockBedrockSend.mockResolvedValue(
      bedrockTextResponse(
        JSON.stringify({
          items: [
            { description: "Efectivo", quantity: 23, unitPrice: 9413, subtotal: 216500, voided: false },
            { description: "QR", quantity: 2, unitPrice: 10900, subtotal: 21800, voided: false },
          ],
          total: 238300,
          tax: 36483,
          discount: null,
          tip: null,
          timestamp: "2026-10-06T21:14:08.000Z",
        }),
      ),
    );
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    expect(mockDdbSend).toHaveBeenCalledTimes(1);
    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es una venta/);
    // solo el GetObject del raw — ninguna fila de analítica con "Efectivo"/"QR"
    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });

  test('Bedrock responde {"notASale":true}: marca failed como no-venta, no como error de OCR', async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockBedrockSend.mockResolvedValue(bedrockTextResponse(JSON.stringify({ notASale: true })));
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es una venta/);
  });

  test("factura con precios por línea cortados (Base/Impuesto como ítems): needs_review con el total en 'Sin desglose'", async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Bytes(LOGGRO_RASTER);
    mockBedrockSend.mockResolvedValue(
      bedrockTextResponse(
        JSON.stringify({
          items: [
            { description: "ALMOHADA", quantity: 2, unitPrice: 8487.5, subtotal: 16975, voided: false },
            { description: "CAFE LECHE", quantity: 2, unitPrice: 1612.5, subtotal: 3225, voided: false },
          ],
          total: 20200,
          tax: 3225,
          taxBase: 16975,
          discount: null,
          tip: null,
          timestamp: "2026-09-18T18:35:17.000Z",
        }),
      ),
    );
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("needs_review");
    expect(update.ExpressionAttributeValues[":total"]).toBe(20200);
    expect(update.ExpressionAttributeValues[":items"]).toEqual([
      expect.objectContaining({ description: "Sin desglose (precios no legibles)", quantity: 1, subtotal: 20200 }),
    ]);
  });

  test("escpos que en realidad es TEXTO: extrae el texto y sigue por el parser determinístico", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    // el mismo ticket de texto de la fixture, envuelto en ESC @ ... GS V
    const escposText = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from(VALID_TICKET_TEXT, "latin1"),
      Buffer.from([0x1d, 0x56, 0x00]),
    ]);
    s3Bytes(escposText);
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", escposRecord())] });

    expect(mockBedrockSend).not.toHaveBeenCalled();
    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("parsed");
    expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("deterministic");
  });
});

test("tenant inexistente: marca failed sin tocar S3", async () => {
  mockGetTenant.mockResolvedValue(undefined);
  mockDdbSend.mockResolvedValue({});

  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(result.batchItemFailures).toEqual([]);
  expect(mockS3Send).not.toHaveBeenCalled();
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/tenant no encontrado/);
});

test("parserId desconocido: marca failed sin tocar S3", async () => {
  mockGetTenant.mockResolvedValue({ ...validTenant, parserId: "parser-que-no-existe" });
  mockDdbSend.mockResolvedValue({});

  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(mockS3Send).not.toHaveBeenCalled();
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/parser desconocido/);
});

test("texto que el parser no reconoce, sin BEDROCK_MODEL_ID: marca failed sin llamar a Bedrock", async () => {
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "esto no es un ticket" } });
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(mockBedrockSend).not.toHaveBeenCalled();
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no pudo extraer/);
});

test("texto que el parser no reconoce, pero Bedrock extrae un ticket válido: marca needs_review", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "algo raro que el regex no reconoce" } });
  mockBedrockSend.mockResolvedValue(
    bedrockTextResponse(
      JSON.stringify({
        items: [{ description: "Café", quantity: 1, unitPrice: 900, subtotal: 900, voided: false }],
        total: 900,
        discount: null,
        tip: null,
        timestamp: "2026-07-29T20:42:00.000Z",
      }),
    ),
  );
  mockDdbSend.mockResolvedValue({});

  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(result.batchItemFailures).toEqual([]);
  expect(mockBedrockSend).toHaveBeenCalledTimes(1);
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("needs_review");
  expect(update.ExpressionAttributeValues[":total"]).toBe(900);
  expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("bedrock-fallback");
});

test("ni el parser ni Bedrock (fallback activo) reconocen el texto: marca failed con el mensaje combinado", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "esto no es un ticket ni para el LLM" } });
  mockBedrockSend.mockResolvedValue(bedrockTextResponse(JSON.stringify({ unparseable: true })));
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(mockBedrockSend).toHaveBeenCalledTimes(1);
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/ni el parser .* ni el fallback de Bedrock/);
});

test('texto que el parser no reconoce y Bedrock dice {"notASale":true}: marca failed como no-venta', async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "CIERRE DE CAJA\nEfectivo  23  $216.500" } });
  mockBedrockSend.mockResolvedValue(bedrockTextResponse(JSON.stringify({ notASale: true })));
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es una venta/);
});

test("Bedrock tira un error transitorio (ej. throttling): se reporta como batch item failure, no marca failed", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "esto no es un ticket" } });
  mockBedrockSend.mockRejectedValue(new Error("ThrottlingException"));

  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(result.batchItemFailures).toEqual([{ itemIdentifier: "seq-1" }]);
  expect(mockDdbSend).not.toHaveBeenCalled();
});

// Texto que el parser determinístico SÍ reconoce (matchea items + TOTAL:),
// pero con un total que no coincide con la suma de los ítems — ninguno de
// los dos parsers verifica esto por su cuenta, así que sin el chequeo de
// coherencia esto se aceptaría igual como "parsed" con un total inventado.
const INCOHERENT_DETERMINISTIC_TEXT = `CANT  DESCRIPCION         P.UNIT  SUBTOT
  1   Combo Milanesa       3450     3450
                       TOTAL:   $9999,00`;

test("el parser determinístico extrae un total que no coincide con los ítems: sin Bedrock, marca failed por incoherencia", async () => {
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => INCOHERENT_DETERMINISTIC_TEXT } });
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(mockBedrockSend).not.toHaveBeenCalled();
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es económicamente coherente/);
});

test("el determinístico da un resultado incoherente, pero Bedrock rescata uno coherente: marca needs_review", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => INCOHERENT_DETERMINISTIC_TEXT } });
  mockBedrockSend.mockResolvedValue(
    bedrockTextResponse(
      JSON.stringify({
        items: [{ description: "Combo Milanesa", quantity: 1, unitPrice: 3450, subtotal: 3450, voided: false }],
        total: 3450,
        discount: null,
        tip: null,
        timestamp: "2026-07-19T13:24:00.000Z",
      }),
    ),
  );
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  expect(mockBedrockSend).toHaveBeenCalledTimes(1);
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("needs_review");
  expect(update.ExpressionAttributeValues[":total"]).toBe(3450);
  expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("bedrock-fallback");
});

test("Bedrock (fallback activo) devuelve un resultado incoherente: marca failed mencionando la incoherencia", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "esto no es un ticket" } });
  mockBedrockSend.mockResolvedValue(
    bedrockTextResponse(
      JSON.stringify({
        items: [{ description: "Algo", quantity: 1, unitPrice: 100, subtotal: 100, voided: false }],
        total: 99999,
        discount: null,
        tip: null,
        timestamp: null,
      }),
    ),
  );
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es económicamente coherente/);
});

test("Bedrock devuelve un descuento negativo: nunca guarda el ticket como parsed", async () => {
  process.env.BEDROCK_MODEL_ID = "test-model";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => "ticket con formato desconocido" } });
  mockBedrockSend.mockResolvedValue(
    bedrockTextResponse(
      JSON.stringify({
        items: [{ description: "Café", quantity: 1, unitPrice: 900, subtotal: 900, voided: false }],
        total: 1000,
        discount: -100,
        tip: null,
        timestamp: "2026-07-29T20:42:00.000Z",
      }),
    ),
  );
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
  expect(update.ExpressionAttributeValues[":reason"]).toMatch(/no es económicamente coherente/);
});

// Este es exactamente el fix de la migración a Streams: un MODIFY (ej.
// cuando este mismo Lambda actualiza el ticket a parsed/failed) no debe
// volver a dispararse a sí mismo — sin esto, cada resultado de parseo
// generaría un nuevo evento de stream y el Lambda se llamaría en bucle.
test("MODIFY no se procesa (evita que el propio update se dispare a sí mismo)", async () => {
  const result = await handler({ Records: [streamRecord("MODIFY", pendingTicket())] });

  expect(result.batchItemFailures).toEqual([]);
  expect(mockGetTenant).not.toHaveBeenCalled();
  expect(mockDdbSend).not.toHaveBeenCalled();
  expect(mockS3Send).not.toHaveBeenCalled();
});

test("un ticket que ya no está pending (parsed/failed) no se reprocesa", async () => {
  const result = await handler({ Records: [streamRecord("INSERT", pendingTicket({ status: "parsed" }))] });

  expect(result.batchItemFailures).toEqual([]);
  expect(mockGetTenant).not.toHaveBeenCalled();
});

// La imagen del evento INSERT siempre dice `pending`, aunque el ticket ya haya
// avanzado: si un humano lo descartó y el evento se re-entrega (reintento del
// batch), el parseo no puede pisar el descarte — needs_review cuenta en la
// analítica y el importe descartado volvería al panel.
describe("re-entrega de un evento sobre un ticket que ya salió de pending", () => {
  const alreadyMoved = () => new ConditionalCheckFailedException({ message: "condición falló", $metadata: {} });

  test("la escritura del resultado está condicionada a status = pending", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ConditionExpression).toBe("#status = :pending");
    expect(update.ExpressionAttributeNames["#status"]).toBe("status");
    expect(update.ExpressionAttributeValues[":pending"]).toBe("pending");
  });

  test("también la de failed", async () => {
    mockGetTenant.mockResolvedValue(undefined);
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ConditionExpression).toBe("#status = :pending");
    expect(update.ExpressionAttributeValues[":pending"]).toBe("pending");
  });

  test("si el ticket ya no está pending, la condición falla y el evento se descarta sin error ni reintento", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockRejectedValue(alreadyMoved());

    const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

    // No es transitorio: reintentar no cambiaría nada.
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDdbSend).toHaveBeenCalledTimes(1);
  });

  test("un fallo de DynamoDB que no es la condición sigue siendo transitorio y se reintenta", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockRejectedValue(new Error("ProvisionedThroughputExceededException"));

    const result = await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "seq-1" }]);
  });

  test("el reproceso manual (reprocessTicket sin opciones) NO condiciona: sí puede sobreescribir un ticket que ya salió de pending", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockResolvedValue({});

    await reprocessTicket({
      tenantId: "t1",
      ticketId: "tk1",
      capturedAt: "2026-07-27T12:00:00.000Z",
      rawS3Key: "tenants/t1/tk1.txt",
      port: "COM3",
    } as never);

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ConditionExpression).toBeUndefined();
    expect(update.ExpressionAttributeValues[":pending"]).toBeUndefined();
    expect(update.ExpressionAttributeValues[":status"]).toBe("parsed");
  });

  test("el reproceso manual no traga un ConditionalCheckFailedException (no hay condición que pueda fallar, así que sería un bug real)", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockRejectedValue(alreadyMoved());

    await expect(
      reprocessTicket({
        tenantId: "t1",
        ticketId: "tk1",
        capturedAt: "2026-07-27T12:00:00.000Z",
        rawS3Key: "tenants/t1/tk1.txt",
        port: "COM3",
      } as never),
    ).rejects.toThrow();
  });
});

test("un error transitorio (ej. DynamoDB caído) se reporta como batch item failure, no tira el batch entero", async () => {
  mockGetTenant.mockRejectedValue(new Error("DynamoDB no responde"));

  const result = await handler({
    Records: [streamRecord("INSERT", pendingTicket({ ticketId: "tk-fail" })), streamRecord("MODIFY")],
  });

  expect(result.batchItemFailures).toEqual([{ itemIdentifier: "seq-1" }]);
});

test("el parser no escribe analítica: de eso se encarga el consumidor del Stream (analytics/syncHandler)", async () => {
  process.env.ANALYTICS_BUCKET = "test-analytics-bucket";
  mockGetTenant.mockResolvedValue(validTenant);
  mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
  mockDdbSend.mockResolvedValue({});

  await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

  // La única llamada a S3 es la lectura del crudo (GetObjectCommand), ningún Put.
  expect(mockS3Send).toHaveBeenCalledTimes(1);
  expect(mockS3Send.mock.calls[0][0].input.Body).toBeUndefined();
  const update = mockDdbSend.mock.calls[0][0].input;
  expect(update.ExpressionAttributeValues[":status"]).toBe("parsed");
});

/** El UpdateItem del ticket, sin importar cuántas lecturas de apoyo hubo antes (p. ej. la del vendedor). */
function ticketUpdate() {
  const call = mockDdbSend.mock.calls.map((c) => c[0]).find((cmd) => cmd.input.UpdateExpression !== undefined);
  return call.input;
}

describe("factura electrónica — rawKind ubl", () => {
  const xmlRecord = () => pendingTicket({ rawKind: "ubl", rawS3Key: "tenants/t1/tk1.xml" });
  const s3Xml = (file: string) => {
    const bytes = readFileSync(join(process.cwd(), "fixtures", "ubl", file));
    mockS3Send.mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array(bytes) } });
  };

  test("una venta llega directo a parsed, sin Bedrock, con el número de factura", async () => {
    process.env.BEDROCK_MODEL_ID = "test-model";
    mockGetTenant.mockResolvedValue(validTenant);
    s3Xml("fe-firmada-38266.xml");
    mockDdbSend.mockResolvedValue({});

    const result = await handler({ Records: [streamRecord("INSERT", xmlRecord())] });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockBedrockSend).not.toHaveBeenCalled();
    const update = ticketUpdate();
    expect(update.ExpressionAttributeValues[":status"]).toBe("parsed");
    expect(update.ExpressionAttributeValues[":parsedBy"]).toBe("deterministic");
    expect(update.ExpressionAttributeValues[":total"]).toBe(364000);
    expect(update.ExpressionAttributeValues[":items"]).toHaveLength(2);
    expect(update.ExpressionAttributeValues[":documentNumber"]).toBe("FVA38266");
    expect(update.UpdateExpression).toContain("documentNumber = :documentNumber");
  });

  test("no depende del parser por puerto del tenant", async () => {
    mockGetTenant.mockResolvedValue({ ...validTenant, parserId: "no-existe" });
    s3Xml("fe-erp-38267.xml");
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", xmlRecord())] });

    expect(ticketUpdate().ExpressionAttributeValues[":status"]).toBe("parsed");
  });

  test("un documento soporte (compra) que llegara hasta acá queda failed con el motivo", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    s3Xml("documento-soporte-DECS1.xml");
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", xmlRecord())] });

    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
    expect(update.ExpressionAttributeValues[":reason"]).toMatch(/documento soporte/);
  });

  test("una nota crédito (XML) llega a parsed en NEGATIVO, ligada a su factura", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    s3Xml("nota-credito-NE18430.xml");
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", xmlRecord())] });

    const values = ticketUpdate().ExpressionAttributeValues;
    expect(values[":status"]).toBe("parsed");
    expect(values[":total"]).toBe(-180000);
    expect(values[":docType"]).toBe("credit_note");
    expect(values[":referencedDocument"]).toBe("FVA38091");
    expect(values[":items"][0]).toMatchObject({ quantity: -5, subtotal: -180000 });
  });

  describe("nota crédito leída del PDF — rawKind pdfnote", () => {
    const noteRecord = () => pendingTicket({ rawKind: "pdfnote", rawS3Key: "tenants/t1/tk1.txt" });
    const s3Text = (text: string) =>
      mockS3Send.mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array(Buffer.from(text, "utf-8")) } });
    const note = (file: string) => readFileSync(join(process.cwd(), "fixtures", "ubl", file), "utf-8");

    test("la NE1846 llega a parsed, sin Bedrock, con su vendedor y la factura que corrige", async () => {
      process.env.BEDROCK_MODEL_ID = "test-model";
      mockGetTenant.mockResolvedValue({ ...validTenant, parserId: "no-existe" });
      s3Text(note("nota-credito-NE1846.txt"));
      mockDdbSend.mockResolvedValue({});

      await handler({ Records: [streamRecord("INSERT", noteRecord())] });

      expect(mockBedrockSend).not.toHaveBeenCalled();
      const values = ticketUpdate().ExpressionAttributeValues;
      expect(values[":status"]).toBe("parsed");
      expect(values[":parsedBy"]).toBe("deterministic");
      expect(values[":total"]).toBe(-890400);
      expect(values[":items"]).toHaveLength(3);
      expect(values[":docType"]).toBe("credit_note");
      expect(values[":documentNumber"]).toBe("NE1846");
      expect(values[":referencedDocument"]).toBe("FVA38573");
      expect(values[":sellerName"]).toBe("FERNANDEZ ROJAS MARIA CLAUDIA");
    });

    test("una nota cuyos montos no cierran queda failed con el motivo, sin cifras dudosas", async () => {
      mockGetTenant.mockResolvedValue(validTenant);
      s3Text(note("nota-credito-NE1846.txt").replace("601,800.00", "999,999.00"));
      mockDdbSend.mockResolvedValue({});

      await handler({ Records: [streamRecord("INSERT", noteRecord())] });

      const update = mockDdbSend.mock.calls[0][0].input;
      expect(update.ExpressionAttributeValues[":status"]).toBe("failed");
      expect(update.ExpressionAttributeValues[":reason"]).toMatch(/líneas suman/);
    });
  });

  test("los tickets que no son facturas no llevan documentNumber en el update", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    mockS3Send.mockResolvedValue({ Body: { transformToString: async () => VALID_TICKET_TEXT } });
    mockDdbSend.mockResolvedValue({});

    await handler({ Records: [streamRecord("INSERT", pendingTicket())] });

    expect(mockDdbSend.mock.calls[0][0].input.UpdateExpression).not.toContain("documentNumber");
  });
});
