import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBRecord } from "aws-lambda";

const mockDdbSend = jest.fn();
const mockS3Send = jest.fn();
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
  getTenant: (...args: unknown[]) => mockGetTenant(...args),
}));

jest.mock("@aws-sdk/client-s3", () => {
  const actual = jest.requireActual("@aws-sdk/client-s3");
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockS3Send(...args) })),
  };
});

import { handler } from "../../src/parser/handler";
import { ublDedupHash } from "../../src/parsing/ubl";

/**
 * El vendedor de una factura viene del PDF y el ticket del XML: dos archivos que
 * llegan en cualquier orden. Acá se prueba la unión en las dos direcciones.
 */

// Factura 38267 de Alamo (fixture): emisor 900528724. El hash es el mismo que usa `ingest`.
const HASH = ublDedupHash("900528724", "FVA38267");

const validTenant = { tenantId: "t1", businessName: "Alamo", parserId: "example-38col", portParsers: {}, createdAt: "2026-01-01T00:00:00.000Z" };

function sellerItem(overrides: Record<string, unknown> = {}) {
  return {
    pk: "TENANT#t1",
    sk: `SELLER#${HASH}`,
    tenantId: "t1",
    documentNumber: "FVA38267",
    issuerId: "900528724",
    sellerId: "1144047585",
    sellerName: "RIOS NOREÑA DANIELA",
    createdAt: "2026-11-14T12:00:00.000Z",
    ...overrides,
  };
}

function sellerStreamRecord(eventName: "INSERT" | "MODIFY" | "REMOVE"): DynamoDBRecord {
  const item = sellerItem();
  return {
    eventName,
    dynamodb: {
      SequenceNumber: "seq-1",
      Keys: marshall({ pk: item.pk, sk: item.sk }) as never,
      NewImage: eventName === "REMOVE" ? undefined : (marshall(item) as never),
    },
  } as DynamoDBRecord;
}

function ticketStreamRecord(): DynamoDBRecord {
  const ticket = {
    tenantId: "t1",
    ticketId: "tk1",
    port: "Carpeta UNFE",
    capturedAt: "2026-10-22T14:00:00.000Z",
    status: "pending",
    rawKind: "ubl",
    rawS3Key: "tenants/t1/tk1.xml",
  };
  return {
    eventName: "INSERT",
    dynamodb: {
      SequenceNumber: "seq-2",
      Keys: marshall({ pk: "TENANT#t1", sk: "TICKET#2026-10-22T14:00:00.000Z#tk1" }) as never,
      NewImage: marshall(ticket) as never,
    },
  } as DynamoDBRecord;
}

const sentCommands = () => mockDdbSend.mock.calls.map((c) => c[0]);

beforeEach(() => {
  mockDdbSend.mockReset();
  mockS3Send.mockReset();
  mockGetTenant.mockReset();
  delete process.env.BEDROCK_MODEL_ID;
});

describe("llega el PDF (registro SELLER#) con el ticket ya procesado", () => {
  test("busca el marcador de la factura y escribe el vendedor en su ticket", async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { ticketId: "tk1", capturedAt: "2026-10-22T14:00:00.000Z" } }) // marcador DEDUP#
      .mockResolvedValueOnce({}); // UpdateItem

    const result = await handler({ Records: [sellerStreamRecord("INSERT")] });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockGetTenant).not.toHaveBeenCalled();
    const [get, update] = sentCommands();
    expect(get.input.Key).toEqual({ pk: "TENANT#t1", sk: `DEDUP#${HASH}` });
    expect(update.input.Key).toEqual({ pk: "TENANT#t1", sk: "TICKET#2026-10-22T14:00:00.000Z#tk1" });
    expect(update.input.ExpressionAttributeValues).toEqual({ ":id": "1144047585", ":name": "RIOS NOREÑA DANIELA" });
    expect(update.input.ConditionExpression).toContain("attribute_exists(pk)");
  });

  test("también procesa el reenvío del mismo PDF (MODIFY), por si el vendedor cambió", async () => {
    mockDdbSend.mockResolvedValueOnce({ Item: { ticketId: "tk1", capturedAt: "2026-10-22T14:00:00.000Z" } }).mockResolvedValueOnce({});

    await handler({ Records: [sellerStreamRecord("MODIFY")] });

    expect(sentCommands()).toHaveLength(2);
  });

  test("hay marcador pero el ticket todavía no existe, o ya tenía ese vendedor: no es un error", async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { ticketId: "tk1", capturedAt: "2026-10-22T14:00:00.000Z" } })
      .mockRejectedValueOnce(new ConditionalCheckFailedException({ message: "x", $metadata: {} }));

    const result = await handler({ Records: [sellerStreamRecord("INSERT")] });

    expect(result.batchItemFailures).toEqual([]);
  });

  test("un marcador viejo sin capturedAt: busca el ticket por su id dentro del tenant", async () => {
    mockDdbSend
      .mockResolvedValueOnce({ Item: { ticketId: "tk1" } }) // marcador sin capturedAt
      .mockResolvedValueOnce({ Items: [{ pk: "TENANT#t1", sk: "TICKET#2026-10-01T10:00:00.000Z#tk1" }] }) // Query
      .mockResolvedValueOnce({}); // UpdateItem

    await handler({ Records: [sellerStreamRecord("INSERT")] });

    const [, query, update] = sentCommands();
    expect(query.input.FilterExpression).toBe("ticketId = :ticketId");
    expect(query.input.ExpressionAttributeValues[":ticketId"]).toBe("tk1");
    expect(update.input.Key.sk).toBe("TICKET#2026-10-01T10:00:00.000Z#tk1");
  });

  test("un error transitorio de DynamoDB reintenta el registro", async () => {
    mockDdbSend.mockRejectedValueOnce(new Error("throttling"));

    const result = await handler({ Records: [sellerStreamRecord("INSERT")] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "seq-1" }]);
  });

  test("un registro borrado por el TTL (REMOVE) se ignora", async () => {
    const result = await handler({ Records: [sellerStreamRecord("REMOVE")] });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockDdbSend).not.toHaveBeenCalled();
  });
});

describe("llega el PDF primero y el XML después", () => {
  const s3Xml = () => {
    const bytes = readFileSync(join(process.cwd(), "fixtures", "ubl", "fe-erp-38267.xml"));
    mockS3Send.mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array(bytes) } });
  };

  test("el PDF llegó antes que el XML (no hay marcador): no escribe nada y queda a la espera", async () => {
    mockDdbSend.mockResolvedValueOnce({}); // marcador inexistente

    const result = await handler({ Records: [sellerStreamRecord("INSERT")] });

    expect(result.batchItemFailures).toEqual([]);
    expect(sentCommands()).toHaveLength(1);
  });

  test("al parsear el XML se une el vendedor que dejó el PDF, en el mismo UpdateItem", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    s3Xml();
    mockDdbSend.mockResolvedValueOnce({ Item: sellerItem() }).mockResolvedValueOnce({});

    await handler({ Records: [ticketStreamRecord()] });

    const [get, update] = sentCommands();
    expect(get.input.Key).toEqual({ pk: "TENANT#t1", sk: `SELLER#${HASH}` });
    expect(get.input.ConsistentRead).toBe(true);
    expect(update.input.UpdateExpression).toContain("sellerId = :sellerId");
    expect(update.input.UpdateExpression).toContain("sellerName = :sellerName");
    expect(update.input.ExpressionAttributeValues[":sellerId"]).toBe("1144047585");
    expect(update.input.ExpressionAttributeValues[":sellerName"]).toBe("RIOS NOREÑA DANIELA");
    expect(update.input.ExpressionAttributeValues[":status"]).toBe("parsed");
  });

  test("sin PDF todavía, el ticket se parsea igual y sin campos de vendedor", async () => {
    mockGetTenant.mockResolvedValue(validTenant);
    s3Xml();
    mockDdbSend.mockResolvedValue({}); // la lectura del vendedor no encuentra nada

    await handler({ Records: [ticketStreamRecord()] });

    const update = sentCommands().find((cmd) => cmd.input.UpdateExpression !== undefined)!;
    expect(update.input.ExpressionAttributeValues[":status"]).toBe("parsed");
    expect(update.input.UpdateExpression).not.toContain("sellerId");
  });
});
